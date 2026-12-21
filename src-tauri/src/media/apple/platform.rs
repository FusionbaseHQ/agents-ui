//! Small, call-scoped bindings to frameworks shipped with macOS. No media
//! views cross threads. AVFoundation callbacks enqueue plain Rust messages
//! back to the main queue before mutating the player.
use super::super::Result;
use objc2::encode::{Encode, Encoding};
use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::AnyObject;
use objc2::{class, msg_send};
use objc2_foundation::{NSError, NSString};
use std::ffi::c_void;
use std::panic::{catch_unwind, AssertUnwindSafe};

pub(super) type Object = Retained<AnyObject>;

#[link(name = "AVFoundation", kind = "framework")]
extern "C" {
    static AVURLAssetReferenceRestrictionsKey: &'static NSString;
}
#[link(name = "UniformTypeIdentifiers", kind = "framework")]
extern "C" {}
extern "C" {
    static _dispatch_main_q: u8;
    fn dispatch_queue_create(label: *const std::ffi::c_char, attr: *const c_void)
        -> *mut AnyObject;
    fn dispatch_async_f(
        queue: *mut AnyObject,
        context: *mut c_void,
        work: extern "C" fn(*mut c_void),
    );
}

fn main_queue() -> *mut AnyObject {
    std::ptr::addr_of!(_dispatch_main_q).cast_mut().cast()
}

pub(super) fn guarded<T>(f: impl FnOnce() -> T) -> Result<T> {
    catch_unwind(AssertUnwindSafe(|| {
        autoreleasepool(|_| objc2::exception::catch(AssertUnwindSafe(f)))
    }))
    .map_err(|_| "The native media callback failed.".to_owned())?
    .map_err(|_| "macOS could not complete the media operation.".to_owned())
}

// A clock query on the main queue can synchronously wait for a decoder
// lock held by a pending media read. The loader must always be able to
// finish that request independently, even during a blocking AppKit call.
pub(super) fn loader_queue() -> *mut AnyObject {
    use std::sync::{
        atomic::{AtomicPtr, Ordering},
        LazyLock,
    };
    // SAFETY: null attributes create a serial queue. The process owns the
    // initial +1 for its lifetime, just like the main queue.
    static QUEUE: LazyLock<AtomicPtr<AnyObject>> = LazyLock::new(|| unsafe {
        AtomicPtr::new(dispatch_queue_create(
            c"agents-ui.media.io".as_ptr(),
            std::ptr::null(),
        ))
    });
    QUEUE.load(Ordering::Relaxed)
}

pub(super) fn on_loader<F: FnOnce() + Send + 'static>(f: F) {
    dispatch(loader_queue(), f);
}

pub(super) fn on_main<F: FnOnce() + Send + 'static>(f: F) {
    dispatch(main_queue(), f);
}

fn dispatch<F: FnOnce() + Send + 'static>(queue: *mut AnyObject, f: F) {
    extern "C" fn run<F: FnOnce()>(p: *mut c_void) {
        // SAFETY: the corresponding dispatch_async_f transfers exactly one
        // Box<F> to this one-shot callback. Trap unwinds at the ABI boundary.
        let _ = guarded(|| unsafe { Box::from_raw(p.cast::<F>())() });
    }
    unsafe { dispatch_async_f(queue, Box::into_raw(Box::new(f)).cast(), run::<F>) };
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub(super) struct Time {
    value: i64,
    scale: i32,
    flags: u32,
    epoch: i64,
}

// SAFETY: CoreMedia CMTime uses two 64-bit counters and two 32-bit fields.
unsafe impl Encode for Time {
    const ENCODING: Encoding = Encoding::Struct(
        "CMTime",
        &[i64::ENCODING, i32::ENCODING, u32::ENCODING, i64::ENCODING],
    );
}
#[cfg(debug_assertions)]
unsafe impl objc2::encode::RefEncode for Time {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
}

impl Time {
    pub const ZERO: Self = Self {
        value: 0,
        scale: 1,
        flags: 1,
        epoch: 0,
    };

    pub fn from_seconds(seconds: f64) -> Self {
        Self {
            value: (seconds * 1_000_000.).round() as i64,
            scale: 1_000_000,
            ..Self::ZERO
        }
    }

    pub fn seconds(self) -> Option<f64> {
        (self.flags & 0x1d == 1 && self.scale > 0).then(|| self.value as f64 / self.scale as f64)
    }
}

pub(super) fn failure(object: &AnyObject) -> String {
    let error: Option<Retained<NSError>> = unsafe { msg_send![object, error] };
    error
        .map(|e| e.localizedDescription().to_string())
        .unwrap_or_else(|| "This file or codec cannot be played by macOS.".into())
}

pub(super) fn url_asset(url: &AnyObject) -> Result<Object> {
    // Refuse external media references (including QuickTime reference movies).
    // Only the opened, scoped asset may issue resource-loader requests.
    unsafe {
        let deny: Object = msg_send![class!(NSNumber), numberWithUnsignedInteger: 0xffffusize];
        let options: Object = msg_send![class!(NSDictionary),
            dictionaryWithObject:&*deny, forKey:AVURLAssetReferenceRestrictionsKey];
        let asset: Option<Object> =
            msg_send![class!(AVURLAsset), URLAssetWithURL:url, options:&*options];
        asset.ok_or_else(|| "Cannot open the native media source.".into())
    }
}
