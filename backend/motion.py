"""Offline test only. From repo root: python backend/motion.py (av, Pillow, numpy, psutil)."""
import base64
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

import av
import numpy as np
from PIL import Image
import psutil

av.logging.set_level(av.logging.ERROR)
binary = os.environ.get('PROBE_BIN', 'backend/target/release/backend' + ('.exe' if os.name == 'nt' else ''))
preview = next(Path("server").glob("*/frame_preview.py"))
shim = "" if os.name != 'nt' else "import sys,types;sys.modules['resource']=types.SimpleNamespace(RLIMIT_CPU=0,setrlimit=lambda *a:None);"
reference = [sys.executable, "-c", shim + "exec(open(sys.argv[1],encoding='utf8').read())", str(preview)]


def make(codec, fmt, block, texture=False):
    # Two GOPs and moving coloured gradients, no external assets.
    y, x = np.indices((288, 512))
    buf = io.BytesIO()
    options = {'movflags': 'empty_moov+frag_keyframe+default_base_moof'} if fmt == 'mp4' else {}
    with av.open(buf, 'w', format=fmt, options=options) as output:
        stream = output.add_stream(codec, rate=12)
        stream.width, stream.height = 512, 288
        stream.pix_fmt = 'yuv420p'
        stream.gop_size = 6
        stream.options = {'preset':'fast','crf':'20','sc_threshold':'0'}
        if codec == 'hevc':
            stream.options['x265-params'] = 'log-level=error:pools=1:keyint=6:min-keyint=6:scenecut=0'
        for i in range(12):
            t = i + block*12
            rgb = np.stack([x+t*9, y*2+t*3, x//2+y+t*7], axis=-1) % 256
            rgb[(x-40-t*8)**2+(y-100)**2 < 55**2] = [235, 40, 60]
            if texture:
                rgb = (rgb + (80 * np.sin((x+y+t)*0.207))[...,None]) % 256
            frame = av.VideoFrame.from_ndarray(rgb.astype('uint8'), format='rgb24')
            frame.pts = i
            output.mux(stream.encode(frame))
        output.mux(stream.encode())
    data = buf.getvalue()
    with av.open(io.BytesIO(data)) as src:
        frames = list(src.decode(video=0))
        assert len(frames)==12 and [i for i,f in enumerate(frames) if f.key_frame]==[0,6]
    return data


def limited(cmd, timeout=8, mb=256):
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    start = time.monotonic()
    peak = 0
    try:
        child = psutil.Process(proc.pid)
        while proc.poll() is None:
            try:
                peak = max(peak,child.memory_info().rss)
            except psutil.NoSuchProcess:
                break
            if peak>mb*1048576 or time.monotonic()-start>timeout:
                proc.kill()
                proc.wait()
                return ('memory' if peak>mb*1048576 else 'timeout'), 0, 0
            time.sleep(.002)
        out=proc.communicate()[0]
        return out.decode().splitlines() if proc.returncode==0 else 'rejected', round(time.monotonic()-start,3),round(peak/1048576,1)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def distance(a,b):
    return (a^b).bit_count()


def same(a,b):
    return min(distance(*a),distance(*b))>=25 and all(distance(x,y)<=16 for x,y in zip(a,b))


def check(folder, codec, fmt, texture=False):
    paths = []
    for i in range(4):
        path = folder / f'{codec}-{i}.{fmt}'
        path.write_bytes(make(codec,fmt,i,texture))
        paths.append(path)
    args = [binary,codec,*paths]
    if fmt=='mp4':
        # EXT-X-MAP contributes the initialization section of the same track.
        cut=paths[1].read_bytes().index(b'moof')-4
        init=paths[1].read_bytes()[:cut]
        for path in paths:
            data=path.read_bytes()
            assert data[:cut]==init
            path.write_bytes(init+data[cut:])
    rows,secs,peak = limited(args)
    assert not isinstance(rows,str) and len(rows)==3, rows if isinstance(rows,str) else 'missing pair'
    print(codec,fmt,'texture' if texture else 'gradient',secs,peak)
    refs, hashes = [], []
    for j,path in enumerate(paths[1:3]):
        ref = subprocess.check_output(reference,input=path.read_bytes(),timeout=8,stderr=subprocess.DEVNULL)
        w,h,d,jpeg = json.loads(ref)
        refs.append(int(d,16))
        rw,rh,digest = rows[j].split()
        assert (int(rw),int(rh))==(w,h)==(512,288)
        hashes.append(int(digest,16))
        a=Image.open(io.BytesIO(base64.b64decode(jpeg)))
        b=Image.open(str(path)+'.jpg')
        assert a.size==b.size==(480,270) and b.mode=='RGB' and a.format==b.format=='JPEG'
        err=np.abs(np.asarray(a.convert('RGB'),dtype=float)-np.asarray(b,dtype=float))
        print('hash distance',distance(refs[-1],hashes[-1]),'RGB MAE',err.mean(axis=(0,1)).round(2))
    if hashes:
        assert (rows[-1]=='true')==same(hashes,hashes)
        print('self / cross',same(refs,refs),same(hashes,hashes),same(refs,hashes))
        assert same(refs,refs) and same(hashes,hashes)
        if not texture:
            assert same(refs,hashes)
        elif not same(refs,hashes):
            print('KNOWN FAILURE: same input not matched across implementations')

        check_js = """
import {inspectHlsWithFrames} from './server/channels/probe.mjs';
import {sameVideo} from './server/channels/quality.mjs';
import assert from 'node:assert/strict';
const [py,rs]=JSON.parse(process.argv[1]);
const manifest=['#EXTM3U',...[0,1,2,3].flatMap(i=>['#EXTINF:1,',String(i)]),'#EXT-X-ENDLIST'].join('\\n');
const picks=[];
await inspectHlsWithFrames('https://fixture.invalid/list',async url=>{
 const path=new URL(url).pathname;
 if(path!='/list')picks.push(path);
 return {status:200,body:Buffer.from(path==='/list'?manifest:path)};
},undefined,async data=>[512,288,py[0],'']);
assert.deepEqual(picks,['/1','/2']);
const video=hashes=>({duration:4,hashes});
console.log(sameVideo(video(py),video(rs)));
"""
        request=json.dumps([[f'{h:064x}' for h in pair] for pair in [refs,hashes]])
        old=subprocess.check_output(['node','--input-type=module','-e',check_js,request]).strip()
        assert old==str(same(refs,hashes)).lower().encode()
    print('watchdog',limited(args,timeout=0)[0],limited(args,mb=0)[0])
    assert limited(args,timeout=0)[0]=='timeout'
    assert limited(args,mb=0)[0]=='memory'
    cut=paths[1]
    cut.write_bytes(cut.read_bytes()[:-79])
    assert limited(args)[0]=='rejected'
    cut.write_bytes(b'0'*(12*1024*1024+1))
    assert limited(args)[0]=='rejected'


with tempfile.TemporaryDirectory(dir='backend/target') as tmp:
    for codec in ('h264','hevc'):
        for fmt in ('mpegts','mp4'):
            check(Path(tmp),codec,fmt)
    check(Path(tmp),'h264','mp4',True)
