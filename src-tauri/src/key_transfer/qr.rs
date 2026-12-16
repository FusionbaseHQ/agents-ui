//! QR codes rendered by macOS itself (CoreImage's `CIQRCodeGenerator`).
//!
//! The generator's output is read back as a module grid and turned into a
//! small black-on-white SVG, so the code is crisp at any size. Nothing is
//! written to disk.

use objc2::rc::{autoreleasepool, Allocated, Retained};
use objc2::runtime::{AnyObject, Bool};
use objc2::{class, msg_send};
use std::ffi::{c_char, c_void, CString};

#[link(name = "CoreImage", kind = "framework")]
extern "C" {}
#[link(name = "AppKit", kind = "framework")]
extern "C" {}

/// Quiet zone around the symbol, in modules (the QR specification's minimum).
const QUIET_ZONE: usize = 4;
/// `NSBitmapFormatAlphaFirst` from AppKit's `NSBitmapImageRep.h`.
const BITMAP_FORMAT_ALPHA_FIRST: usize = 1 << 0;

pub struct QrMatrix {
    size: usize,
    modules: Vec<bool>,
}

impl QrMatrix {
    pub fn size(&self) -> usize {
        self.size
    }
    pub fn is_dark(&self, row: usize, column: usize) -> bool {
        self.modules[row * self.size + column]
    }
    fn flipped_vertically(&self) -> Self {
        let mut modules = Vec::with_capacity(self.modules.len());
        for row in (0..self.size).rev() {
            modules.extend_from_slice(&self.modules[row * self.size..(row + 1) * self.size]);
        }
        Self {
            size: self.size,
            modules,
        }
    }
    /// Checks for the 7×7 finder pattern whose top-left module is at (row, column).
    fn has_finder_at(&self, row: usize, column: usize) -> bool {
        (0..7).all(|r| {
            (0..7).all(|c| {
                let ring = r.min(c).min(6 - r).min(6 - c);
                let expected_dark = ring != 1;
                self.is_dark(row + r, column + c) == expected_dark
            })
        })
    }
}

pub fn svg(text: &str) -> Result<String, String> {
    Ok(render_svg(&encode(text)?))
}

pub fn render_svg(matrix: &QrMatrix) -> String {
    let size = matrix.size();
    let side = size + 2 * QUIET_ZONE;
    let mut path = String::new();
    for row in 0..size {
        let mut column = 0;
        while column < size {
            if !matrix.is_dark(row, column) {
                column += 1;
                continue;
            }
            let start = column;
            while column < size && matrix.is_dark(row, column) {
                column += 1;
            }
            let run = column - start;
            path.push_str(&format!(
                "M{} {}h{}v1h-{}z",
                start + QUIET_ZONE,
                row + QUIET_ZONE,
                run,
                run
            ));
        }
    }
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {side} {side}\" shape-rendering=\"crispEdges\"><rect width=\"{side}\" height=\"{side}\" fill=\"#fff\"/><path fill=\"#000\" d=\"{path}\"/></svg>"
    )
}

/// Encodes `text` (byte mode, error correction level M) into a module grid.
pub fn encode(text: &str) -> Result<QrMatrix, String> {
    // SAFETY: every message below targets a documented CoreImage/AppKit API
    // with matching argument and return types (checked by objc2 in debug).
    let raw = autoreleasepool(|_| unsafe { generate(text) })?;
    normalize(raw)
}

unsafe fn ns_string(value: &str) -> Result<Retained<AnyObject>, String> {
    let c_value = CString::new(value).map_err(|_| "Invalid text for a QR code.".to_string())?;
    let string: Option<Retained<AnyObject>> =
        msg_send![class!(NSString), stringWithUTF8String: c_value.as_ptr()];
    string.ok_or_else(|| "Could not prepare the QR code.".to_string())
}

