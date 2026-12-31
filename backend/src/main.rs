use std::{env, fs};
mod demux;
use std::io::Read;
type Picture = (usize, usize, Vec<u8>, Vec<u8>, Vec<u8>);
fn decode(codec: &str, data: &[u8]) -> Picture {
    match codec {
        "h264" => {
            // Keep only the first display frame while draining later GOPs.
            let mut frames = Vec::new();
            let mut decoder = rust_h264::decoder::OrderedDecoder::new();
            for nal in rust_h264::nal::parse_annex_b(data) {
                let output = decoder.decode_nal(&nal).unwrap();
                if frames.is_empty() {
                    frames.extend(output.into_iter().take(1));
                }
            }
            let tail = decoder.flush();
            if frames.is_empty() {
                frames.extend(tail.into_iter().take(1));
            }
            let f = frames.remove(0);
            assert_eq!(f.bit_depth, 8);
            (f.width as usize, f.height as usize, f.y, f.u, f.v)
        }
        "hevc" => {
            // Keep only the first display frame while draining later GOPs.
            let mut frames = Vec::new();
            let mut decoder = rust_h265::Decoder::new().with_display_order();
            for nal in rust_h265::parse_annex_b(data) {
                decoder.decode_nal(&nal).unwrap();
                while let Some(frame) = decoder.next_output() {
                    if frames.is_empty() {
                        frames.push(frame)
                    }
                }
            }
            while let Some(frame) = decoder.flush() {
                if frames.is_empty() {
                    frames.push(frame)
                }
            }
            let f = frames.remove(0);
            let (rust_h265::PixelData::U8(u), rust_h265::PixelData::U8(v)) = (f.u, f.v) else {
                panic!("8 bit only")
            };
            let rust_h265::PixelData::U8(y) = f.y else {
                panic!("8 bit only")
            };
            (f.width as usize, f.height as usize, y, u, v)
        }
        _ => panic!("unknown codec"),
    }
}
// A downsampled bilinear kernel is wider than a single source pixel.
// Fold its out-of-image taps onto the nearest edge, then normalize.
fn taps(src: usize, dst: usize, index: usize) -> Vec<(usize, f64)> {
    let scale = src as f64 / dst as f64;
    let step = (scale * 65536.).round() / 65536.;
    let center = (index as f64 + 0.5) * step - 0.5;
    let radius = scale.max(1.);
    let mut weights = Vec::new();
    let mut sum = 0.;
    for x in (center - radius).ceil() as isize..=(center + radius).floor() as isize {
        let weight = (1. - (x as f64 - center).abs() / radius).max(0.);
        weights.push((x.clamp(0, src as isize - 1) as usize, weight));
        sum += weight;
    }
    for (_, weight) in &mut weights {
        *weight /= sum;
    }
    weights
}
fn thumbnail(w: usize, h: usize, y: &[u8]) -> [[u8; 17]; 16] {
    let xs: Vec<_> = (0..17).map(|i| taps(w, 17, i)).collect();
    let horizontal: Vec<[f64; 17]> = y
        .chunks_exact(w)
        .take(h)
        .map(|line| {
            std::array::from_fn(|col| xs[col].iter().map(|&(i, k)| f64::from(line[i]) * k).sum())
        })
        .collect();
    std::array::from_fn(|row| {
        let ys = taps(h, 16, row);
        std::array::from_fn(|col| {
            let v: f64 = ys.iter().map(|&(j, k)| horizontal[j][col] * k).sum();
            ((v - 16.) * 255. / 219.).round().clamp(0., 255.) as u8
        })
    })
}
fn resize_plane(input: &[u8], width: usize, height: usize, tw: usize, th: usize) -> Vec<f32> {
    let xs: Vec<_> = (0..tw).map(|i| taps(width, tw, i)).collect();
    let mut out = vec![0.; tw * th];
    for (row, line) in out.chunks_mut(tw).enumerate() {
        for (y, wy) in taps(height, th, row) {
            for (x, value) in line.iter_mut().enumerate() {
                for &(col, wx) in &xs[x] {
                    *value += (input[y * width + col] as f64 * wy * wx) as f32;
                }
            }
        }
    }
    out
}

