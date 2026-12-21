//! Server-side RFB (RFC 6143) protocol version, security, VeNCrypt TLS, and
//! Apple Screen Sharing (ARD Diffie-Hellman Security Type 30) handshake engine.
//!
//! Terminating authentication and TLS inside Rust allows `@novnc/novnc` on the
//! frontend to focus purely on framebuffer decoding and input events, while
//! unlocking full macOS-to-macOS Screen Sharing, Direct TLS, VeNCrypt X.509,
//! and SSH-tunneled VNC without exposing passwords to browser crypto.

use std::future::Future;
use std::pin::Pin;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::vnc::crypto::{ard_encrypt_credentials, vnc_des_challenge_response};
use crate::vnc::tls::{wrap_tls, TlsConnectError, TlsPeerInfo};
use crate::vnc::ws::WsStream;

pub trait AsyncRfbStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> AsyncRfbStream for T {}

pub type BoxedRfbStream = Box<dyn AsyncRfbStream>;

// RFB Security Types
const SEC_INVALID: u8 = 0;
const SEC_NONE: u8 = 1;
const SEC_VNC_AUTH: u8 = 2;
const SEC_VENCRYPT: u8 = 19;
const SEC_APPLE_DH: u8 = 30;

// VeNCrypt Subtypes (u32 BE)
const VENCRYPT_PLAIN: u32 = 256;
const VENCRYPT_X509_NONE: u32 = 260;
const VENCRYPT_X509_VNC: u32 = 261;
const VENCRYPT_X509_PLAIN: u32 = 262;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthRequirement {
    PasswordOnly,
    UsernameAndPassword,
}

#[derive(Debug, Clone)]
pub struct VncCredentials {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone)]
pub struct RfbHandshakeMeta {
    pub server_version: String,
    pub security_label: String,
    pub tls_active: bool,
    pub cert_fingerprint: Option<String>,
}

#[derive(Debug)]
pub enum RfbHandshakeError {
    UntrustedCertificate {
        fingerprint_sha256: String,
        reason: String,
    },
    AuthFailed(String),
    Protocol(String),
}

impl RfbHandshakeError {
    pub fn message(&self) -> String {
        match self {
            RfbHandshakeError::UntrustedCertificate {
                fingerprint_sha256,
                reason,
            } => format!("Untrusted TLS certificate ({fingerprint_sha256}): {reason}"),
            RfbHandshakeError::AuthFailed(m) | RfbHandshakeError::Protocol(m) => m.clone(),
        }
    }
}

async fn read_rfb_reason<S: AsyncRead + Unpin>(stream: &mut S) -> String {
    let mut len_buf = [0u8; 4];
    if stream.read_exact(&mut len_buf).await.is_err() {
        return "server rejected connection".to_string();
    }
    let len = (u32::from_be_bytes(len_buf) as usize).min(4096);
    if len == 0 {
        return "server rejected connection".to_string();
    }
    let mut msg = vec![0u8; len];
    if stream.read_exact(&mut msg).await.is_err() {
        return "server rejected connection".to_string();
    }
    String::from_utf8_lossy(&msg).trim().to_string()
}

async fn read_security_result<S: AsyncRead + Unpin>(stream: &mut S, rfb_minor: u32) -> Result<(), RfbHandshakeError> {
    let mut status_buf = [0u8; 4];
    stream
        .read_exact(&mut status_buf)
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed reading SecurityResult: {e}")))?;
    let status = u32::from_be_bytes(status_buf);
    if status == 0 {
        return Ok(());
    }
    let reason = if rfb_minor >= 8 {
        read_rfb_reason(stream).await
    } else {
        "authentication failed".to_string()
    };
    Err(RfbHandshakeError::AuthFailed(reason))
}

