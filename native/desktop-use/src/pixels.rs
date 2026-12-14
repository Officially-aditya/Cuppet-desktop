use super::{Bounds, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::png::PngEncoder, ImageEncoder, RgbImage};

// Keep the coordinate system in window points, independent of display scaling.
pub fn encode(b: Bounds, data: &[u8], stride: usize) -> Result<String> {
    let (w, h) = (b.w, b.h);
    if w == 0
        || h == 0
        || w > 8192
        || h > 8192
        || w * h > 16_777_216
        || stride < w as usize * 4
        || stride
            .checked_mul(h as usize)
            .is_none_or(|size| size > data.len())
    {
        return Err("Invalid window frame");
    }
    let rgb = RgbImage::from_fn(w, h, |x, y| {
        let i = y as usize * stride + x as usize * 4;
        image::Rgb([data[i + 2], data[i + 1], data[i]])
    });
    let frame = if w.max(h) > 1280 {
        image::imageops::thumbnail(
            &rgb,
            (w * 1280 / w.max(h)).max(1),
            (h * 1280 / w.max(h)).max(1),
        )
    } else {
        rgb
    };
    let mut out = vec![];
    PngEncoder::new(&mut out)
        .write_image(
            &frame,
            frame.width(),
            frame.height(),
            image::ExtendedColorType::Rgb8,
        )
        .map_err(|_| "Cannot encode frame")?;
    if out.len() > 3 * 1024 * 1024 {
        return Err("Window image too large");
    }
    Ok(STANDARD.encode(out))
}