/// Returns the generator output as a dark/light pixel grid (one pixel per module).
unsafe fn generate(text: &str) -> Result<(usize, usize, Vec<bool>), String> {
    let data: Option<Retained<AnyObject>> = msg_send![
        class!(NSData),
        dataWithBytes: text.as_ptr().cast::<c_void>(),
        length: text.len()
    ];
    let data = data.ok_or("Could not prepare the QR code.")?;
    let name = ns_string("CIQRCodeGenerator")?;
    let filter: Option<Retained<AnyObject>> = msg_send![class!(CIFilter), filterWithName: &*name];
    let filter = filter.ok_or("The QR code generator is unavailable on this Mac.")?;
    let message_key = ns_string("inputMessage")?;
    let _: () = msg_send![&*filter, setValue: &*data, forKey: &*message_key];
    let level = ns_string("M")?;
    let level_key = ns_string("inputCorrectionLevel")?;
    let _: () = msg_send![&*filter, setValue: &*level, forKey: &*level_key];
    let image: Option<Retained<AnyObject>> = msg_send![&*filter, outputImage];
    let image = image.ok_or("This data is too large for a QR code.")?;

    let rep: Allocated<AnyObject> = msg_send![class!(NSBitmapImageRep), alloc];
    let rep: Option<Retained<AnyObject>> = msg_send![rep, initWithCIImage: &*image];
    let rep = rep.ok_or("Could not render the QR code.")?;
    let width: isize = msg_send![&*rep, pixelsWide];
    let height: isize = msg_send![&*rep, pixelsHigh];
    let bytes_per_row: isize = msg_send![&*rep, bytesPerRow];
    let samples: isize = msg_send![&*rep, samplesPerPixel];
    let bits: isize = msg_send![&*rep, bitsPerSample];
    let planar: Bool = msg_send![&*rep, isPlanar];
    let has_alpha: Bool = msg_send![&*rep, hasAlpha];
    let format: usize = msg_send![&*rep, bitmapFormat];
    let pixels: *mut c_char = msg_send![&*rep, bitmapData];
    if width < 21
        || height < 21
        || bits != 8
        || planar.as_bool()
        || samples < 1
        || pixels.is_null()
        || bytes_per_row < width * samples
    {
        return Err("Could not read the rendered QR code.".to_string());
    }
    let (width, height, samples, bytes_per_row) = (
        width as usize,
        height as usize,
        samples as usize,
        bytes_per_row as usize,
    );
    let pixels = std::slice::from_raw_parts(pixels as *const u8, bytes_per_row * height);

    // The alpha sample may come first (NSBitmapFormatAlphaFirst) or last; a
    // module is dark when every color sample is dark.
    let alpha_index = has_alpha.as_bool().then(|| {
        if format & BITMAP_FORMAT_ALPHA_FIRST != 0 {
            0
        } else {
            samples - 1
        }
    });
    let mut dark = Vec::with_capacity(width * height);
    for row in 0..height {
        for column in 0..width {
            let pixel = &pixels[row * bytes_per_row + column * samples..][..samples];
            let brightest = (0..samples)
                .filter(|index| Some(*index) != alpha_index)
                .map(|index| pixel[index])
                .max()
                .unwrap_or(255);
            dark.push(brightest < 128);
        }
    }
    Ok((width, height, dark))
}