fn parse_rfb_version(raw: &[u8; 12]) -> Result<(u32, u32, String), RfbHandshakeError> {
    let text = std::str::from_utf8(raw)
        .map_err(|_| RfbHandshakeError::Protocol("remote endpoint did not send an RFB version banner".to_string()))?;
    if !text.starts_with("RFB ") || !text.ends_with('\n') {
        return Err(RfbHandshakeError::Protocol(format!(
            "unexpected RFB banner: {:?}",
            text.trim()
        )));
    }
    let body = &text[4..11];
    let (maj_s, min_s) = body
        .split_once('.')
        .ok_or_else(|| RfbHandshakeError::Protocol(format!("malformed RFB version: {body}")))?;
    let maj = maj_s
        .parse::<u32>()
        .map_err(|_| RfbHandshakeError::Protocol(format!("malformed RFB major version: {maj_s}")))?;
    let min = min_s
        .parse::<u32>()
        .map_err(|_| RfbHandshakeError::Protocol(format!("malformed RFB minor version: {min_s}")))?;
    Ok((maj, min, text.trim().to_string()))
}

fn choose_client_version(server_major: u32, server_minor: u32) -> (u32, &'static [u8; 12]) {
    // Apple Screen Sharing advertises RFB 003.889; responding with RFB 003.008
    // negotiates standard RFB 3.8 framing + Security Type 30 (Apple DH) or 2.
    if server_major > 3 || server_minor >= 8 {
        (8, b"RFB 003.008\n")
    } else if server_minor == 7 {
        (7, b"RFB 003.007\n")
    } else {
        (3, b"RFB 003.003\n")
    }
}

fn pick_preferred_security_type(types: &[u8], prefer_apple_dh: bool) -> Option<u8> {
    // Prefer encrypted / stronger mechanisms first:
    // VeNCrypt (19) > Apple DH (30) > VNC Auth (2) > None (1).
    let order: &[u8] = if prefer_apple_dh {
        &[SEC_APPLE_DH, SEC_VENCRYPT, SEC_VNC_AUTH, SEC_NONE]
    } else {
        &[SEC_VENCRYPT, SEC_APPLE_DH, SEC_VNC_AUTH, SEC_NONE]
    };
    order.iter().copied().find(|candidate| types.contains(candidate))
}

async fn do_vnc_auth<S, F>(
    stream: &mut S,
    server_version: &str,
    security_label: &str,
    rfb_minor: u32,
    get_credentials: &mut F,
) -> Result<(), RfbHandshakeError>
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: FnMut(
        AuthRequirement,
        &str,
        &str,
    ) -> Pin<Box<dyn Future<Output = Result<VncCredentials, String>> + Send>>,
{
    let mut challenge = [0u8; 16];
    stream
        .read_exact(&mut challenge)
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed reading VNC challenge: {e}")))?;

    let creds = get_credentials(AuthRequirement::PasswordOnly, server_version, security_label)
        .await
        .map_err(RfbHandshakeError::AuthFailed)?;
    let response = vnc_des_challenge_response(&creds.password, challenge);
    stream
        .write_all(&response)
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed writing VNC auth response: {e}")))?;
    stream
        .flush()
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed flushing VNC auth response: {e}")))?;

    read_security_result(stream, rfb_minor).await
}

async fn do_plain_auth<S, F>(
    stream: &mut S,
    server_version: &str,
    security_label: &str,
    rfb_minor: u32,
    get_credentials: &mut F,
) -> Result<(), RfbHandshakeError>
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: FnMut(
        AuthRequirement,
        &str,
        &str,
    ) -> Pin<Box<dyn Future<Output = Result<VncCredentials, String>> + Send>>,
{
    let creds = get_credentials(AuthRequirement::UsernameAndPassword, server_version, security_label)
        .await
        .map_err(RfbHandshakeError::AuthFailed)?;
    let user_bytes = creds.username.as_bytes();
    let pass_bytes = creds.password.as_bytes();
    let mut payload = Vec::with_capacity(8 + user_bytes.len() + pass_bytes.len());
    payload.extend_from_slice(&(user_bytes.len() as u32).to_be_bytes());
    payload.extend_from_slice(&(pass_bytes.len() as u32).to_be_bytes());
    payload.extend_from_slice(user_bytes);
    payload.extend_from_slice(pass_bytes);

    stream
        .write_all(&payload)
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed writing Plain auth payload: {e}")))?;
    stream
        .flush()
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed flushing Plain auth payload: {e}")))?;

    read_security_result(stream, rfb_minor).await
}