fn fingerprint(gray: &[[u8; 17]; 16]) -> [u8; 32] {
    let mut bytes = [0; 32];
    for (row, line) in gray.iter().enumerate() {
        for (i, pair) in line.windows(2).enumerate() {
            if pair[0] > pair[1] {
                bytes[row * 2 + i / 8] |= 128 >> (i % 8);
            }
        }
    }
    bytes
}
#[test]
fn polarity_and_range() {
    let mut y = vec![16; 34 * 32];
    assert_eq!(thumbnail(34, 32, &y), [[0; 17]; 16]);
    y.fill(235);
    assert_eq!(thumbnail(34, 32, &y), [[255; 17]; 16]);
    let mut ramp = [[0; 17]; 16];
    ramp[0][0] = 255;
    ramp[15][15] = 1;
    let digest = fingerprint(&ramp);
    assert_eq!((digest[0], digest[31]), (128, 1));
}
fn distance(a: [u8; 32], b: [u8; 32]) -> u32 {
    a.iter().zip(b).map(|(x, y)| (x ^ y).count_ones()).sum()
}
fn same(a: [[u8; 32]; 2], b: [[u8; 32]; 2], delta: f64) -> bool {
    delta.abs() <= 1.5
        && [a, b].iter().all(|p| distance(p[0], p[1]) >= 25)
        && (0..2).all(|i| distance(a[i], b[i]) <= 16)
}
fn selected(durations: &[f64]) -> [usize; 2] {
    let total: f64 = durations.iter().sum();
    [0.35, 0.65].map(|point| {
        let mut end = 0.;
        durations
            .iter()
            .position(|d| {
                end += d;
                end >= total * point
            })
            .unwrap()
    })
}
#[test]
fn positions() {
    assert_eq!(selected(&[2., 1., 5., 2.]), [2, 2]);
    assert_eq!(selected(&[7., 6., 7.]), [0, 1]);
}
fn main() {
    std::panic::set_hook(Box::new(|_| eprintln!("invalid or unsupported sample")));
    let args: Vec<_> = env::args().collect();
    let mut hashes = vec![];
    // A caller with a parsed media playlist supplies one EXTINF per file.
    let durations = env::var("PROBE_DURATIONS")
        .map(|s| {
            s.split(',')
                .map(|n| n.parse::<f64>().expect("EXTINF"))
                .collect::<Vec<_>>()
        })
        .unwrap_or_else(|_| vec![1.; args.len().saturating_sub(2)]);
    assert_eq!(durations.len() + 2, args.len());
    assert!(durations.iter().all(|t| t.is_finite() && *t > 0.));
    for index in selected(&durations) {
        let path = &args[2 + index];
        let mut ts = Vec::new();
        fs::File::open(path)
            .unwrap()
            .take(12 * 1024 * 1024 + 1)
            .read_to_end(&mut ts)
            .unwrap();
        assert!(ts.len() <= 12 * 1024 * 1024);
        let (w, h, y, u, v) = decode(&args[1], &demux::elementary(&ts, &args[1]));
        assert!(
            w >= 17
                && h >= 16
                && w.is_multiple_of(2)
                && h.is_multiple_of(2)
                && u.len() == w * h / 4
                && v.len() == u.len()
        );
        let small = thumbnail(w, h, &y);
        if env::var_os("PROBE_TRACE").is_some() {
            fs::write(format!("{path}.y"), &y).unwrap();
            fs::write(format!("{path}.gray"), small.as_flattened()).unwrap();
        }
        let digest = fingerprint(&small);
        let tw = w.min(480) & !1;
        let th = (h as f64 * tw as f64 / w as f64).round_ties_even() as usize & !1;
        assert!((2..=4096).contains(&th));
        let mut pixels = Vec::with_capacity(tw * th * 3);
        let luminance = resize_plane(&y, w, h, tw, th);
        let blue = resize_plane(&u, w / 2, h / 2, tw / 2, th / 2);
        let red = resize_plane(&v, w / 2, h / 2, tw / 2, th / 2);
        for row in 0..th {
            for x in 0..tw {
                let l = (luminance[row * tw + x] - 16.) * 255. / 219.;
                let c = row / 2 * (tw / 2) + x / 2;
                let cb = blue[c] - 128.;
                let cr = red[c] - 128.;
                for value in [l + 1.596 * cr, l - 0.392 * cb - 0.813 * cr, l + 2.017 * cb] {
                    pixels.push(value.round().clamp(0., 255.) as u8)
                }
            }
        }
        jpeg_encoder::Encoder::new_file(format!("{path}.jpg"), 85)
            .unwrap()
            .encode(&pixels, tw as u16, th as u16, jpeg_encoder::ColorType::Rgb)
            .unwrap();
        println!("{w} {h} {}", digest.map(|x| format!("{x:02x}")).concat());
        hashes.push(digest);
    }
    let pair = hashes.try_into().expect("two segments");
    println!("{}", same(pair, pair, 0.));
}
#[test]
fn thresholds() {
    let p = [[0; 32], [255; 32]];
    let mut q = p;
    q[0][..2].fill(255);
    assert!(same(p, q, 1.5));
    q[0][2] = 1;
    assert!(!same(p, q, 0.));
    assert!(!same(p, p, 1.51));
    assert!(!same([p[0]; 2], p, 0.));
}
