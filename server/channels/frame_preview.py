"""Decode a bounded in-memory HLS sample, compute 256-bit dHash, and emit a compact JPEG thumbnail."""
import base64
import io
import json
import resource
import sys
import av

resource.setrlimit(resource.RLIMIT_CPU, (5, 6))
raw = sys.stdin.buffer.read(12 * 1024 * 1024)
fmt = 'mov' if raw[4:8] in (b'ftyp', b'styp', b'moov') else 'mpegts'
with av.open(io.BytesIO(raw), format=fmt, options={'protocol_whitelist': 'pipe'}) as stream:
    stream.streams.video[0].thread_count = 1
    for frame in stream.decode(video=0):
        if frame.is_corrupt:
            continue
        small = frame.reformat(width=17, height=16, format='gray')
        plane = small.planes[0]
        data = bytes(plane)
        bits = ''.join('1' if data[i] > data[i + 1] else '0'
                       for y in range(16) for i in range(y * plane.line_size, y * plane.line_size + 16))
        dhash = format(int(bits, 2), '064x')

        tw = max(2, min(480, frame.width) & ~1)
        th = max(2, int(round(frame.height * tw / max(frame.width, 1))) & ~1)
        thumb = frame.reformat(width=tw, height=th, format='yuvj420p')
        ctx = av.CodecContext.create('mjpeg', 'w')
        ctx.width = tw
        ctx.height = th
        ctx.pix_fmt = 'yuvj420p'
        ctx.qmin = 4
        ctx.qmax = 8
        packets = list(ctx.encode(thumb)) + list(ctx.encode(None))
        jpeg = b''.join(bytes(p) for p in packets)
        print(json.dumps([frame.width, frame.height, dhash, base64.b64encode(jpeg).decode('ascii')]))
        break
