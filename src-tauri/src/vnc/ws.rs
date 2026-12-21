//! Minimal RFC 6455 loopback WebSocket server for bridging `@novnc/novnc`
//! inside the Tauri WKWebView to an authenticated Rust RFB stream.
//!
//! Security boundaries enforced on every upgrade:
//! - Loopback-only (`127.0.0.1:0` ephemeral port).
//! - Strict `Origin` validation (only Tauri app origins; localhost dev origin
//!   permitted only in debug builds).
//! - Bounded HTTP upgrade header size (16 KiB) and single binary message cap (16 MiB).
//! - Per-bridge single-use 256-bit token verified in constant time by the caller.

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use std::sync::Arc;
use tokio::io::{
    self, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, ReadHalf, WriteHalf,
};
use tokio::sync::Mutex;
use tokio::net::TcpStream;

use crate::vnc::crypto::sha1;

const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;
const MAX_WS_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
const PUMP_BUF_SIZE: usize = 64 * 1024;
const HEADER_SPACE: usize = 10; // FIN/opcode + length tag + 64-bit length
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

pub struct WsHandshakeInfo {
    pub bridge_id: String,
    pub token: String,
    pub origin: Option<String>,
    pub sec_websocket_key: String,
    pub wants_binary_subprotocol: bool,
}

pub fn is_allowed_origin(origin: Option<&str>) -> bool {
    let Some(origin) = origin.map(str::trim).filter(|s| !s.is_empty()) else {
        // Non-browser native/test loopback clients may omit Origin, while
        // browser pages always send Origin on WebSocket upgrades. Still,
        // require an explicit token regardless.
        return cfg!(test);
    };
    let lower = origin.to_ascii_lowercase();
    if lower == "tauri://localhost" || lower == "https://tauri.localhost" || lower == "http://tauri.localhost" {
        return true;
    }
    #[cfg(debug_assertions)]
    {
        if lower == "http://localhost:1420" || lower == "http://127.0.0.1:1420" {
            return true;
        }
    }
    false
}

/// Parse the HTTP/1.1 WebSocket upgrade request from the client without
/// sending the 101 response yet so the caller can authenticate `bridge_id`
/// and `token` first.
pub async fn read_ws_upgrade_request<S: AsyncRead + Unpin>(
    stream: &mut S,
) -> Result<WsHandshakeInfo, String> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 1024];
    loop {
        let n = stream
            .read(&mut tmp)
            .await
            .map_err(|e| format!("ws upgrade read failed: {e}"))?;
        if n == 0 {
            return Err("ws upgrade EOF before end of headers".to_string());
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        if buf.len() > MAX_HTTP_HEADER_BYTES {
            return Err("ws upgrade headers exceed 16 KiB limit".to_string());
        }
    }

    let header_end = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("malformed HTTP upgrade")?;
    let header_str = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| "ws upgrade headers are not valid UTF-8")?;

    let mut lines = header_str.split("\r\n");
    let request_line = lines.next().ok_or("empty HTTP request")?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or("missing HTTP method")?;
    let target = parts.next().ok_or("missing HTTP target")?;
    if method != "GET" {
        return Err("ws upgrade must use GET".to_string());
    }

    let (path, query) = target
        .split_once('?')
        .ok_or("missing query parameters in ws path")?;
    let bridge_id = path
        .strip_prefix("/vnc/")
        .filter(|id| !id.is_empty() && !id.contains('/'))
        .ok_or("invalid ws bridge path")?
        .to_string();

    let mut token: Option<String> = None;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "token" && !v.is_empty() {
                token = Some(v.to_string());
            }
        }
    }
    let token = token.ok_or("missing ws auth token")?;

    let mut origin: Option<String> = None;
    let mut sec_websocket_key: Option<String> = None;
    let mut has_upgrade = false;
    let mut wants_binary_subprotocol = false;

    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            match key.as_str() {
                "origin" => origin = Some(val.to_string()),
                "sec-websocket-key" => sec_websocket_key = Some(val.to_string()),
                "upgrade" => {
                    if val.eq_ignore_ascii_case("websocket") {
                        has_upgrade = true;
                    }
                }
                "sec-websocket-protocol" => {
                    if val
                        .split(',')
                        .any(|proto| proto.trim().eq_ignore_ascii_case("binary"))
                    {
                        wants_binary_subprotocol = true;
                    }
                }
                _ => {}
            }
        }
    }

    if !has_upgrade {
        return Err("missing Upgrade: websocket header".to_string());
    }
    let sec_websocket_key = sec_websocket_key.ok_or("missing Sec-WebSocket-Key")?;

    Ok(WsHandshakeInfo {
        bridge_id,
        token,
        origin,
        sec_websocket_key,
        wants_binary_subprotocol,
    })
}

