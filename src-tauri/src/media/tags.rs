//! Parse tags from the cached prefix. For Ogg the granule position on
//! the final page also provides sample timing without scanning the audio.
use serde::Serialize;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Tags {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u16>,
}

fn synchsafe(v: &[u8]) -> Option<usize> {
    v.iter()
        .try_fold(0usize, |n, &b| (b < 128).then_some((n << 7) | b as usize))
}

fn id3_text(v: &[u8]) -> Option<String> {
    let (&enc, raw) = v.split_first()?;
    let data = &raw[..raw.len().min(1024)];
    let text = match enc {
        0 => data.iter().map(|&b| char::from(b)).collect(),
        1 | 2 => {
            let le = data.starts_with(&[255, 254]);
            let it = data.chunks_exact(2).map(|p| {
                if le {
                    u16::from_le_bytes([p[0], p[1]])
                } else {
                    u16::from_be_bytes([p[0], p[1]])
                }
            });
            char::decode_utf16(it).filter_map(|ch| ch.ok()).collect()
        }
        3 => String::from_utf8_lossy(data).into_owned(),
        _ => return None,
    };
    let value: String = text
        .trim_start_matches('\u{feff}')
        .split('\0')
        .next()?
        .trim()
        .chars()
        .filter(|ch| !ch.is_control())
        .take(200)
        .collect();
    (!value.is_empty()).then_some(value)
}

pub(super) fn parse(b: &[u8]) -> Tags {
    let mut t = Tags::default();
    if b.len() >= 10 && b.starts_with(b"ID3") && matches!(b[3], 3 | 4) && b[5] & 0xc0 == 0 {
        let end = b.len().min(10 + synchsafe(&b[6..10]).unwrap_or(0));
        let mut i = 10;
        while i + 10 <= end && b[i] != 0 {
            let bytes = &b[i + 4..i + 8];
            let length = if b[3] == 4 {
                synchsafe(bytes).unwrap_or(0)
            } else {
                u32::from_be_bytes(bytes.try_into().unwrap()) as usize
            };
            let next = i + 10 + length;
            if length == 0 || next > end {
                break;
            }
            let value = &b[i + 10..next];
            match &b[i..i + 4] {
                b"TIT2" => t.title = id3_text(value),
                b"TPE1" => t.artist = id3_text(value),
                b"TALB" => t.album = id3_text(value),
                _ => {}
            }
            i = next;
        }
    } else if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WAVE") {
        let mut i = 12;
        while i + 8 <= b.len() {
            let size = u32::from_le_bytes(b[i + 4..i + 8].try_into().unwrap()) as usize;
            if b[i..i + 4] == *b"fmt " && size >= 8 && i + 16 <= b.len() {
                t.channels = Some(u16::from_le_bytes(b[i + 10..i + 12].try_into().unwrap()));
                t.sample_rate = Some(u32::from_le_bytes(b[i + 12..i + 16].try_into().unwrap()));
                break;
            }
            i += 8 + size + size % 2;
        }
    } else if b.len() >= 42 && b.starts_with(b"fLaC") && b[4] & 127 == 0 {
        let format = u32::from_be_bytes(b[18..22].try_into().unwrap());
        t.sample_rate = Some(format >> 12);
        t.channels = Some((((format >> 9) & 7) + 1) as u16);
    }
    t
}

// RFC 3533 page header, followed by its lacing values and packet data.
fn ogg_page(b: &[u8]) -> Option<(u8, u32, u64, &[u8])> {
    if b.get(..5)? != b"OggS\0" {
        return None;
    }
    let n = *b.get(26)? as usize;
    let length: usize = b.get(27..27 + n)?.iter().map(|&v| v as usize).sum();
    let serial = u32::from_le_bytes(b[14..18].try_into().ok()?);
    let granule = u64::from_le_bytes(b[6..14].try_into().ok()?);
    Some((b[5], serial, granule, b.get(27 + n..27 + n + length)?))
}

fn last_granule(tail: &[u8], serial: u32) -> Option<u64> {
    let p = tail.windows(4).rposition(|b| b == b"OggS")?;
    let page = &tail[p..];
    let (flags, id, pos, body) = ogg_page(page)?;
    (flags & 4 != 0
        && serial == id
        && pos <= i64::MAX as u64
        && 27 + page[26] as usize + body.len() == page.len())
    .then_some(pos)
}

impl Tags {
    pub async fn audio_duration(&mut self, head: &[u8], cache: &super::Cache) -> Option<f64> {
        if head.starts_with(b"fLaC")
            && head.get(4).is_some_and(|v| v & 127 == 0)
            && head.get(5..8) == Some(&[0, 0, 34])
        {
            // The final 36 bits of this STREAMINFO field count interchannel
            // samples. Zero means unknown (RFC 9639 section 8.2).
            let samples = u64::from_be_bytes(head.get(18..26)?.try_into().ok()?) & 0x0f_ffff_ffff;
            let rate = self.sample_rate?;
            return (samples > 0 && rate > 0).then(|| samples as f64 / rate as f64);
        }
        let (2, serial, 0, packet) = ogg_page(head)? else {
            return None;
        };
        let (rate, channels, skip) = if packet.starts_with(b"OpusHead") {
            // Opus granule positions always use a 48 kHz clock (RFC 7845).
            (
                48000,
                *packet.get(9)?,
                u16::from_le_bytes(packet.get(10..12)?.try_into().ok()?) as u64,
            )
        } else if packet.starts_with(b"\x01vorbis\0\0\0\0") {
            (
                u32::from_le_bytes(packet.get(12..16)?.try_into().ok()?),
                packet[11],
                0,
            )
        } else {
            return None;
        };
        if rate == 0 || channels == 0 {
            return None;
        }
        self.channels = Some(channels as u16);
        self.sample_rate = Some(rate);
        // Decline chained or truncated streams. Never ask the decoder to
        // compute timing by walking the entire file over SSH.
        let tail;
        let bytes = if cache.size == head.len() as u64 {
            head
        } else {
            let at = (cache.size - 1) / super::PAGE;
            let start = at.saturating_sub(1) * super::PAGE;
            if start <= head.len() as u64 {
                return None;
            }
            tail = cache
                .read(start, (cache.size - start) as usize, 1)
                .await
                .ok()?;
            &tail
        };
        let samples = last_granule(bytes, serial)?.checked_sub(skip)?;
        (samples > 0).then(|| samples as f64 / rate as f64)
    }
}
