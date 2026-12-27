"""Decode a bounded in-memory HLS sample. No network or external playlists."""
import io
import json
import resource
import sys
import av

resource.setrlimit(resource.RLIMIT_CPU, (4, 5))
raw = sys.stdin.buffer.read(12 * 1024 * 1024)
fmt = 'mov' if raw[4:8] in (b'ftyp', b'styp', b'moov') else 'mpegts'
with av.open(io.BytesIO(raw), format=fmt, options={'protocol_whitelist':'pipe'}) as stream:
    stream.streams.video[0].thread_count = 1
    for frame in stream.decode(video=0):
        if frame.is_corrupt:
            continue
        small = frame.reformat(width=17, height=16, format='gray')
        plane = small.planes[0]
        data = bytes(plane)
        bits = ''.join('1' if data[i] > data[i + 1] else '0'
                       for y in range(16) for i in range(y * plane.line_size, y * plane.line_size + 16))
        print(json.dumps([frame.width, frame.height, format(int(bits, 2), '064x')]))
        break