pub async fn reject_ws_upgrade(stream: &mut TcpStream, status: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

pub async fn accept_ws_upgrade(
    stream: TcpStream,
    info: &WsHandshakeInfo,
) -> Result<WsStream<TcpStream>, String> {
    let _ = stream.set_nodelay(true);
    accept_ws_upgrade_io(stream, info).await
}

pub async fn accept_ws_upgrade_io<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    info: &WsHandshakeInfo,
) -> Result<WsStream<S>, String> {
    let mut concat = String::with_capacity(info.sec_websocket_key.len() + WS_GUID.len());
    concat.push_str(&info.sec_websocket_key);
    concat.push_str(WS_GUID);
    let accept = BASE64.encode(sha1(concat.as_bytes()));

    let mut resp = format!(
        "HTTP/1.1 101 Switching Protocols\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Accept: {accept}\r\n"
    );
    if info.wants_binary_subprotocol {
        resp.push_str("Sec-WebSocket-Protocol: binary\r\n");
    }
    resp.push_str("\r\n");

    stream
        .write_all(resp.as_bytes())
        .await
        .map_err(|e| format!("ws accept write failed: {e}"))?;
    stream
        .flush()
        .await
        .map_err(|e| format!("ws accept flush failed: {e}"))?;

    Ok(WsStream::new(stream))
}

pub struct WsStream<S = TcpStream> {
    reader: BufReader<ReadHalf<S>>,
    // The framebuffer and the occasional pong/close share only the write half.
    writer: Arc<Mutex<WriteHalf<S>>>,
}

#[derive(Debug, PartialEq)]
pub enum RelayEnd {
    ViewerClosed,
    RemoteClosed,
}

// TLS records and SSH pipe reads often divide one framebuffer update
// into many short reads. Gather only bytes already ready on this poll,
// directly into the reserved frame. Never wait for a second read or let
// a reader yielding tiny fragments monopolize the input loop.
async fn read_display(
    source: &mut (impl AsyncRead + Unpin),
    dst: &mut io::ReadBuf<'_>,
) -> std::io::Result<bool> {
    use std::{future::poll_fn, pin::Pin, task::Poll};
    poll_fn(|cx| {
        for _ in 0..8 {
            let before = dst.filled().len();
            match Pin::new(&mut *source).poll_read(cx, dst) {
                Poll::Pending if before == 0 => return Poll::Pending,
                Poll::Pending => break,
                Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                Poll::Ready(Ok(())) if dst.filled().len() == before => {
                    return Poll::Ready(Ok(false))
                }
                Poll::Ready(Ok(())) if dst.remaining() == 0 => break,
                Poll::Ready(Ok(())) => {}
            }
        }
        Poll::Ready(Ok(true))
    })
    .await
}

impl<S: AsyncRead + AsyncWrite + Unpin> WsStream<S> {
    fn new(stream: S) -> Self {
        let (reader, writer) = io::split(stream);
        Self {
            reader: BufReader::new(reader),
            writer: Arc::new(Mutex::new(writer)),
        }
    }

    #[cfg(test)]
    pub async fn relay<R: AsyncRead + AsyncWrite + Unpin>(
        &mut self,
        remote: R,
    ) -> Result<RelayEnd, String> {
        self.relay_with(remote, |_| {}).await
    }

