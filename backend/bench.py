"""Run from repo root with PyAV, Pillow installed."""
import av, io, sys, subprocess, json, base64, time, tempfile
from pathlib import Path
from PIL import Image

def run(cmd,data):
    start=time.perf_counter()
    p=subprocess.Popen(cmd,stdin=subprocess.PIPE,stdout=subprocess.PIPE)
    import ctypes
    info=(ctypes.c_size_t*12)()
    info[0]=ctypes.sizeof(info)
    out=p.communicate(data)[0]
    assert ctypes.windll.psapi.GetProcessMemoryInfo(ctypes.c_void_p(int(p._handle)),ctypes.byref(info),ctypes.sizeof(info))
    assert p.returncode==0
    return out,round((time.perf_counter()-start)*1000),round(info[1]/1048576,1)

def sample(codec,w,h,i):
    buf=io.BytesIO()
    with av.open(buf,'w',format='mpegts') as mux:
        stream=mux.add_stream(codec,rate=25)
        stream.width,stream.height=w,h
        stream.pix_fmt='yuv420p'
        stream.options={'preset':'ultrafast','crf':'15'}
        f=av.VideoFrame(w,h,'yuv420p')
        for plane in f.planes:
            plane.update(bytes([128])*plane.buffer_size)
        row=bytes(40+170*((x*17//w+i)%2) for x in range(w))
        f.planes[0].update(row*h)
        mux.mux(stream.encode(f))
        mux.mux(stream.encode())
    return buf.getvalue()

with tempfile.TemporaryDirectory(dir='backend/target') as tmp:
    for codec in ('h264','hevc'):
        for w,h in [(1280,720),(1920,1080)]:
            files=[]
            refs=[]
            for i in (1,2):
                path=Path(tmp)/f'{i}.ts'
                files.append(str(path))
                path.write_bytes(sample(codec,w,h,i))
                out,t,m=run([sys.executable,'-c',"import sys,types;sys.modules['resource']=types.SimpleNamespace(RLIMIT_CPU=0,setrlimit=lambda *a:None);exec(open('server/channels/frame_preview.py').read())"],path.read_bytes())
                a,b,d,j=json.loads(out)
                assert (a,b)==(w,h) and Image.open(io.BytesIO(base64.b64decode(j))).size==(480,270)
                refs.append(int(d,16))
                print(codec,w,'py',t,m)
            out,t,m=run(['backend/target/release/backend.exe',codec,files[0],*files,files[1]],b'')
            lines=out.decode().splitlines()
            for path,ref,line in zip(files,refs,lines):
                a,b,d=line.split()
                assert (int(a),int(b))==(w,h) and len(d)==64
                Image.open(path+'.jpg').load()
                assert Image.open(path+'.jpg').size==(480,270)
                print('distance',(ref^int(d,16)).bit_count())
            print('rust',t,m,lines[-1])
