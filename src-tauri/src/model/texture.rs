//! Inspect encoded texture dimensions before allowing a GPU allocation.
//! Format identity comes from the bytes, never an asset-supplied media type.
pub(super) fn dimensions(bytes: &[u8]) -> Option<(u32, u32, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR") {
        let w = u32::from_be_bytes(bytes.get(16..20)?.try_into().ok()?);
        let h = u32::from_be_bytes(bytes.get(20..24)?.try_into().ok()?);
        return Some((w, h, "image/png"));
    }
    if bytes.starts_with(&[0xff, 0xd8]) {
        let mut i = 2;
        while bytes.get(i) == Some(&0xff) {
            i += 1;
            let marker = *bytes.get(i)?;
            i += 1;
            match marker {
                0xff => {
                    i -= 1;
                    continue;
                }
                1 | 0xd0..=0xd7 => continue,
                0xda | 0xd9 => return None,
                _ => {}
            }
            let len = u16::from_be_bytes(bytes.get(i..i + 2)?.try_into().ok()?) as usize;
            if len < 2 || i + len > bytes.len() {
                return None;
            }
            if matches!(marker,0xc0..=0xc3|0xc5..=0xc7|0xc9..=0xcb|0xcd..=0xcf) && len >= 8 {
                let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]);
                let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]);
                return Some((w.into(), h.into(), "image/jpeg"));
            }
            i += len;
        }
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12)? == b"WEBP" {
        let (w, h) = match bytes.get(12..16)? {
            b"VP8X" if bytes.len() >= 30 => {
                let u24 = |i: usize| u32::from_le_bytes([bytes[i], bytes[i + 1], bytes[i + 2], 0]);
                (1 + u24(24), 1 + u24(27))
            }
            b"VP8L" if bytes.get(20) == Some(&0x2f) => {
                let v = u32::from_le_bytes(bytes.get(21..25)?.try_into().ok()?);
                (1 + (v & 16383), 1 + ((v >> 14) & 16383))
            }
            b"VP8 " if bytes.len() >= 30 && bytes[23..26] == [0x9d, 1, 0x2a] => (
                (u16::from_le_bytes([bytes[26], bytes[27]]) & 16383) as u32,
                (u16::from_le_bytes([bytes[28], bytes[29]]) & 16383) as u32,
            ),
            _ => return None,
        };
        return Some((w, h, "image/webp"));
    }
    None
}