    /// Keep both loops alive until one side ends. Racing individual reads would
    /// drop a partially consumed WS frame every time a screen update wins.
    pub async fn relay_with<R: AsyncRead + AsyncWrite + Unpin>(
        &mut self,
        remote: R,
        mut observe: impl FnMut(&[u8]),
    ) -> Result<RelayEnd, String> {
        let (mut incoming, mut outgoing) = io::split(remote);
        let writer = Arc::clone(&self.writer);
        let input = async {
            while let Some(bytes) = self.read_binary_message().await? {
                outgoing
                    .write_all(&bytes)
                    .await
                    .map_err(|e| format!("remote VNC write failed: {e}"))?;
                outgoing
                    .flush()
                    .await
                    .map_err(|e| format!("remote VNC flush failed: {e}"))?;
            }
            Ok(RelayEnd::ViewerClosed)
        };
        let display = async {
            // Reserve room for the WS header so even a full 64 KiB update
            // needs only one write, without a second copy or per-frame allocation.
            let mut buf = vec![0; HEADER_SPACE + PUMP_BUF_SIZE];
            loop {
                let mut dst = io::ReadBuf::new(&mut buf[HEADER_SPACE..]);
                let more = read_display(&mut incoming, &mut dst).await;
                let n = dst.filled().len();
                // EOF or an error can follow valid data on the same poll.
                // Both consumers must receive those bytes in wire order.
                if n != 0 {
                    observe(dst.filled());
                    Self::write_frame(&writer, 0x2, &mut buf[..HEADER_SPACE + n]).await?;
                }
                if !more.map_err(|e| format!("remote VNC read failed: {e}"))? {
                    let _ = Self::write_frame(&writer, 0x8, &mut buf[..HEADER_SPACE]).await;
                    return Ok(RelayEnd::RemoteClosed);
                }
            }
        };
        tokio::select! {
            result = input => result,
            result = display => result,
        }
    }

    /// Read the next complete binary message from the client.
    /// Automatically replies to Ping frames and returns `Ok(None)` on Close/EOF.
    pub async fn read_binary_message(&mut self) -> Result<Option<Vec<u8>>, String> {
        let mut assembled: Vec<u8> = Vec::new();
        let mut expecting_continuation = false;

        loop {
            let mut hdr = [0u8; 2];
            match self.reader.read_exact(&mut hdr).await {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
                Err(e) => return Err(format!("ws read header failed: {e}")),
            }

            let fin = (hdr[0] & 0x80) != 0;
            let opcode = hdr[0] & 0x0F;
            let masked = (hdr[1] & 0x80) != 0;
            let len7 = (hdr[1] & 0x7F) as u64;

            let payload_len: usize = if len7 <= 125 {
                len7 as usize
            } else if len7 == 126 {
                let mut ext = [0u8; 2];
                self.reader
                    .read_exact(&mut ext)
                    .await
                    .map_err(|e| format!("ws read len16 failed: {e}"))?;
                u16::from_be_bytes(ext) as usize
            } else {
                let mut ext = [0u8; 8];
                self.reader
                    .read_exact(&mut ext)
                    .await
                    .map_err(|e| format!("ws read len64 failed: {e}"))?;
                let v = u64::from_be_bytes(ext);
                usize::try_from(v).map_err(|_| "ws frame length overflow")?
            };

            if assembled.len().saturating_add(payload_len) > MAX_WS_MESSAGE_BYTES {
                return Err("ws message exceeds 16 MiB limit".to_string());
            }

            let mask_key = if masked {
                let mut key = [0u8; 4];
                self.reader
                    .read_exact(&mut key)
                    .await
                    .map_err(|e| format!("ws read mask failed: {e}"))?;
                Some(key)
            } else {
                None
            };

            let mut payload = vec![0u8; payload_len];
            if payload_len > 0 {
                self.reader
                    .read_exact(&mut payload)
                    .await
                    .map_err(|e| format!("ws read payload failed: {e}"))?;
            }

            if let Some(key) = mask_key {
                for (i, byte) in payload.iter_mut().enumerate() {
                    *byte ^= key[i & 3];
                }
            }

            match opcode {
                // Close frame
                0x8 => {
                    let _ = self.write_control_frame(0x8, &[]).await;
                    return Ok(None);
                }
                // Ping frame -> Pong reply
                0x9 => {
                    self.write_control_frame(0xA, &payload).await?;
                    continue;
                }
                // Pong frame -> ignore
                0xA => continue,
                // Binary (or text, though RFB uses binary)
                0x1 | 0x2 => {
                    if expecting_continuation {
                        return Err("unexpected new ws data frame mid-continuation".to_string());
                    }
                    if fin {
                        return Ok(Some(payload));
                    }
                    assembled = payload;
                    expecting_continuation = true;
                }
                // Continuation
                0x0 => {
                    if !expecting_continuation {
                        return Err("unexpected ws continuation frame".to_string());
                    }
                    assembled.extend_from_slice(&payload);
                    if fin {
                        return Ok(Some(assembled));
                    }
                }
                other => return Err(format!("unsupported ws opcode: 0x{other:x}")),
            }
        }
    }

    pub async fn write_binary_message(&self, data: &[u8]) -> Result<(), String> {
        self.write_message(0x2, data).await
    }

    async fn write_control_frame(&self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        self.write_message(opcode, &payload[..payload.len().min(125)]).await
    }