async fn do_apple_dh_auth<S, F>(
    stream: &mut S,
    server_version: &str,
    rfb_minor: u32,
    get_credentials: &mut F,
) -> Result<(), RfbHandshakeError>
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: FnMut(
        AuthRequirement,
        &str,
        &str,
    ) -> Pin<Box<dyn Future<Output = Result<VncCredentials, String>> + Send>>,
{
    let mut header = [0u8; 4];
    stream
        .read_exact(&mut header)
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed reading Apple DH header: {e}")))?;
    let generator = u16::from_be_bytes([header[0], header[1]]);
    let key_length = u16::from_be_bytes([header[2], header[3]]) as usize;
    if !(16..=512).contains(&key_length) {
        return Err(RfbHandshakeError::Protocol(format!(
            "unsupported Apple DH key length: {key_length} bytes"
        )));
    }

    let mut prime = vec![0u8; key_length];
    let mut server_pub = vec![0u8; key_length];
    stream
        .read_exact(&mut prime)
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed reading Apple DH prime: {e}")))?;
    stream
        .read_exact(&mut server_pub)
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed reading Apple DH server key: {e}")))?;

    let creds = get_credentials(
        AuthRequirement::UsernameAndPassword,
        server_version,
        "Apple Screen Sharing (DH)",
    )
    .await
    .map_err(RfbHandshakeError::AuthFailed)?;

    let (encrypted_block, client_pub) =
        ard_encrypt_credentials(generator, key_length, &prime, &server_pub, &creds.username, &creds.password)
            .map_err(RfbHandshakeError::Protocol)?;

    let mut out = Vec::with_capacity(128 + client_pub.len());
    out.extend_from_slice(&encrypted_block);
    out.extend_from_slice(&client_pub);
    stream
        .write_all(&out)
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed writing Apple DH response: {e}")))?;
    stream
        .flush()
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed flushing Apple DH response: {e}")))?;

    read_security_result(stream, rfb_minor).await
}

