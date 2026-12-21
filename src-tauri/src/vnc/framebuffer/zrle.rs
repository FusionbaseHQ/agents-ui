//! ZRLE uses one continuous zlib stream per connection. Only the
//! compressed length is on the wire. Inflate a bounded window, then
//! expand whole tiles directly into the worker's RGBX framebuffer.
use super::{invalid, word, zlib, Area, Desktop, ErrorKind, Read, Result};
use std::ops::Range;

const TILE: usize = 64;
const WINDOW: usize = 64 * 1024;
// Tag, largest palette and at most four bytes per pixel (plain RLE).
const MAX_TILE: usize = 1 + 127 * 3 + TILE * TILE * 4;

#[derive(Default)]
pub(super) struct Decoder {
    stream: zlib::Stream,
    input: Vec<u8>,
    output: Vec<u8>,
}

impl Decoder {
    pub(super) fn rect(&mut self, r: &mut impl Read, d: &mut Desktop, area: Area) -> Result<()> {
        let n = word(r)? as usize;
        if n == 0 || n > 64 * 1024 * 1024 {
            return invalid();
        }
        self.input.resize(WINDOW, 0);
        self.output.resize(WINDOW, 0);
        let mut block = Block {
            stream: &mut self.stream,
            input: &mut self.input,
            unread: 0..0,
            remaining: n,
        };
        let [x, y, w, h] = area;
        let output = &mut self.output;
        let (mut start, mut end) = (0, 0);
        let mut finished = false;
        for top in (y..y + h).step_by(TILE) {
            for left in (x..x + w).step_by(TILE) {
                if end - start < MAX_TILE && !finished {
                    output.copy_within(start..end, 0);
                    end -= start;
                    start = 0;
                    end += block.fill(r, &mut output[end..])?;
                    finished = end < WINDOW;
                }
                let mut data = &output[start..end];
                let tile = [left, top, TILE.min(x + w - left), TILE.min(y + h - top)];
                decode_tile(&mut data, d, tile)?;
                start = end - data.len();
            }
        }
        // Drain a trailing sync marker even on an exact window boundary.
        // Never take bytes from the next RFB rectangle or accept extra pixels.
        if start != end || (!finished && block.fill(r, &mut [0])? != 0) {
            return invalid();
        }
        Ok(())
    }
}

struct Block<'a> {
    stream: &'a mut zlib::Stream,
    input: &'a mut [u8],
    unread: Range<usize>,
    remaining: usize,
}

impl Block<'_> {
    fn fill(&mut self, r: &mut impl Read, out: &mut [u8]) -> Result<usize> {
        let mut used = 0;
        while used < out.len() {
            if self.unread.is_empty() && self.remaining > 0 {
                let take = self.remaining.min(self.input.len());
                r.read_exact(&mut self.input[..take])?;
                self.unread = 0..take;
                self.remaining -= take;
            }
            let (read, written) = self
                .stream
                .inflate(&self.input[self.unread.clone()], &mut out[used..])?;
            self.unread.start += read;
            used += written;
            if self.unread.is_empty() && self.remaining == 0 {
                break;
            }
        }
        Ok(used)
    }
}

fn take<'a>(data: &mut &'a [u8], n: usize) -> Result<&'a [u8]> {
    let (front, rest) = data.split_at_checked(n).ok_or(ErrorKind::InvalidData)?;
    *data = rest;
    Ok(front)
}

fn color(data: &mut &[u8]) -> Result<[u8; 4]> {
    let rgb = take(data, 3)?;
    Ok([rgb[0], rgb[1], rgb[2], 255])
}

