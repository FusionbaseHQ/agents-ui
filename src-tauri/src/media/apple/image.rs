//! Native scrub stills and explicit PNG captures. No video data traverses
//! the webview on playback or scrubbing. CGImages stay on the GPU path.
use super::super::Result;
use super::platform::{guarded, Object, Time};
use block2::RcBlock;
use objc2::runtime::AnyObject;
use objc2::{class, msg_send};
use objc2_foundation::{NSData, NSSize, NSString};
use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::Mutex;
use tokio::sync::oneshot;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGImageRetain(image: *mut c_void) -> *mut c_void;
    fn CGImageRelease(image: *mut c_void);
    fn CGImageGetBytesPerRow(image: *mut c_void) -> usize;
    fn CGImageGetHeight(image: *mut c_void) -> usize;
    fn CFRelease(ptr: *const c_void);
}
#[link(name = "ImageIO", kind = "framework")]
extern "C" {
    fn CGImageDestinationCreateWithData(
        data: *mut AnyObject,
        uti: *const NSString,
        count: usize,
        options: *const c_void,
    ) -> *mut c_void;
    fn CGImageDestinationAddImage(
        destination: *mut c_void,
        image: *mut c_void,
        options: *const c_void,
    );
    fn CGImageDestinationFinalize(destination: *mut c_void) -> bool;
}

pub(super) struct Image(NonNull<c_void>);
// SAFETY: immutable CGImageRef with a +1 retain owned by this wrapper.
// Transferring one to the main queue or PNG encoder transfers ownership.
unsafe impl Send for Image {}
impl Drop for Image {
    fn drop(&mut self) {
        unsafe {
            CGImageRelease(self.0.as_ptr());
        }
    }
}

impl Image {
    pub fn ptr(&self) -> *mut AnyObject {
        self.0.as_ptr().cast()
    }

    pub fn bytes(&self) -> usize {
        unsafe {
            CGImageGetBytesPerRow(self.0.as_ptr()).saturating_mul(CGImageGetHeight(self.0.as_ptr()))
        }
    }

    pub fn png(&self) -> Result<Vec<u8>> {
        guarded(|| unsafe {
            let buffer: objc2::rc::Retained<NSData> = msg_send![class!(NSMutableData), data];
            let uti = NSString::from_str("public.png");
            let dst = CGImageDestinationCreateWithData(
                std::ptr::from_ref(&*buffer).cast_mut().cast(),
                &*uti,
                1,
                std::ptr::null(),
            );
            if dst.is_null() {
                return Err("Cannot create the PNG encoder.".into());
            }
            CGImageDestinationAddImage(dst, self.0.as_ptr(), std::ptr::null());
            let ok = CGImageDestinationFinalize(dst);
            CFRelease(dst);
            if !ok {
                return Err("Failed to encode the frame.".into());
            }
            Ok(buffer.to_vec())
        })?
    }
}

pub(super) struct Generator(Object);

pub(super) type Still = Result<(Image, f64)>;

impl Generator {
    pub fn new(asset: &AnyObject, width: u32, height: u32) -> Self {
        unsafe {
            let generator: Object =
                msg_send![class!(AVAssetImageGenerator), assetImageGeneratorWithAsset:asset];
            let _: () = msg_send![&*generator, setAppliesPreferredTrackTransform:true];
            let _: () =
                msg_send![&*generator, setMaximumSize:NSSize::new(width as f64,height as f64)];
            let _: () = msg_send![&*generator, setRequestedTimeToleranceBefore:Time::ZERO];
            let _: () = msg_send![&*generator, setRequestedTimeToleranceAfter:Time::ZERO];
            Self(generator)
        }
    }

    pub fn cancel(&self) {
        unsafe {
            let _: () = msg_send![&*self.0, cancelAllCGImageGeneration];
        }
    }

    pub fn generate(&self, seconds: f64) -> oneshot::Receiver<Still> {
        let (tx, rx) = oneshot::channel();
        let reply = Mutex::new(Some(tx));
        // AVFoundation lends the image only for this callback. Retain the
        // immutable result before handing it to the player or encoder.
        let done = RcBlock::new(
            move |_t: Time,
                  image: *mut c_void,
                  actual: Time,
                  result: isize,
                  _err: *mut AnyObject| {
                let _ = guarded(|| {
                    let Some(tx) = reply.lock().unwrap().take() else {
                        return;
                    };
                    let frame = NonNull::new(image)
                        .filter(|_| result == 0)
                        .map(|p| {
                            unsafe {
                                CGImageRetain(p.as_ptr());
                            }
                            (Image(p), actual.seconds().unwrap_or(seconds))
                        })
                        .ok_or_else(|| "This frame could not be decoded.".to_owned());
                    let _ = tx.send(frame);
                });
            },
        );
        unsafe {
            let time: Object =
                msg_send![class!(NSValue),valueWithCMTime:Time::from_seconds(seconds)];
            let times: Object = msg_send![class!(NSArray),arrayWithObject:&*time];
            let _: () = msg_send![&*self.0, generateCGImagesAsynchronouslyForTimes:&*times, completionHandler:&*done];
        }
        rx
    }
}
