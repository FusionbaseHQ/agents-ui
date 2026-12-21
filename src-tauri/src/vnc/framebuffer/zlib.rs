//! One system zlib stream, owned by a single RFB decoder thread.
use super::{invalid, ErrorKind, Result};
use std::ffi::c_void;

#[link(name = "z")]
extern "C" {
    fn ac_inflate_chunk(
        stream: *mut *mut c_void,
        src: *const u8,
        n: *mut u32,
        dst: *mut u8,
        len: *mut u32,
    ) -> bool;
    fn ac_inflate_close(stream: *mut c_void);
}

#[derive(Default)]
pub(super) struct Stream(*mut c_void);

impl Stream {
    pub(super) fn inflate(&mut self, src: &[u8], dst: &mut [u8]) -> Result<(usize, usize)> {
        let mut read = u32::try_from(src.len()).map_err(|_| ErrorKind::InvalidData)?;
        let mut written = u32::try_from(dst.len()).map_err(|_| ErrorKind::InvalidData)?;
        // SAFETY: the two disjoint slices span their supplied sizes and
        // the C shim releases both pointers before returning. An empty
        // input asks zlib for pending output after a full destination.
        let ok = unsafe {
            ac_inflate_chunk(
                &mut self.0,
                src.as_ptr(),
                &mut read,
                dst.as_mut_ptr(),
                &mut written,
            )
        };
        if !ok || (read == 0 && written == 0 && !src.is_empty()) {
            return invalid();
        }
        Ok((read as usize, written as usize))
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        // SAFETY: ac_inflate_chunk creates this handle on first use.
        // We are its sole owner and ac_inflate_close accepts NULL.
        unsafe { ac_inflate_close(self.0) }
    }
}