fn decode_tile(data: &mut &[u8], d: &mut Desktop, area: Area) -> Result<()> {
    let [x, y, w, h] = area;
    let mode = take(data, 1)?[0];
    match mode {
        0 => {
            let input = take(data, w * h * 3)?;
            for (row, line) in input.chunks_exact(w * 3).enumerate() {
                let start = ((y + row) * d.w + x) * 4;
                let dst = d.pixels[start..start + w * 4].as_chunks_mut::<4>().0;
                for (pixel, rgb) in dst.iter_mut().zip(line.as_chunks::<3>().0) {
                    *pixel = [rgb[0], rgb[1], rgb[2], 255];
                }
            }
            return Ok(());
        }
        1 => {
            d.fill(area, color(data)?);
            return Ok(());
        }
        2..=16 | 128 | 130..=255 => {}
        _ => return invalid(),
    }

    let mut palette = [[0; 4]; 127];
    let colors = &mut palette[..(mode & 127) as usize];
    for entry in colors.iter_mut() {
        *entry = color(data)?;
    }
    if mode < 128 {
        // Packed palette indices begin at the most significant bit and
        // restart at a byte boundary on every row, even on an edge tile.
        let bits = match mode {
            2 => 1,
            3 | 4 => 2,
            _ => 4,
        };
        let mask = (1 << bits) - 1;
        let stride = (w * bits).div_ceil(8);
        for (row, line) in take(data, stride * h)?.chunks_exact(stride).enumerate() {
            let start = ((y + row) * d.w + x) * 4;
            let dst = d.pixels[start..start + w * 4].as_chunks_mut::<4>().0;
            for (group, &value) in dst.chunks_mut(8 / bits).zip(line) {
                for (i, pixel) in group.iter_mut().enumerate() {
                    let index = (value >> (8 - (i + 1) * bits)) & mask;
                    *pixel = *colors.get(index as usize).ok_or(ErrorKind::InvalidData)?;
                }
            }
        }
        return Ok(());
    }

    // RLE runs may cross a row but never a tile.
    let mut position = 0;
    while position < w * h {
        let (pixel, run) = if mode == 128 {
            (color(data)?, true)
        } else {
            let tag = take(data, 1)?[0];
            let pixel = *colors
                .get((tag & 127) as usize)
                .ok_or(ErrorKind::InvalidData)?;
            (pixel, tag >= 128)
        };
        let mut length = 1;
        if run {
            loop {
                let part = take(data, 1)?[0];
                length += part as usize;
                if length > w * h - position {
                    return invalid();
                }
                if part < 255 {
                    break;
                }
            }
        }
        while length > 0 {
            let column = position % w;
            let count = length.min(w - column);
            let start = ((y + position / w) * d.w + x + column) * 4;
            d.pixels[start..start + count * 4]
                .as_chunks_mut::<4>()
                .0
                .fill(pixel);
            position += count;
            length -= count;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Uncompressed DEFLATE blocks and a sync marker, for deterministic
    // fixtures without another compression library.
    fn stored(bytes: &[u8]) -> Vec<u8> {
        let mut payload = vec![0x78, 1];
        for chunk in bytes.chunks(u16::MAX as usize) {
            let n = chunk.len() as u16;
            payload.push(0);
            payload.extend(n.to_le_bytes());
            payload.extend((!n).to_le_bytes());
            payload.extend(chunk);
        }
        payload.extend([0, 0, 0, 255, 255]);
        let mut wire = (payload.len() as u32).to_be_bytes().to_vec();
        wire.extend(payload);
        wire
    }

    fn tile(bytes: &[u8], w: usize, h: usize) -> Result<Vec<u8>> {
        let mut d = Desktop::default();
        d.init(w + 4, h + 4).unwrap();
        let area = [1, 2, w, h];
        Decoder::default().rect(&mut stored(bytes).as_slice(), &mut d, area)?;
        assert_eq!(d.extract([w + 1, 2, 1, h]), vec![0; h * 4]);
        Ok(d.extract(area).into_iter().step_by(4).collect())
    }

    #[test]
    fn packed_indices_restart_on_each_short_row() {
        for (n, indices) in [
            (2, &[0x57, 0xa2][..]),
            (3, &[0x18, 0x40]),
            (5, &[0x12, 0x3f, 0x40, 0x1f]),
        ] {
            let mut plain = vec![n];
            for i in 0..n {
                plain.extend([i, 5, 6]);
            }
            plain.extend(indices);
            let expected = match n {
                2 => [0, 1, 0, 1, 0, 1],
                3 => [0, 1, 2, 1, 0, 0],
                _ => [1, 2, 3, 4, 0, 1],
            };
            assert_eq!(tile(&plain, 3, 2).unwrap(), expected);
        }
    }

    #[test]
    fn runs_and_solid_tiles_cover_clipped_edges() {
        let mut plain = vec![128, 99, 2, 3];
        plain.extend([255; 16]);
        plain.push(15);
        plain.extend([1, 7, 8, 9]);
        plain.extend([130, 41, 5, 6, 42, 8, 9, 0, 129, 62]);
        plain.extend([1, 77, 12, 13]);
        let pixels = tile(&plain, 65, 65).unwrap();
        for row in pixels[..65 * 64].chunks_exact(65) {
            assert_eq!(&row[..64], &[99; 64]);
            assert_eq!(row[64], 7);
        }
        assert_eq!(pixels[65 * 64], 41);
        assert!(pixels[65 * 64 + 1..65 * 65 - 1].iter().all(|&b| b == 42));
        assert_eq!(pixels[65 * 65 - 1], 77);
        let plain = [130, 7, 0, 1, 8, 0, 1, 128, 4, 1];
        assert_eq!(tile(&plain, 3, 2).unwrap(), [7, 7, 7, 7, 7, 8]);
    }

    #[test]
    fn exact_window_and_crossing_tiles_do_not_consume_the_next_encoding() {
        for columns in [4, 5, 13] {
            let mut plain = Vec::new();
            for tile in 0..columns {
                plain.push(128);
                for i in 0..4096 {
                    if i == 1 && tile == 0 {
                        continue;
                    }
                    plain.extend([tile + 1, 2, 3, u8::from(i == 0 && tile == 0)]);
                }
            }
            if columns == 4 {
                assert_eq!(plain.len(), WINDOW);
            }
            let mut wire = stored(&plain);
            wire.extend([23, 24, 25]);
            let mut input = wire.as_slice();
            let mut d = Desktop::default();
            let width = columns as usize * 64;
            d.init(width, 64).unwrap();
            let mut decoder = Decoder::default();
            decoder.rect(&mut input, &mut d, [0, 0, width, 64]).unwrap();
            assert_eq!(input, [23, 24, 25]);
            assert_eq!(decoder.input.len() + decoder.output.len(), WINDOW * 2);
            for (i, p) in d.pixels.chunks_exact(4).enumerate() {
                assert_eq!(p, [(i % width / 64) as u8 + 1, 2, 3, 255]);
            }
        }
    }

    #[test]
    fn a_bad_tile_never_becomes_a_committed_frame() {
        for data in [
            &[0, 1, 2][..],
            &[1, 1, 2, 3, 4],
            &[17],
            &[129],
            &[128, 1, 2, 3, 1],
            &[128, 1, 2, 3, 255],
            &[130, 0, 0, 0, 1, 1, 1, 2],
            &[3, 0, 0, 0, 1, 1, 1, 2, 2, 2, 0xc0],
        ] {
            assert!(tile(data, 1, 1).is_err(), "{data:?}");
        }
        let mut desktop = Desktop::default();
        desktop.init(1, 1).unwrap();
        for wire in [
            &[255u8; 4][..],
            &[0; 4],
            &[0, 0, 0, 4, 0, 0, 0, 0],
            &[0, 0, 0, 1, 1],
        ] {
            let mut msg = vec![0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 16];
            msg.extend(wire);
            assert!(super::super::update(
                &mut msg.as_slice(),
                &mut desktop,
                &mut Default::default()
            )
            .is_err());
            assert!(!desktop.committed);
        }
    }
}
