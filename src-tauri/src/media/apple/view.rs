use super::super::{surface::Layout, Result};
use super::image::Image;
use super::platform::Object;
use objc2::encode::{Encoding, RefEncode};
use objc2::rc::{Retained, Weak};
use objc2::runtime::{AnyObject, Bool};
use objc2::{class, define_class, msg_send, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSAutoresizingMaskOptions, NSView};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
use std::ffi::c_void;

define_class!(
    // SAFETY: this layer-backed NSView has no ivars or custom initializer.
    // It displays native pixels only. All controls and hit testing belong
    // to the same window tree as the adjacent editor and Canvas panels.
    #[unsafe(super(NSView))]
    struct AgentsMediaSurface;

    impl AgentsMediaSurface {
        #[unsafe(method(hitTest:))]
        fn hit_test(&self,_point:NSPoint) -> *mut NSView {std::ptr::null_mut()}
        #[unsafe(method(acceptsFirstResponder))]
        fn accepts(&self) -> Bool {Bool::NO}
    }
);

enum Path {}
// SAFETY: the Objective-C representation of a CGPathRef is ^{CGPath=}.
unsafe impl RefEncode for Path {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("CGPath", &[]));
}
extern "C" {
    fn CGPathCreateMutable() -> *mut Path;
    fn CGPathAddRect(path: *mut Path, transform: *const c_void, rect: NSRect);
    fn CGPathRelease(path: *mut Path);
    #[cfg(debug_assertions)]
    fn CGPathContainsPoint(
        path: *const Path,
        transform: *const c_void,
        point: NSPoint,
        even_odd: bool,
    ) -> bool;
}

fn rect(x: f64, y: f64, w: f64, h: f64) -> NSRect {
    NSRect::new(NSPoint::new(x, y), NSSize::new(w, h))
}

pub(super) struct View {
    owner: Weak<NSView>,
    host: Retained<AgentsMediaSurface>,
    root: Object,
    player: Object,
    preview: Object,
    mask: Object,
    revision: u64,
}

struct Transaction;
impl Transaction {
    fn new() -> Self {
        unsafe {
            let _: () = msg_send![class!(CATransaction), begin];
            let _: () = msg_send![class!(CATransaction), setDisableActions:Bool::YES];
        }
        Self
    }
}
impl Drop for Transaction {
    fn drop(&mut self) {
        unsafe {
            let _: () = msg_send![class!(CATransaction), commit];
        }
    }
}

impl View {
    // SAFETY: owner is borrowed only within with_webview_balanced. Hold
    // a zeroing weak reference, never a borrowed pointer, across callbacks.
    pub unsafe fn new(owner: *mut c_void, player: &AnyObject) -> Result<Self> {
        let mtm = MainThreadMarker::new().ok_or("Media view is off the main queue.")?;
        let owner = owner
            .cast::<NSView>()
            .as_ref()
            .ok_or("Missing player owner.")?;
        let parent = owner.superview().ok_or("Media window is detached.")?;
        let host: Retained<AgentsMediaSurface> = msg_send![AgentsMediaSurface::alloc(mtm),
            initWithFrame:rect(0.,0.,1.,1.)];
        host.setHidden(true);
        host.setWantsLayer(true);
        // AppKit resizes the window before WebKit delivers new geometry.
        // Keep the layer anchored to the same top-left point in between.
        host.setAutoresizingMask(if parent.isFlipped() {
            NSAutoresizingMaskOptions::ViewMaxYMargin
        } else {
            NSAutoresizingMaskOptions::ViewMinYMargin
        });
        let root: Object = msg_send![&*host, layer];
        let _: () = msg_send![&*root, setMasksToBounds:Bool::YES];
        let layer: Object = msg_send![class!(AVPlayerLayer), playerLayerWithPlayer:player];
        let preview: Object = msg_send![class!(CALayer), layer];
        let mask: Object = msg_send![class!(CAShapeLayer), layer];
        let _: () = msg_send![&*preview, setContentsGravity:&*NSString::from_str("resizeAspect")];
        let _: () = msg_send![&*root, addSublayer:&*layer];
        let _: () = msg_send![&*root, addSublayer:&*preview];
        let _: () = msg_send![&*parent, addSubview:&*host, positioned:1isize, relativeTo:owner];
        Ok(Self {
            owner: Weak::new(owner),
            host,
            root,
            player: layer,
            preview,
            mask,
            revision: 0,
        })
    }