/// Complete the RFB version and security handshake against a remote VNC server.
/// On success, the returned stream is authenticated and positioned right at
/// `ClientInit`, ready to pump raw RFB frames with a local `@novnc/novnc` client.
pub async fn perform_rfb_handshake<F>(
    mut stream: BoxedRfbStream,
    tls_host: &str,
    initial_tls: Option<TlsPeerInfo>,
    trusted_fingerprint: Option<String>,
    mut get_credentials: F,
) -> Result<(BoxedRfbStream, RfbHandshakeMeta), RfbHandshakeError>
where
    F: FnMut(
        AuthRequirement,
        &str,
        &str,
    ) -> Pin<Box<dyn Future<Output = Result<VncCredentials, String>> + Send>>,
{
    let mut ver_buf = [0u8; 12];
    stream
        .read_exact(&mut ver_buf)
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed reading RFB server version: {e}")))?;
    let (srv_maj, srv_min, server_version) = parse_rfb_version(&ver_buf)?;
    let (rfb_minor, client_ver) = choose_client_version(srv_maj, srv_min);

    stream
        .write_all(client_ver)
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed writing RFB client version: {e}")))?;
    stream
        .flush()
        .await
        .map_err(|e| RfbHandshakeError::Protocol(format!("failed flushing RFB client version: {e}")))?;

    let mut tls_active = initial_tls.is_some();
    let mut cert_fingerprint = initial_tls.map(|t| t.fingerprint_sha256);

    // Negotiate security type
    let chosen_type: u8 = if rfb_minor == 3 {
        let mut buf = [0u8; 4];
        stream
            .read_exact(&mut buf)
            .await
            .map_err(|e| RfbHandshakeError::Protocol(format!("failed reading RFB 3.3 security type: {e}")))?;
        let st = u32::from_be_bytes(buf);
        if st == 0 {
            let reason = read_rfb_reason(&mut stream).await;
            return Err(RfbHandshakeError::Protocol(reason));
        }
        st as u8
    } else {
        let mut count_buf = [0u8; 1];
        stream
            .read_exact(&mut count_buf)
            .await
            .map_err(|e| RfbHandshakeError::Protocol(format!("failed reading security type count: {e}")))?;
        let count = count_buf[0] as usize;
        if count == 0 {
            let reason = read_rfb_reason(&mut stream).await;
            return Err(RfbHandshakeError::Protocol(reason));
        }
        let mut types = vec![0u8; count];
        stream
            .read_exact(&mut types)
            .await
            .map_err(|e| RfbHandshakeError::Protocol(format!("failed reading security types: {e}")))?;

        let is_apple_server = srv_min == 889;
        let selected = pick_preferred_security_type(&types, is_apple_server).ok_or_else(|| {
            RfbHandshakeError::Protocol(format!(
                "server offered unsupported RFB security types: {types:?}"
            ))
        })?;

        stream
            .write_all(&[selected])
            .await
            .map_err(|e| RfbHandshakeError::Protocol(format!("failed selecting security type: {e}")))?;
        stream
            .flush()
            .await
            .map_err(|e| RfbHandshakeError::Protocol(format!("failed flushing security type: {e}")))?;
        selected
    };

    let security_label = match chosen_type {
        SEC_INVALID => {
            return Err(RfbHandshakeError::Protocol(
                "server returned invalid security type 0".to_string(),
            ));
        }
        SEC_NONE => {
            if rfb_minor >= 8 {
                read_security_result(&mut stream, rfb_minor).await?;
            }
            if tls_active {
                "Direct TLS (None)".to_string()
            } else {
                "None".to_string()
            }
        }
        SEC_VNC_AUTH => {
            let label = if tls_active { "Direct TLS + VNC Auth" } else { "VNC Auth" };
            do_vnc_auth(&mut stream, &server_version, label, rfb_minor, &mut get_credentials).await?;
            label.to_string()
        }
        SEC_APPLE_DH => {
            do_apple_dh_auth(&mut stream, &server_version, rfb_minor, &mut get_credentials).await?;
            "Apple Screen Sharing (DH)".to_string()
        }
        SEC_VENCRYPT => {
            // 1. Exchange VeNCrypt version (expect 0.2)
            let mut v_buf = [0u8; 2];
            stream
                .read_exact(&mut v_buf)
                .await
                .map_err(|e| RfbHandshakeError::Protocol(format!("VeNCrypt version read failed: {e}")))?;
            if v_buf[0] != 0 || v_buf[1] < 2 {
                return Err(RfbHandshakeError::Protocol(format!(
                    "unsupported VeNCrypt version {}.{}",
                    v_buf[0], v_buf[1]
                )));
            }
            stream
                .write_all(&[0, 2])
                .await
                .map_err(|e| RfbHandshakeError::Protocol(format!("VeNCrypt version write failed: {e}")))?;
            stream
                .flush()
                .await
                .map_err(|e| RfbHandshakeError::Protocol(format!("VeNCrypt version flush failed: {e}")))?;

            let mut status = [0u8; 1];
            stream
                .read_exact(&mut status)
                .await
                .map_err(|e| RfbHandshakeError::Protocol(format!("VeNCrypt status read failed: {e}")))?;
            if status[0] != 0 {
                return Err(RfbHandshakeError::Protocol(
                    "server rejected VeNCrypt 0.2".to_string(),
                ));
            }

            // 2. Read subtype list
            let mut st_count = [0u8; 1];
            stream
                .read_exact(&mut st_count)
                .await
                .map_err(|e| RfbHandshakeError::Protocol(format!("VeNCrypt subtype count read failed: {e}")))?;
            let mut subtypes = Vec::with_capacity(st_count[0] as usize);
            for _ in 0..st_count[0] {
                let mut sb = [0u8; 4];
                stream
                    .read_exact(&mut sb)
                    .await
                    .map_err(|e| RfbHandshakeError::Protocol(format!("VeNCrypt subtype read failed: {e}")))?;
                subtypes.push(u32::from_be_bytes(sb));
            }

            let preferred_order = [
                VENCRYPT_X509_VNC,
                VENCRYPT_X509_PLAIN,
                VENCRYPT_X509_NONE,
                VENCRYPT_PLAIN,
            ];
            let subtype = preferred_order
                .into_iter()
                .find(|s| subtypes.contains(s))
                .ok_or_else(|| {
                    RfbHandshakeError::Protocol(format!(
                        "VeNCrypt server offered no X.509/Plain subtypes (offered: {subtypes:?}). \
                         Configure X509Vnc/X509Plain/X509None on the VNC server or use SSH tunneling."
                    ))
                })?;

            stream
                .write_all(&subtype.to_be_bytes())
                .await
                .map_err(|e| RfbHandshakeError::Protocol(format!("VeNCrypt subtype write failed: {e}")))?;
            stream
                .flush()
                .await
                .map_err(|e| RfbHandshakeError::Protocol(format!("VeNCrypt subtype flush failed: {e}")))?;

            // Server replies 1 = OK for subtype acceptance
            let mut ack = [0u8; 1];
            stream
                .read_exact(&mut ack)
                .await
                .map_err(|e| RfbHandshakeError::Protocol(format!("VeNCrypt subtype ack failed: {e}")))?;
            if ack[0] != 1 {
                return Err(RfbHandshakeError::Protocol(format!(
                    "server rejected VeNCrypt subtype {subtype}"
                )));
            }

            // 3. Upgrade transport to TLS for X.509 subtypes
            let needs_tls = matches!(
                subtype,
                VENCRYPT_X509_NONE | VENCRYPT_X509_VNC | VENCRYPT_X509_PLAIN
            );
            if needs_tls {
                let (tls_stream, peer_info) =
                    wrap_tls(stream, tls_host, trusted_fingerprint)
                        .await
                        .map_err(|e| match e {
                            TlsConnectError::UntrustedCertificate {
                                fingerprint_sha256,
                                reason,
                            } => RfbHandshakeError::UntrustedCertificate {
                                fingerprint_sha256,
                                reason,
                            },
                            TlsConnectError::Failed(msg) => RfbHandshakeError::Protocol(msg),
                        })?;
                stream = Box::new(tls_stream);
                tls_active = true;
                cert_fingerprint = Some(peer_info.fingerprint_sha256);
            }

            // 4. Perform subtype authentication over the (now TLS-encrypted) stream
            match subtype {
                VENCRYPT_X509_NONE => {
                    read_security_result(&mut stream, rfb_minor).await?;
                    "VeNCrypt X509None".to_string()
                }
                VENCRYPT_X509_VNC => {
                    do_vnc_auth(
                        &mut stream,
                        &server_version,
                        "VeNCrypt X509Vnc",
                        rfb_minor,
                        &mut get_credentials,
                    )
                    .await?;
                    "VeNCrypt X509Vnc".to_string()
                }
                VENCRYPT_X509_PLAIN => {
                    do_plain_auth(
                        &mut stream,
                        &server_version,
                        "VeNCrypt X509Plain",
                        rfb_minor,
                        &mut get_credentials,
                    )
                    .await?;
                    "VeNCrypt X509Plain".to_string()
                }
                VENCRYPT_PLAIN => {
                    do_plain_auth(
                        &mut stream,
                        &server_version,
                        "VeNCrypt Plain",
                        rfb_minor,
                        &mut get_credentials,
                    )
                    .await?;
                    "VeNCrypt Plain".to_string()
                }
                _ => unreachable!(),
            }
        }
        other => {
            return Err(RfbHandshakeError::Protocol(format!(
                "unsupported RFB security type {other}"
            )));
        }
    };

    Ok((
        stream,
        RfbHandshakeMeta {
            server_version,
            security_label,
            tls_active,
            cert_fingerprint,
        },
    ))
}

