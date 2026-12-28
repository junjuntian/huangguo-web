import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDecipheriv } from 'node:crypto';

function decode(bytes) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [fileURLToPath(new URL('./frame.py',import.meta.url))], {
      timeout:7000, env:{PATH:'/usr/bin:/bin',PYTHONPATH:process.env.HG_AV_LIB || ''},
      stdio:['pipe','pipe','ignore']
    });
    let result = '';
    child.on('error',reject);
    child.stdout.on('data', s=>result+=s);
    child.stdin.on('error',()=>{});
    child.stdin.end(bytes);
    child.on('close',()=>{
      try {resolve(JSON.parse(result));} catch {reject(Error('分片无法解码'));}
    });
  });
}

function decodeWithPreview(bytes) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [fileURLToPath(new URL('./frame_preview.py', import.meta.url))], {
      timeout: 9000,
      env: { PATH: '/usr/bin:/bin', PYTHONPATH: process.env.HG_AV_LIB || '' },
      stdio: ['pipe', 'pipe', 'ignore']
    });
    let result = '';
    child.on('error', reject);
    child.stdout.on('data', (s) => { result += s; });
    child.stdin.on('error', () => {});
    child.stdin.end(bytes);
    child.on('close', () => {
      try { resolve(JSON.parse(result)); } catch { reject(Error('分片抽帧失败')); }
    });
  });
}

export function parseMedia(text, url) {
  let duration=0, seq=0, key=null, init='', seconds=0;
  const segments=[];
  for(const line of text.split(/\r?\n/).map(s=>s.trim())){
    if(!line) continue;
    if(line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq=Number(line.split(':')[1]);
    if(line.startsWith('#EXT-X-MAP:')) init=new URL(line.match(/URI="([^"]+)"/)[1],url).href;
    if(line.startsWith('#EXT-X-KEY:')){
      if(line.includes('METHOD=NONE')) key=null;
      else if(line.includes('METHOD=AES-128')) key={
        url:new URL(line.match(/URI="([^"]+)"/)[1],url).href,
        iv:line.match(/IV=0x([\da-f]+)/i)?.[1]
      };
      else throw Error('不支持的媒体保护方式');
    }
    if(line.startsWith('#EXTINF:')) seconds=parseFloat(line.slice(8));
    if(!line.startsWith('#') && seconds>0){
      duration+=seconds;
      segments.push({url:new URL(line,url).href,end:duration,key,init,seq:seq++});
      seconds=0;
    }
  }
  if(!segments.length) throw Error('无可检测的分片');
  return {duration,segments};
}

export async function inspectHls(url, read, decoder=decode) {
  const get=async u=>{
    const r=await read(u);
    if(r.status!==200) throw Error('媒体 HTTP '+r.status);
    return r;
  };
  let text,variant='';
  for(let i=0;i<3;i++){
    const r=await get(url);
    text=r.body.toString('utf8');
    url=r.url||url;
    if(!text.startsWith('#EXTM3U')) throw Error('非 HLS');
    if(text.includes('#EXTINF:')) break;
    const best=highestVariant(text,url);
    if(!best) throw Error('无清晰度线路');
    url=variant=best;
  }
  const {segments,duration}=parseMedia(text,url);
  const frames=[];
  let bytes=0,ms=0;
  const small=new Map();
  async function aux(u){
    if(!small.has(u)) small.set(u,(await get(u)).body);
    return small.get(u);
  }
  for(const at of [0.5,0.8]){
    const seg=segments.find(x=>x.end>=duration*at);
    const start=performance.now();
    let data=(await get(seg.url)).body;
    ms+=performance.now()-start;
    bytes+=data.length;
    if(seg.key){
      const iv=Buffer.from((seg.key.iv||seg.seq.toString(16)).padStart(32,'0'),'hex');
      const decipher=createDecipheriv('aes-128-cbc',await aux(seg.key.url),iv);
      data=Buffer.concat([decipher.update(data),decipher.final()]);
    }
    if(seg.init) data=Buffer.concat([await aux(seg.init),data]);
    const f=await decoder(data);
    frames.push(f);
  }
  return {duration,pixels:Math.min(...frames.map(([w,h])=>Math.min(w,h))),
    speed:Math.round(bytes*8/Math.max(ms,1)),hashes:frames.map(f=>f[2]),variant};
}

export async function inspectHlsWithFrames(url, read, points = [0.35, 0.65], decoder = decodeWithPreview) {
  const get = async (u) => {
    const r = await read(u);
    if (r.status !== 200) throw Error('媒体 HTTP ' + r.status);
    return r;
  };
  let text, variant = '';
  for (let i = 0; i < 3; i++) {
    const r = await get(url);
    text = r.body.toString('utf8');
    url = r.url || url;
    if (!text.startsWith('#EXTM3U')) throw Error('非 HLS');
    if (text.includes('#EXTINF:')) break;
    const best = highestVariant(text, url);
    if (!best) throw Error('无清晰度线路');
    url = variant = best;
  }
  const { segments, duration } = parseMedia(text, url);
  const frames = [];
  const hashes = [];
  const dims = [];
  let bytes = 0, ms = 0;
  const small = new Map();
  async function aux(u) {
    if (!small.has(u)) small.set(u, (await get(u)).body);
    return small.get(u);
  }
  for (const at of points) {
    const seg = segments.find((x) => x.end >= duration * at) || segments[segments.length - 1];
    const start = performance.now();
    let data = (await get(seg.url)).body;
    ms += performance.now() - start;
    bytes += data.length;
    if (seg.key) {
      const iv = Buffer.from((seg.key.iv || seg.seq.toString(16)).padStart(32, '0'), 'hex');
      const decipher = createDecipheriv('aes-128-cbc', await aux(seg.key.url), iv);
      data = Buffer.concat([decipher.update(data), decipher.final()]);
    }
    if (seg.init) data = Buffer.concat([await aux(seg.init), data]);
    const f = await decoder(data);
    dims.push(Math.min(f[0], f[1]));
    hashes.push(f[2]);
    frames.push(f[3] ? Buffer.from(f[3], 'base64') : Buffer.alloc(0));
  }
  return {
    duration,
    pixels: Math.min(...dims),
    speed: Math.round(bytes * 8 / Math.max(ms, 1)),
    hashes,
    frames,
    variant
  };
}

export function highestVariant(text,url) {
    const variants=Array.from(text.matchAll(/#EXT-X-STREAM-INF:([^\n]+)\n([^#\n]+)/g),
      m=>({url:new URL(m[2].trim(),url).href,rate:Number(m[1].match(/BANDWIDTH=(\d+)/)?.[1])||0,
        height:Math.min(...(m[1].match(/RESOLUTION=(\d+)x(\d+)/)?.slice(1).map(Number)||[0]))}));
    variants.sort((a,b)=>b.height-a.height||b.rate-a.rate);
    return variants[0]?.url;
}