    pub fn display(&self, image: Option<&Image>) {
        let _transaction = Transaction::new();
        let pointer = image.map_or(std::ptr::null_mut(), Image::ptr);
        unsafe {
            let _: () = msg_send![&*self.preview,setContents:pointer];
        }
    }

    pub fn project(&mut self, layout: Option<Layout>, revision: u64) {
        if revision <= self.revision {
            return;
        }
        self.revision = revision;
        let _transaction = Transaction::new();
        // SAFETY: retained views on the main queue, alive throughout this transaction.
        let (Some(l), Some(owner), Some(parent)) =
            (layout, self.owner.load(), unsafe { self.host.superview() })
        else {
            return self.host.setHidden(true);
        };
        let visible = l.visible();
        if visible.is_empty() || unsafe { owner.superview() }.as_deref() != Some(&*parent) {
            return self.host.setHidden(true);
        }
        let b = owner.bounds();
        let sx = b.size.width / l.width;
        let sy = b.size.height / l.height;
        let f = l.frame;
        let y = if owner.isFlipped() {
            f.y
        } else {
            l.height - f.y - f.height
        };
        let local = rect(
            b.origin.x + sx * f.x,
            b.origin.y + sy * y,
            sx * f.width,
            sy * f.height,
        );
        let frame = owner.convertRect_toView(local, Some(&parent));
        self.host.setFrame(frame);
        let bounds = self.host.bounds();
        // Both picture layers receive one identical transform. Apply the
        // mask only to their parent to avoid scaling a partly hidden movie.
        unsafe {
            let _: () = msg_send![&*self.player,setFrame:bounds];
            let _: () = msg_send![&*self.preview,setFrame:bounds];
            if visible.as_slice() == [f] {
                let _: () = msg_send![&*self.root,setMask:std::ptr::null::<AnyObject>()];
            } else {
                let path = CGPathCreateMutable();
                if path.is_null() {
                    return self.host.setHidden(true);
                }
                for r in visible {
                    let piece = rect(
                        (r.x - f.x) * sx,
                        (f.y + f.height - r.y - r.height) * sy,
                        r.width * sx,
                        r.height * sy,
                    );
                    CGPathAddRect(path, std::ptr::null(), piece);
                }
                let _: () = msg_send![&*self.mask,setFrame:bounds];
                let _: () = msg_send![&*self.mask,setPath:path];
                CGPathRelease(path);
                let _: () = msg_send![&*self.root,setMask:&*self.mask];
            }
        }
        self.host.setHidden(false);
    }

    pub fn close(&self) {
        self.host.setHidden(true);
        self.host.removeFromSuperview();
        unsafe {
            let _: () = msg_send![&*self.player,setPlayer:std::ptr::null::<AnyObject>()];
        }
    }

    #[cfg(debug_assertions)]
    pub fn check_projection(&self, covered: bool) -> Result<()> {
        // Check the actual CALayer mask in AppKit's bottom-up coordinates.
        // The probe covers a rectangle in the top left of a 960 × 540 host.
        unsafe {
            if self.host.isHidden()
                || self.host.frame() != rect(0., 0., 960., 540.)
                || self.host.hitTest(NSPoint::new(100., 50.)).is_some()
            {
                return Err("Unexpected native video frame or hit testing.".into());
            }
            let mask: *mut AnyObject = msg_send![&*self.root, mask];
            if mask.is_null() == covered {
                return Err("Unexpected native clipping mask.".into());
            }
            if covered {
                let path: *const Path = msg_send![&*self.mask, path];
                if path.is_null()
                    || CGPathContainsPoint(path, std::ptr::null(), NSPoint::new(100., 460.), false)
                    || !CGPathContainsPoint(path, std::ptr::null(), NSPoint::new(100., 80.), false)
                {
                    return Err("The player occluded the wrong portion of the editor.".into());
                }
            }
        }
        Ok(())
    }
}

impl Drop for View {
    fn drop(&mut self) {
        let _ = super::platform::guarded(|| self.close());
    }
}
