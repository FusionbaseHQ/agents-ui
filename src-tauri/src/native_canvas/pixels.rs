use base64::{engine::general_purpose::STANDARD, Engine};
use std::borrow::Cow;
use std::ffi::c_void;
use std::ptr::NonNull;

extern "C" {
    fn ac_stage(bytes: *const u8, stride: usize, width: u32, height: u32) -> *mut c_void;
    fn ac_release_staging(buffer: *mut c_void);
    fn ac_submit(
        key: u64,
        width: u32,
        height: u32,
        patches: *const Upload,
        count: usize,
        complete: unsafe extern "C" fn(*mut c_void, bool),
        context: *mut c_void,
    ) -> bool;
    fn ac_jpeg(p: *const u8, n: usize, w: u32, h: u32, rgba: *mut u8) -> bool;
}

// Own one retained, immutable MTLBuffer. Only the worker reads the source
// desktop. The main thread receives a small descriptor for each dirty area.
#[repr(C)]
pub(crate) struct Upload {
    region: [u32; 4],
    buffer: NonNull<c_void>,
}

// SAFETY: Metal buffers can cross threads. Staging owns its memory outright
// and is never mutated after ac_stage returns. No AppKit object crosses over.
unsafe impl Send for Upload {}

impl Drop for Upload {
    fn drop(&mut self) {
        // SAFETY: ac_stage returns one retained reference. The command queue
        // retains submitted resources independently through GPU completion.
        unsafe {
            ac_release_staging(self.buffer.as_ptr());
        }
    }
}

impl Upload {
    pub(crate) fn stage(region: [u32; 4], bytes: &[u8], stride: usize) -> Option<Self> {
        let [_, _, w, h] = region;
        if w == 0 || h == 0 || w > 16384 || h > 16384 || stride < w as usize * 4 {
            return None;
        }
        let need = stride
            .checked_mul(h as usize - 1)?
            .checked_add(w as usize * 4)?;
        if need > bytes.len() {
            return None;
        }
        // SAFETY: all rows and their stride fit the borrowed slice. ac_stage
        // copies them before returning, without retaining its input pointer.
        let buffer = NonNull::new(unsafe { ac_stage(bytes.as_ptr(), stride, w, h) })?;
        Some(Self { region, buffer })
    }

    pub(super) fn submit<F: FnOnce(bool) + Send + 'static>(
        key: u64,
        width: u32,
        height: u32,
        patches: &[Self],
        done: F,
    ) -> bool {
        unsafe extern "C" fn complete<F: FnOnce(bool)>(context: *mut c_void, success: bool) {
            // SAFETY: the matching submission transfers a Box<F> exactly
            // once, either to the GPU completion handler or the failure branch.
            let done = unsafe { Box::from_raw(context.cast::<F>()) };
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| done(success)));
        }
        let context = Box::into_raw(Box::new(done)).cast();
        // SAFETY: called from the main-thread canvas only. Metal retains
        // resources and the callback, never the borrowed descriptor slice.
        let ok = unsafe {
            ac_submit(
                key,
                width,
                height,
                patches.as_ptr(),
                patches.len(),
                complete::<F>,
                context,
            )
        };
        if !ok {
            // SAFETY: ac_submit does not install a handler on rejection.
            unsafe { complete::<F>(context, false) };
        }
        if ok {
            let bytes = patches
                .iter()
                .map(|p| p.region[2] as u64 * p.region[3] as u64 * 4)
                .sum();
            crate::workspace::VNC_UPLOAD_BYTES
                .fetch_add(bytes, std::sync::atomic::Ordering::Relaxed);
        }
        ok
    }
}

