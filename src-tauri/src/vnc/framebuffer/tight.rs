//! Tight's four persistent zlib streams are local to the decoder thread.
//! System zlib and ImageIO keep this path free of additional packages.
use super::zlib::Stream;
use super::*;
extern "C" {
    fn ac_jpeg(src: *const u8, n: usize, w: u32, h: u32, rgba: *mut u8) -> bool;
}

// Reuse initialized scratch for ordinary damage tiles. Trim large temporary
// images at rectangle boundaries so an idle session won't retain a full frame.
fn scratch(storage: &mut Vec<u8>, n: usize) -> &mut [u8] {
    if storage.len() < n {
        storage.resize(n, 0);
    }
    &mut storage[..n]
}

fn block<'a>(r: &mut impl Read, storage: &'a mut Vec<u8>) -> Result<&'a [u8]> {
    let a = byte(r)?;
    let mut n = a & 127;
    if a & 128 != 0 {
        let b = byte(r)?;
        n |= (b & 127) << 7;
        if b & 128 != 0 {
            n |= byte(r)? << 14;
        }
    }
    if n == 0 {
        return invalid();
    }
    let data = scratch(storage, n);
    r.read_exact(data)?;
    Ok(data)
}
fn color(r: &mut impl Read) -> Result<[u8; 4]> {
    let [red, green, blue] = bytes(r)?;
    Ok([red, green, blue, 255])
}

#[derive(Default)]
pub(super) struct Streams {
    zlib: [Stream; 4],
    input: Vec<u8>,
    output: Vec<u8>,
    palette: Vec<[u8; 4]>,
}
impl Streams {
    pub(super) fn rect(&mut self, r: &mut impl Read, d: &mut Desktop, area: Area) -> Result<()> {
        let result = self.decode(r, d, area);
        for storage in [&mut self.input, &mut self.output] {
            if storage.capacity() > 512 * 1024 {
                *storage = Vec::new();
            }
        }
        result
    }
    fn decode(&mut self, r: &mut impl Read, d: &mut Desktop, area: Area) -> Result<()> {
        let [x, y, w, h] = area;
        let control = byte(r)?;
        for (i, s) in self.zlib.iter_mut().enumerate() {
            if control & (1 << i) != 0 {
                *s = Stream::default();
            }
        }
        let mode = control >> 4;
        if mode == 8 {
            d.fill(area, color(r)?);
            return Ok(());
        }
        if w * h > 4_194_304 {
            return invalid();
        }
        if mode == 9 {
            let data = block(r, &mut self.input)?;
            let out = scratch(&mut self.output, w * h * 4);
            // ImageIO verifies both dimensions before writing these RGBA rows.
            if !unsafe {
                ac_jpeg(
                    data.as_ptr(),
                    data.len(),
                    w as u32,
                    h as u32,
                    out.as_mut_ptr(),
                )
            } {
                return invalid();
            }
            return d.write(&mut &out[..], area);
        }
        if mode > 7 {
            return invalid();
        }
        let filter = if mode & 4 != 0 { byte(r)? } else { 0 };
        let palette = &mut self.palette;
        palette.clear();
        let stride = match filter {
            0 => w * 3,
            1 => {
                for _ in 0..=byte(r)? {
                    palette.push(color(r)?);
                }
                if palette.len() == 2 {
                    w.div_ceil(8)
                } else {
                    w
                }
            }
            _ => return invalid(),
        };
        let len = stride * h;
        let out = scratch(&mut self.output, len + 1);
        if len < 12 {
            r.read_exact(&mut out[..len])?;
        } else {
            let data = block(r, &mut self.input)?;
            // One spare output byte lets zlib consume the sync marker and
            // distinguishes an overlong payload from an exact fit.
            if self.zlib[mode & 3].inflate(data, out)? != (data.len(), len) {
                return invalid();
            }
        }
        for (row, line) in out[..len].chunks_exact(stride).enumerate() {
            let start = ((row + y) * d.w + x) * 4;
            let pixels = d.pixels[start..start + w * 4].as_chunks_mut::<4>().0;
            match palette.as_slice() {
                [] => {
                    // This stream is RGBX. Write the padding byte too so
                    // RGB expansion needs no read from the destination.
                    for (dst, src) in pixels.iter_mut().zip(line.as_chunks::<3>().0) {
                        *dst = [src[0], src[1], src[2], 0];
                    }
                }
                [a, b] => {
                    let colors = [*a, *b];
                    for (group, &bits) in pixels.chunks_mut(8).zip(line) {
                        for (bit, dst) in group.iter_mut().enumerate() {
                            *dst = colors[((bits >> (7 - bit)) & 1) as usize];
                        }
                    }
                }
                colors => {
                    for (dst, &index) in pixels.iter_mut().zip(line) {
                        *dst = *colors.get(index as usize).ok_or(ErrorKind::InvalidData)?;
                    }
                }
            }
        }
        Ok(())
    }
}
