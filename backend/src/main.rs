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
fn hash(w: usize, h: usize, y: &[u8]) -> [u8; 32] {
    let mut out = [0; 32];
    for row in 0..16 {
        let mut prev = 0;
        for col in 0..17 {
            let mut sum = 0u64;
            for line in row * h / 16..(row + 1) * h / 16 {
                for x in col * w / 17..(col + 1) * w / 17 {
                    sum += y[line * w + x] as u64;
                }
            }
            let count = ((row + 1) * h / 16 - row * h / 16) * ((col + 1) * w / 17 - col * w / 17);
            let avg = sum / count as u64;
            if col > 0 && prev > avg {
                out[row * 2 + (col - 1) / 8] |= 128 >> ((col - 1) % 8);
            }
            prev = avg;
        }
    }
    out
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
        let digest = hash(w, h, &y);
        let tw = w.min(480) & !1;
        let th = (h as f64 * tw as f64 / w as f64).round_ties_even() as usize & !1;
        assert!((2..=4096).contains(&th));
        let mut pixels = Vec::with_capacity(tw * th * 3);
        for row in 0..th {
            for x in 0..tw {
                let line = row * h / th;
                let col = x * w / tw;
                let l = (y[line * w + col] as f32 - 16.) * 255. / 219.;
                let c = line / 2 * (w / 2) + col / 2;
                let cb = u[c] as f32 - 128.;
                let cr = v[c] as f32 - 128.;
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
