use std::{env, fs};
type Picture = (usize, usize, Vec<u8>);

// Synthetic single video PID, no audio, one PES per sample.
fn elementary(ts: &[u8]) -> Vec<u8> {
    let mut bytes = vec![];
    for packet in ts.chunks_exact(188) {
        assert_eq!(packet[0], 0x47);
        if packet[3] & 16 == 0 {
            continue;
        }
        let offset = if packet[3] & 32 != 0 {
            5 + packet[4] as usize
        } else {
            4
        };
        let payload = &packet[offset..];
        if packet[1] & 64 != 0 {
            if payload.starts_with(&[0, 0, 1, 224]) {
                bytes.extend_from_slice(&payload[9 + payload[8] as usize..]);
            }
        } else if !bytes.is_empty() {
            bytes.extend_from_slice(payload)
        }
    }
    bytes
}
fn decode(codec: &str, data: &[u8]) -> Picture {
    match codec {
        "h264" => {
            let mut decoder = rust_h264::decoder::OrderedDecoder::new();
            for nal in rust_h264::nal::parse_annex_b(data) {
                decoder.decode_nal(&nal).unwrap();
            }
            let f = decoder.flush().remove(0);
            assert_eq!(f.bit_depth, 8);
            (f.width as usize, f.height as usize, f.y)
        }
        "hevc" => {
            let mut decoder = rust_h265::Decoder::new().with_display_order();
            for nal in rust_h265::parse_annex_b(data) {
                decoder.decode_nal(&nal).unwrap();
            }
            let f = decoder.next_output().or_else(|| decoder.flush()).unwrap();
            let rust_h265::PixelData::U8(y) = f.y else {
                panic!("8 bit only")
            };
            (f.width as usize, f.height as usize, y)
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
    let args: Vec<_> = env::args().collect();
    let mut hashes = vec![];
    for index in selected(&[1., 1., 1., 1.]) {
        let path = &args[2 + index];
        let ts = fs::read(path).unwrap();
        assert!(ts.len() <= 12 * 1024 * 1024);
        let (w, h, y) = decode(&args[1], &elementary(&ts));
        let digest = hash(w, h, &y);
        let tw = w.min(480) & !1;
        let th = (h as f64 * tw as f64 / w as f64).round_ties_even() as usize & !1;
        let mut pixels = Vec::new();
        for row in 0..th {
            for x in 0..tw {
                pixels.push(
                    ((y[row * h / th * w + x * w / tw] as f32 - 16.) * 255. / 219.).clamp(0., 255.)
                        as u8,
                );
            }
        }
        jpeg_encoder::Encoder::new_file(format!("{path}.jpg"), 85)
            .unwrap()
            .encode(&pixels, tw as u16, th as u16, jpeg_encoder::ColorType::Luma)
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
