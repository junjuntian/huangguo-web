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


def make(codec, fmt, block, texture=False, size=(512,288)):
    # Two GOPs and moving coloured gradients, no external assets.
    y, x = np.indices((size[1], size[0]))
    buf = io.BytesIO()
    options = {'movflags': 'empty_moov+frag_keyframe+default_base_moof'} if fmt == 'mp4' else {}
    with av.open(buf, 'w', format=fmt, options=options) as output:
        stream = output.add_stream(codec, rate=12)
        stream.width, stream.height = size
        stream.pix_fmt = 'yuv420p'
        stream.gop_size = 6
        stream.options = {'preset':'fast','crf':'20','sc_threshold':'0'}
        if codec == 'hevc':
            stream.options['x265-params'] = 'log-level=error:pools=1:keyint=6:min-keyint=6:scenecut=0'
        for i in range(12):
            t = i + block*12
            rgb = np.stack([x+t*9, y*2+t*3, x//2+y+t*7], axis=-1) % 256
            rgb[(x-40-t*8)**2+(y-100)**2 < 55**2] = [235, 40, 60]
            if texture is True:
                rgb = (rgb + (80 * np.sin((x+y+t)*0.207))[...,None]) % 256
            if isinstance(texture,np.ndarray):
                rgb=texture[t*6:t*6+288,t*3:t*3+512]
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
    os.environ['PROBE_TRACE']='1'
    rows,secs,peak = limited(args)
    assert not isinstance(rows,str) and len(rows)==3, rows if isinstance(rows,str) else 'missing pair'
    print(codec,fmt,'pan' if isinstance(texture,np.ndarray) else 'texture' if texture else 'gradient',secs,peak)
    refs, hashes = [], []
    for j,path in enumerate(paths[1:3]):
        ref = subprocess.check_output(reference,input=path.read_bytes(),timeout=8,stderr=subprocess.DEVNULL)
        w,h,d,jpeg = json.loads(ref)
        refs.append(int(d,16))
        with av.open(str(path)) as src:
            frames=list(src.decode(video=0))
        y=np.fromfile(str(path)+'.y',np.uint8).reshape(h,w)
        errors=[np.mean(np.abs(f.to_ndarray()[:h,:w].astype(float)-y)) for f in frames]
        assert np.argmin(errors)==0
        small=frames[0].reformat(width=17,height=16,format='gray').to_ndarray()
        scaled=np.fromfile(str(path)+'.gray',np.uint8).reshape(16,17)
        def dh(a):
            return int.from_bytes(np.packbits(a[:,:-1]>a[:,1:]).tobytes(),'big')
        assert dh(small)==refs[-1]
        blocks=np.split(y,np.arange(1,16)*h//16)
        prev=np.array([[int(v.mean()) for v in np.split(block,np.arange(1,17)*w//17,axis=1)] for block in blocks])
        expanded=np.clip(np.rint((prev.astype(float)-16)*255/219),0,255)
        print('PTS',float(frames[0].time),'Y MAE',round(errors[0],4),'box/range',distance(dh(prev),dh(small)),distance(dh(expanded),dh(small)),'gray MAE',round(np.abs(scaled.astype(float)-small).mean(),3),'round flips',distance(dh(scaled),dh(small)))
        rw,rh,digest = rows[j].split()
        assert (int(rw),int(rh))==(w,h)==(512,288)
        hashes.append(int(digest,16))
        assert dh(scaled)==hashes[-1]
        a=Image.open(io.BytesIO(base64.b64decode(jpeg)))
        b=Image.open(str(path)+'.jpg')
        b.load()
        assert a.size==b.size==(480,270) and b.mode=='RGB' and a.format==b.format=='JPEG'
        if texture is True and os.getenv('COMPARE_PHASE3'):
            before=os.environ['COMPARE_PHASE3']
            saved=[Path(str(source)+'.jpg').read_bytes() for source in paths[1:3]]
            assert subprocess.run([before,codec,*paths],stdout=subprocess.DEVNULL,check=True).returncode==0
            old=Image.open(str(path)+'.jpg').convert('RGB')
            for source,blob in zip(paths[1:3],saved):
                Path(str(source)+'.jpg').write_bytes(blob)
            side=Image.new('RGB',(1440,270))
            for slot,image in enumerate([a.convert('RGB'),old,b]):
                side.paste(image,(480*slot,0))
            side.save('backend/target/colors-'+path.stem+'.png')
            print('old JPEG MAE',np.abs(np.asarray(a.convert('RGB'),float)-np.asarray(old,float)).mean(axis=(0,1)).round(2))
            print('reference matrix/range',frames[0].colorspace,frames[0].color_range)
            for label,opts in [('limited601',dict(src_colorspace=5,src_color_range=1)),('full601',dict(src_colorspace=5,src_color_range=2)),('limited709',dict(src_colorspace=1,src_color_range=1))]:
                pixels=frames[0].reformat(width=480,height=270,format='rgb24',**opts).to_ndarray()
                print(label,np.abs(np.asarray(a.convert('RGB'),float)-pixels).mean().round(2))
        err=np.abs(np.asarray(a.convert('RGB'),dtype=float)-np.asarray(b,dtype=float))
        if texture is True:
            assert err.mean()<12, 'texture preview color regression'
        print('hash distance',distance(refs[-1],hashes[-1]),'RGB MAE',err.mean(axis=(0,1)).round(2))
    if hashes:
        assert (rows[-1]=='true')==same(hashes,hashes)
        print('self / cross',same(refs,refs),same(hashes,hashes),same(refs,hashes))
        if texture is True:
            assert same(refs,refs) and same(hashes,hashes) and same(refs,hashes)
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
    return refs, hashes


def matrix():
    # Offline, unmodified test fixtures from the scikit-image wheel.
    import importlib.util
    directory=Path(importlib.util.find_spec('skimage').origin).parent/'data'
    frames=[np.asarray(Image.open(directory/name).convert('RGB').resize((672,600)))
            for name in ['coffee.png','astronaut.png']]
    with tempfile.TemporaryDirectory(dir='backend/target') as tmp:
        folder=Path(tmp)
        outputs={}
        for codec in ('h264','hevc'):
            for fmt in ('mpegts','mp4'):
                for name,asset in [('gradient',False),('coffee',frames[0]),('portrait',frames[1])]:
                    print(name)
                    outputs[codec,fmt,name]=check(folder,codec,fmt,asset)
        check(folder,'h264','mp4',True)
        js="""import {sameVideo} from './server/channels/quality.mjs';
const pairs=JSON.parse(process.argv[1]).map(hashes=>({hashes,duration:4}));
const refs=pairs.filter((_,i)=>i%2===0);
console.log(JSON.stringify(refs.map(a=>pairs.map(b=>sameVideo(a,b)))));"""
        params=json.dumps([[f'{x:064x}' for x in p] for row in outputs.values() for p in row])
        rows=json.loads(subprocess.check_output(['node','--input-type=module','-e',js,params]))
        misses=extras=changes=0
        for left,row in zip(outputs,rows):
            for i,right in enumerate(outputs):
                old,cross=row[2*i:2*i+2]
                expected=left[-1]==right[-1]
                misses+=expected and not cross
                extras+=not expected and cross
                changes+=old!=cross
                print(left,right,[distance(x,y) for x,y in zip(outputs[left][0],outputs[right][1])],old,cross)
        print('misses, extras, changes',misses,extras,changes)
        assert not (misses or extras or changes)


def scan_fixtures():
    # Synthetic moving shapes. Only the two short samples are encoded; duration
    # and 720p admission are tested separately with synthetic manifests.
    for block in (1,2):
        Path('backend/target/sample5-%d.ts'%block).write_bytes(make('h264','mpegts',block))
        Path('backend/target/sample5-hi%d.ts'%block).write_bytes(make('h264','mpegts',block,size=(1280,720)))
    print('isolated HLS probe fixture ready')


def browser_clip():
    # Generated offline. The play and download fixtures share exactly these bytes.
    with av.open('backend/target/demo4.mp4', 'w') as out:
        video = out.add_stream('libx264', rate=12)
        ctx = video.codec_context
        ctx.width, ctx.height, ctx.pix_fmt = 320, 180, 'yuv420p'
        for step in range(60):
            pixels = np.full((180,320,3), [3*step,120,60], dtype=np.uint8)
            out.mux(video.encode(av.VideoFrame.from_ndarray(pixels, format='rgb24')))
        out.mux(video.encode())


if __name__ == '__main__':
    if sys.argv[1:] == ['--scan-fixtures']:
        scan_fixtures()
    elif sys.argv[1:] == ['--browser-clip']:
        browser_clip()
    else:
        matrix()
