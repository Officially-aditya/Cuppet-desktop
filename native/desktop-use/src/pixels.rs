use super::{Bounds, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::png::PngEncoder, ImageEncoder, RgbImage};

// The provider sees the thumbnail. Use this same calculation when encoding
// the PNG, advertising its dimensions and mapping input back to the window.
pub fn size(b: Bounds) -> (u32, u32) {
    let longest = b.w.max(b.h);
    if longest <= 1280 {
        return (b.w, b.h);
    }
    let scale = |n: u32| (u64::from(n) * 1280 / u64::from(longest)).max(1) as u32;
    (scale(b.w), scale(b.h))
}

pub fn window_point(b: Bounds, x: u32, y: u32) -> Result<(u32, u32)> {
    let (width, height) = size(b);
    if x >= width || y >= height {
        return Err(super::DENIED);
    }
    // Map the centre of each pixel to the corresponding window point.
    let map = |pos: u32, from: u32, to: u32| {
        ((2 * u64::from(pos) + 1) * u64::from(to) / (2 * u64::from(from))) as u32
    };
    Ok((map(x, width, b.w), map(y, height, b.h)))
}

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
    let (width, height) = size(b);
    let frame = if (width, height) != (w, h) {
        image::imageops::thumbnail(&rgb, width, height)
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