pub struct Patch<'a> {
    id: String,
    pub bounds: [u32; 6],
    jpeg: bool,
    data: &'a [u8],
}
impl<'a> Patch<'a> {
    pub fn parse(bytes: &'a [u8]) -> Result<Self, &'static str> {
        if !(28..=4 * 1024 * 1024 + 1024).contains(&bytes.len()) {
            return Err("Invalid frame size");
        }
        let [tag, w, h, x, y, rw, rh] = std::array::from_fn(|i| {
            u32::from_le_bytes(bytes[i * 4..i * 4 + 4].try_into().unwrap())
        });
        let jpeg = tag & 0x80000000 != 0;
        let len = (tag & 0x7fffffff) as usize;
        let start = 28 + len;
        if !(1..=512).contains(&len)
            || bytes.len() <= start
            || w > 16384
            || h > 16384
            || w as u64 * h as u64 > 34_000_000
            || rw == 0
            || rh == 0
            || x.saturating_add(rw) > w
            || y.saturating_add(rh) > h
            || rw * rh > 4_194_304
            || (!jpeg && bytes.len() != start + rw as usize * rh as usize * 4)
        {
            return Err("Invalid framebuffer region");
        }
        let id = std::str::from_utf8(&bytes[28..start]).map_err(|_| "Invalid session")?;
        Ok(Self {
            id: id.to_string(),
            bounds: [w, h, x, y, rw, rh],
            jpeg,
            data: &bytes[start..],
        })
    }

    pub async fn decode(self) -> Result<(String, Cow<'a, [u8]>), &'static str> {
        if !self.jpeg {
            // Staging borrows the IPC request until its one copy into Metal.
            return Ok((self.id, Cow::Borrowed(self.data)));
        }
        let [_, _, _, _, w, h] = self.bounds;
        let encoded = self.data.to_vec();
        tauri::async_runtime::spawn_blocking(move || {
            let bytes = STANDARD.decode(encoded).map_err(|_| "Invalid JPEG data")?;
            if !bytes.starts_with(&[255, 216, 255]) {
                return Err("Invalid JPEG header");
            }
            let mut output = vec![0; w as usize * h as usize * 4];
            // SAFETY: size and bounds were checked by parse. ImageIO never
            // retains the compressed input or output storage beyond the call.
            if !unsafe { ac_jpeg(bytes.as_ptr(), bytes.len(), w, h, output.as_mut_ptr()) } {
                return Err("JPEG dimensions or decoding failed");
            }
            Ok((self.id, Cow::Owned(output)))
        })
        .await
        .map_err(|_| "Image decoder unavailable")?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn patch(header: [u32; 7], data: &[u8]) -> Vec<u8> {
        let mut bytes = header
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect::<Vec<_>>();
        bytes.extend_from_slice(data);
        bytes
    }
    #[test]
    fn rejects_invalid_strided_uploads_before_crossing_ffi() {
        assert!(Upload::stage([0, 0, 0, 1], &[0; 8], 4).is_none());
        assert!(Upload::stage([0, 0, 2, 1], &[0; 8], 7).is_none());
        assert!(Upload::stage([0, 0, 2, 2], &[0; 19], 12).is_none());
        assert!(Upload::stage([0, 0, 2, 4], &[0; 20], usize::MAX).is_none());
        assert!(Upload::stage([0, 0, u32::MAX, 1], &[0; 20], 4).is_none());
    }

    #[test]
    fn rejects_truncation_overflow_and_oversized_images() {
        let valid = [1, 7680, 2160, 7679, 2159, 1, 1];
        let bytes = patch(valid, b"sRGBA");
        for end in 0..bytes.len() {
            assert!(Patch::parse(&bytes[..end]).is_err());
        }
        assert_eq!(Patch::parse(&bytes).unwrap().data, b"RGBA");
        for (i, bad) in [513, 16385, 16385, u32::MAX, u32::MAX, u32::MAX, 0]
            .into_iter()
            .enumerate()
        {
            let mut header = valid;
            header[i] = bad;
            assert!(Patch::parse(&patch(header, b"sRGBA")).is_err());
        }
        assert!(Patch::parse(&patch([0x80000001, 7680, 2160, 0, 0, 7680, 2160], b"sbad")).is_err());
    }

    #[tokio::test]
    async fn raw_damage_borrows_the_request_while_staging() {
        let bytes = patch([1, 7680, 2160, 3840, 0, 1, 1], b"sRGBA");
        let (id, rgba) = Patch::parse(&bytes).unwrap().decode().await.unwrap();
        assert_eq!(id, "s");
        assert!(matches!(rgba, Cow::Borrowed(_)));
        assert_eq!(rgba.as_ptr(), bytes[29..].as_ptr());
    }

    #[tokio::test]
    async fn jpeg_decodes_in_framebuffer_order_and_checks_dimensions() {
        // 8 x 16 test vector consisting of one red block over one blue block.
        let payload = b"s/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAQAAgDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAWAQEBAQAAAAAAAAAAAAAAAAAKCAn/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwAdpfbmDeTQOu//2Q==";
        let bytes = patch([0x80000001, 7680, 2160, 3840, 0, 8, 16], payload);
        let (id, rgba) = Patch::parse(&bytes).unwrap().decode().await.unwrap();
        assert_eq!(id, "s");
        assert!(rgba[0] > 220 && rgba[2] < 30 && rgba[8 * 8 * 4 + 2] > 220);
        let wrong = patch([0x80000001, 7680, 2160, 3840, 0, 16, 8], payload);
        assert!(Patch::parse(&wrong).unwrap().decode().await.is_err());
    }
}