/// Speak the minimal RFB 3.8 Security-None handshake to our local `@novnc/novnc`
/// client so it transitions directly to `ClientInit` and joins the already-
/// authenticated remote stream.
pub async fn accept_local_novnc_handshake(ws: &mut WsStream) -> Result<(), String> {
    // 1. Send RFB 3.8 server version
    ws.write_binary_message(b"RFB 003.008\n").await?;

    // 2. Read client version (12 bytes; may arrive across frames)
    let mut client_ver = Vec::with_capacity(12);
    while client_ver.len() < 12 {
        let Some(chunk) = ws.read_binary_message().await? else {
            return Err("local noVNC client disconnected during version handshake".to_string());
        };
        client_ver.extend_from_slice(&chunk);
    }
    if !client_ver.starts_with(b"RFB ") {
        return Err("invalid RFB client version from local noVNC".to_string());
    }

    // 3. Offer Security Type 1 (None)
    ws.write_binary_message(&[1, SEC_NONE]).await?;

    // 4. Read client selection (1 byte, may have arrived after client_ver)
    let mut selected_buf = if client_ver.len() > 12 {
        client_ver[12..].to_vec()
    } else {
        Vec::new()
    };
    while selected_buf.is_empty() {
        let Some(chunk) = ws.read_binary_message().await? else {
            return Err("local noVNC client disconnected during security selection".to_string());
        };
        selected_buf.extend_from_slice(&chunk);
    }
    if selected_buf[0] != SEC_NONE {
        return Err(format!(
            "local noVNC client selected unexpected security type {}",
            selected_buf[0]
        ));
    }

    // 5. Send SecurityResult: OK (0u32)
    ws.write_binary_message(&[0, 0, 0, 0]).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    #[test]
    fn apple_003_889_negotiates_standard_3_8_and_prefers_type_30() {
        let (maj, min, label) = parse_rfb_version(b"RFB 003.889\n").unwrap();
        assert_eq!((maj, min), (3, 889));
        assert_eq!(label, "RFB 003.889");
        let (client_min, banner) = choose_client_version(maj, min);
        assert_eq!(client_min, 8);
        assert_eq!(banner, b"RFB 003.008\n");
        assert_eq!(pick_preferred_security_type(&[2, 30, 35, 36], true), Some(30));
    }

    #[tokio::test]
    async fn vnc_auth_handshake_succeeds_against_mock_server() {
        let (client_io, mut server_io) = duplex(1024);
        let challenge = [7u8; 16];
        const TEST_PASSWORD: &str = "test-pw";
        let expected_resp = vnc_des_challenge_response(TEST_PASSWORD, challenge);

        let server = tokio::spawn(async move {
            server_io.write_all(b"RFB 003.008\n").await.unwrap();
            let mut cv = [0u8; 12];
            server_io.read_exact(&mut cv).await.unwrap();
            assert_eq!(&cv, b"RFB 003.008\n");
            server_io.write_all(&[1, SEC_VNC_AUTH]).await.unwrap();
            let mut chosen = [0u8; 1];
            server_io.read_exact(&mut chosen).await.unwrap();
            assert_eq!(chosen[0], SEC_VNC_AUTH);
            server_io.write_all(&challenge).await.unwrap();
            let mut resp = [0u8; 16];
            server_io.read_exact(&mut resp).await.unwrap();
            assert_eq!(resp, expected_resp);
            server_io.write_all(&0u32.to_be_bytes()).await.unwrap();
        });

        let (_stream, meta) = perform_rfb_handshake(
            Box::new(client_io),
            "localhost",
            None,
            None,
            |req, _, _| {
                assert_eq!(req, AuthRequirement::PasswordOnly);
                Box::pin(async {
                    Ok(VncCredentials {
                        username: String::new(),
                        password: TEST_PASSWORD.to_string(),
                    })
                })
            },
        )
        .await
        .expect("VNC auth handshake should succeed");

        assert_eq!(meta.security_label, "VNC Auth");
        assert!(!meta.tls_active);
        server.await.unwrap();
    }
}