    // Only handshake and control messages take this path.
    async fn write_message(&self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        let mut buf = vec![0; HEADER_SPACE + payload.len()];
        buf[HEADER_SPACE..].copy_from_slice(payload);
        Self::write_frame(&self.writer, opcode, &mut buf).await
    }

    async fn write_frame(
        writer: &Mutex<WriteHalf<S>>,
        opcode: u8,
        buf: &mut [u8],
    ) -> Result<(), String> {
        let len = buf.len() - HEADER_SPACE;
        let (start, tag) = match len {
            0..=125 => (8, len as u8),
            126..=65535 => {
                buf[8..10].copy_from_slice(&(len as u16).to_be_bytes());
                (6, 126)
            }
            _ => {
                buf[2..10].copy_from_slice(&(len as u64).to_be_bytes());
                (0, 127)
            }
        };
        buf[start] = 0x80 | opcode;
        buf[start + 1] = tag;
        let mut writer = writer.lock().await;
        writer
            .write_all(&buf[start..])
            .await
            .map_err(|e| format!("ws write failed: {e}"))?;
        writer
            .flush()
            .await
            .map_err(|e| format!("ws flush failed: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        pin::Pin,
        task::{Context, Poll},
    };
    use tokio::io::duplex;

    // A transport returning exactly one fragment per poll.
    struct Fragments {
        left: u8,
        fail: bool,
    }

    impl AsyncRead for Fragments {
        fn poll_read(
            mut self: Pin<&mut Self>,
            _: &mut Context<'_>,
            dst: &mut io::ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            if self.left != 0 {
                dst.put_slice(&[self.left]);
                self.left -= 1;
            } else if self.fail {
                return Poll::Ready(Err(std::io::ErrorKind::ConnectionReset.into()));
            }
            Poll::Ready(Ok(()))
        }
    }

    impl AsyncWrite for Fragments {
        fn poll_write(
            self: Pin<&mut Self>,
            _: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            Poll::Ready(Ok(buf.len()))
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn relay_coalesces_ready_reads_and_forwards_the_final_bytes_before_eof_or_error() {
        for fail in [false, true] {
            let (mut viewer, socket) = duplex(128);
            let mut observed = Vec::new();
            let result = WsStream::new(socket)
                .relay_with(Fragments { left: 11, fail }, |data| {
                    observed.push(data.to_vec())
                })
                .await;
            assert_eq!(observed, [vec![11, 10, 9, 8, 7, 6, 5, 4], vec![3, 2, 1]]);
            let mut frames = Vec::new();
            viewer.read_to_end(&mut frames).await.unwrap();
            let mut expected = vec![0x82, 8, 11, 10, 9, 8, 7, 6, 5, 4, 0x82, 3, 3, 2, 1];
            if fail {
                assert!(result.unwrap_err().contains("remote VNC read failed"));
            } else {
                assert_eq!(result.unwrap(), RelayEnd::RemoteClosed);
                expected.extend([0x88, 0]);
            }
            assert_eq!(frames, expected);
        }
    }

    #[tokio::test]
    async fn binary_frame_header_handles_full_pump_buffer_and_length_boundaries() {
        let (mut viewer, socket) = duplex(HEADER_SPACE + PUMP_BUF_SIZE);
        let ws = WsStream::new(socket);
        for size in [0, 125, 126, 65535, PUMP_BUF_SIZE] {
            let data = vec![0x57; size];
            ws.write_binary_message(&data).await.unwrap();
            assert_eq!(viewer.read_u8().await.unwrap(), 0x82);
            let len = match viewer.read_u8().await.unwrap() {
                126 => viewer.read_u16().await.unwrap() as usize,
                127 => viewer.read_u64().await.unwrap() as usize,
                n => n as usize,
            };
            assert_eq!(len, size);
            let mut received = vec![0; len];
            viewer.read_exact(&mut received).await.unwrap();
            assert_eq!(received, data);
        }
    }

    #[tokio::test]
    async fn relay_keeps_partial_input_across_screen_updates() {
        let (mut viewer, socket) = duplex(4096);
        let (remote, mut server) = duplex(4096);
        let relay = tokio::spawn(async move { WsStream::new(socket).relay(remote).await });
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            // Deliver the mask and only half the masked input before a screen update.
            viewer
                .write_all(&[0x82, 0x84, 1, 2, 3, 4, 9, 5])
                .await
                .unwrap();
            tokio::task::yield_now().await;
            server.write_all(b"update").await.unwrap();
            let mut update = [0; 8];
            viewer.read_exact(&mut update).await.unwrap();
            assert_eq!(&update, b"\x82\x06update");
            viewer.write_all(&[5, 1]).await.unwrap();
            let mut input = [0; 4];
            server.read_exact(&mut input).await.unwrap();
            assert_eq!(input, [8, 7, 6, 5]);
            viewer.write_all(&[0x89, 1, 42, 0x88, 0]).await.unwrap();
            let mut control = [0; 5];
            viewer.read_exact(&mut control).await.unwrap();
            assert_eq!(control, [0x8a, 1, 42, 0x88, 0]);
            assert_eq!(relay.await.unwrap().unwrap(), RelayEnd::ViewerClosed);
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn stalled_framebuffer_does_not_block_input() {
        let (mut viewer, socket) = duplex(16);
        let (remote, mut server) = duplex(4096);
        let relay = tokio::spawn(async move { WsStream::new(socket).relay(remote).await });
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            server.write_all(&[7; 256]).await.unwrap();
            let mut header = [0; 4];
            viewer.read_exact(&mut header).await.unwrap();
            assert_eq!(header, [0x82, 126, 1, 0]);
            // The socket only holds 16 bytes. Leave the frame write blocked.
            viewer.write_all(&[0x82, 1, 42]).await.unwrap();
            assert_eq!(server.read_u8().await.unwrap(), 42);
            let mut frame = [0; 256];
            viewer.read_exact(&mut frame).await.unwrap();
            assert_eq!(frame, [7; 256]);
            server.shutdown().await.unwrap();
            assert_eq!(relay.await.unwrap().unwrap(), RelayEnd::RemoteClosed);
        })
        .await
        .unwrap();
    }

    #[test]
    fn origin_allowlist_blocks_untrusted_web_origins() {
        assert!(is_allowed_origin(Some("tauri://localhost")));
        assert!(is_allowed_origin(Some("https://tauri.localhost")));
        assert!(!is_allowed_origin(Some("https://evil.example")));
        assert!(!is_allowed_origin(Some("http://127.0.0.1:9999")));
    }

    #[tokio::test]
    async fn ws_upgrade_and_masked_binary_round_trip() {
        let (mut client, mut server_sock) = duplex(4096);

        let server = tokio::spawn(async move {
            let info = read_ws_upgrade_request(&mut server_sock).await.unwrap();
            assert_eq!(info.bridge_id, "br-1");
            assert_eq!(info.token, "tok-xyz");
            assert!(info.wants_binary_subprotocol);
            let mut ws = accept_ws_upgrade_io(server_sock, &info).await.unwrap();
            let msg = ws.read_binary_message().await.unwrap().unwrap();
            assert_eq!(msg, b"RFB 003.008\n");
            ws.write_binary_message(b"OK-FRAME").await.unwrap();
        });

        let req = "GET /vnc/br-1?token=tok-xyz HTTP/1.1\r\n\
                   Host: 127.0.0.1\r\n\
                   Origin: tauri://localhost\r\n\
                   Upgrade: websocket\r\n\
                   Connection: Upgrade\r\n\
                   Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
                   Sec-WebSocket-Protocol: binary\r\n\
                   Sec-WebSocket-Version: 13\r\n\r\n";
        client.write_all(req.as_bytes()).await.unwrap();

        let mut resp = vec![0u8; 256];
        let n = client.read(&mut resp).await.unwrap();
        let resp_str = std::str::from_utf8(&resp[..n]).unwrap();
        assert!(resp_str.contains("101 Switching Protocols"));
        assert!(resp_str.contains("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="));

        // Send masked binary frame "RFB 003.008\n"
        let payload = b"RFB 003.008\n";
        let mask = [0x37, 0xFA, 0x21, 0x3D];
        let mut frame = vec![0x82, 0x80 | (payload.len() as u8)];
        frame.extend_from_slice(&mask);
        for (i, &b) in payload.iter().enumerate() {
            frame.push(b ^ mask[i & 3]);
        }
        client.write_all(&frame).await.unwrap();

        // Read unmasked server frame "OK-FRAME"
        let mut reply_hdr = [0u8; 2];
        client.read_exact(&mut reply_hdr).await.unwrap();
        assert_eq!(reply_hdr[0], 0x82);
        let len = (reply_hdr[1] & 0x7F) as usize;
        let mut reply = vec![0u8; len];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(&reply, b"OK-FRAME");

        server.await.unwrap();
    }
}