/// Crops the generator's margin and fixes row order so finder patterns sit at
/// the top-left, top-right and bottom-left corners (never a mirrored symbol).
fn normalize((width, height, dark): (usize, usize, Vec<bool>)) -> Result<QrMatrix, String> {
    let invalid = || "Could not read the rendered QR code.".to_string();
    let rows: Vec<usize> = (0..height)
        .filter(|r| (0..width).any(|c| dark[r * width + c]))
        .collect();
    let columns: Vec<usize> = (0..width)
        .filter(|c| (0..height).any(|r| dark[r * width + c]))
        .collect();
    let (top, bottom) = (
        *rows.first().ok_or_else(invalid)?,
        *rows.last().ok_or_else(invalid)?,
    );
    let (left, right) = (
        *columns.first().ok_or_else(invalid)?,
        *columns.last().ok_or_else(invalid)?,
    );
    let size = bottom - top + 1;
    if size != right - left + 1 || size < 21 || (size - 21) % 4 != 0 {
        return Err(invalid());
    }
    let mut modules = Vec::with_capacity(size * size);
    for row in top..=bottom {
        for column in left..=right {
            modules.push(dark[row * width + column]);
        }
    }
    let mut matrix = QrMatrix { size, modules };
    let far = size - 7;
    if !matrix.has_finder_at(0, far) && matrix.has_finder_at(far, far) {
        matrix = matrix.flipped_vertically();
    }
    if matrix.has_finder_at(0, 0)
        && matrix.has_finder_at(0, far)
        && matrix.has_finder_at(far, 0)
        && !matrix.has_finder_at(far, far)
    {
        Ok(matrix)
    } else {
        Err(invalid())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CStr;

    #[link(name = "CoreImage", kind = "framework")]
    extern "C" {
        static CIDetectorTypeQRCode: *const AnyObject;
        static CIDetectorAccuracy: *const AnyObject;
        static CIDetectorAccuracyHigh: *const AnyObject;
    }

    /// Minimal uncompressed 24-bit BMP of the matrix (8 px per module, 4-module margin).
    fn bmp(matrix: &QrMatrix) -> Vec<u8> {
        let scale = 8;
        let side = (matrix.size() + 2 * QUIET_ZONE) * scale;
        let row_bytes = (side * 3 + 3) & !3;
        let pixel_bytes = row_bytes * side;
        let mut out = Vec::with_capacity(54 + pixel_bytes);
        out.extend_from_slice(b"BM");
        out.extend_from_slice(&((54 + pixel_bytes) as u32).to_le_bytes());
        out.extend_from_slice(&[0, 0, 0, 0]);
        out.extend_from_slice(&54u32.to_le_bytes());
        out.extend_from_slice(&40u32.to_le_bytes());
        out.extend_from_slice(&(side as i32).to_le_bytes());
        out.extend_from_slice(&(side as i32).to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&24u16.to_le_bytes());
        out.extend_from_slice(&[0; 24]);
        // BMP rows are stored bottom-up.
        for y in (0..side).rev() {
            let mut written = 0;
            for x in 0..side {
                let (mr, mc) = (y / scale, x / scale);
                let dark = mr >= QUIET_ZONE
                    && mc >= QUIET_ZONE
                    && mr < QUIET_ZONE + matrix.size()
                    && mc < QUIET_ZONE + matrix.size()
                    && matrix.is_dark(mr - QUIET_ZONE, mc - QUIET_ZONE);
                let value = if dark { 0 } else { 255 };
                out.extend_from_slice(&[value, value, value]);
                written += 3;
            }
            out.extend(std::iter::repeat(0).take(row_bytes - written));
        }
        out
    }

    /// Decodes with Apple's CIDetector, independent of our generator code path.
    fn decode(matrix: &QrMatrix) -> Option<String> {
        let bytes = bmp(matrix);
        autoreleasepool(|_| unsafe {
            let data: Retained<AnyObject> = msg_send![class!(NSData), dataWithBytes: bytes.as_ptr().cast::<c_void>(), length: bytes.len()];
            let image: Option<Retained<AnyObject>> =
                msg_send![class!(CIImage), imageWithData: &*data];
            let image = image?;
            let options: Retained<AnyObject> = msg_send![
                class!(NSDictionary),
                dictionaryWithObject: &*CIDetectorAccuracyHigh,
                forKey: &*CIDetectorAccuracy
            ];
            let detector: Option<Retained<AnyObject>> = msg_send![
                class!(CIDetector),
                detectorOfType: &*CIDetectorTypeQRCode,
                context: std::ptr::null::<AnyObject>(),
                options: &*options
            ];
            let features: Retained<AnyObject> = msg_send![&*detector?, featuresInImage: &*image];
            let count: usize = msg_send![&*features, count];
            if count == 0 {
                return None;
            }
            let feature: Retained<AnyObject> = msg_send![&*features, objectAtIndex: 0usize];
            let message: Option<Retained<AnyObject>> = msg_send![&*feature, messageString];
            let utf8: *const c_char = msg_send![&*message?, UTF8String];
            Some(CStr::from_ptr(utf8).to_string_lossy().into_owned())
        })
    }

    #[test]
    fn generated_codes_decode_back_with_apples_detector() {
        let pairing = format!("AUIK1S:{}", "A".repeat(107));
        let frame = format!("AUIK1K:{}", "b-_9".repeat(130));
        for text in [pairing.as_str(), frame.as_str(), "hello"] {
            let matrix = encode(text).unwrap();
            assert_eq!(decode(&matrix).as_deref(), Some(text));
        }
    }

    #[test]
    fn output_is_never_mirrored() {
        let matrix = encode("orientation check").unwrap();
        let far = matrix.size() - 7;
        assert!(matrix.has_finder_at(0, 0));
        assert!(matrix.has_finder_at(0, far));
        assert!(matrix.has_finder_at(far, 0));
        assert!(!matrix.has_finder_at(far, far));
        // A vertically flipped copy is detected and corrected.
        let flipped = matrix.flipped_vertically();
        let size = flipped.size();
        let restored = normalize((size, size, flipped.modules.clone())).unwrap();
        assert_eq!(restored.modules, matrix.modules);
    }

    #[test]
    fn svg_contains_only_drawing_markup() {
        let svg = svg("svg check").unwrap();
        assert!(svg.starts_with("<svg xmlns=\"http://www.w3.org/2000/svg\""));
        assert!(!svg.contains("<script") && !svg.contains("svg check"));
    }
}
