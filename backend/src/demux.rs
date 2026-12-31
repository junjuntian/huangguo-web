//! Bounded fixture demuxer. Only one video track, four-byte NAL lengths.
use std::io::{Cursor, Read, Take};
type Data<'a> = Take<Cursor<&'a [u8]>>;
fn number(input: &mut Data<'_>, size: usize) -> usize {
    let mut field = [0; 4];
    input
        .read_exact(&mut field[4 - size..])
        .expect("short length");
    u32::from_be_bytes(field) as usize
}
fn nal(input: &mut Data<'_>, size: usize, out: &mut Vec<u8>) {
    let len = number(input, size);
    assert!(len > 0 && len as u64 <= input.limit(), "invalid NAL size");
    out.extend_from_slice(&[0, 0, 0, 1]);
    input.take(len as u64).read_to_end(out).unwrap();
}
fn append(bytes: &[u8], out: &mut Vec<u8>) {
    let mut input = Cursor::new(bytes).take(bytes.len() as u64);
    while input.limit() > 0 {
        nal(&mut input, 4, out)
    }
}
fn config(data: &[u8], codec: &str, out: &mut Vec<u8>) {
    let kind = if codec == "h264" { b"avcC" } else { b"hvcC" };
    let pos = data
        .windows(4)
        .position(|x| x == kind)
        .expect("missing init");
    let size = u32::from_be_bytes(data[pos - 4..pos].try_into().unwrap()) as usize;
    let body = &data[pos + 4..pos + size - 4];
    let mut input = Cursor::new(body).take(body.len() as u64);
    let advance = if codec == "h264" { 4 } else { 21 };
    assert_eq!(
        input
            .by_ref()
            .take(advance)
            .read_to_end(&mut vec![])
            .unwrap(),
        advance as usize
    );
    assert_eq!(number(&mut input, 1) & 3, 3);
    if codec == "h264" {
        for mask in [31, 255] {
            let count = number(&mut input, 1) & mask;
            for _ in 0..count {
                nal(&mut input, 2, out)
            }
        }
    } else {
        for _ in 0..number(&mut input, 1) {
            number(&mut input, 1);
            for _ in 0..number(&mut input, 2) {
                nal(&mut input, 2, out)
            }
        }
    }
}
fn fragmented(mut data: &[u8], codec: &str) -> Vec<u8> {
    let mut out = vec![];
    let mut initialized = false;
    while !data.is_empty() {
        let size = u32::from_be_bytes(data[..4].try_into().unwrap()) as usize;
        assert!((8..=data.len()).contains(&size), "truncated box");
        match &data[4..8] {
            b"moov" => {
                config(&data[8..size], codec, &mut out);
                initialized = true
            }
            b"mdat" => {
                assert!(initialized);
                append(&data[8..size], &mut out)
            }
            _ => {}
        }
        data = &data[size..];
    }
    out
}
pub fn elementary(bytes: &[u8], codec: &str) -> Vec<u8> {
    if !bytes.starts_with(&[0x47]) {
        return fragmented(bytes, codec);
    }
    assert!(bytes.len().is_multiple_of(188), "truncated TS");
    let mut stream = Vec::new();
    let mut video = None;
    for packet in bytes.as_chunks::<188>().0 {
        assert_eq!(packet[0], 0x47);
        if packet[3] & 16 == 0 {
            continue;
        }
        let pid = u16::from_be_bytes([packet[1] & 31, packet[2]]);
        let offset = if packet[3] & 32 != 0 {
            5 + packet[4] as usize
        } else {
            4
        };
        let payload = &packet[offset..];
        if packet[1] & 64 != 0 {
            if payload.starts_with(&[0, 0, 1, 224]) {
                video = Some(pid);
                stream.extend_from_slice(&payload[9 + payload[8] as usize..]);
            }
        } else if video == Some(pid) {
            stream.extend_from_slice(payload)
        }
    }
    stream
}
