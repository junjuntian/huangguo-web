import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { inspectHls, highestVariant } from './probe.mjs';

const cutoff = 720;
const distance = (a,b) => (BigInt('0x'+a)^BigInt('0x'+b)).toString(2).replace(/0/g,'').length;
export function sameVideo(a,b) {
  if (Math.abs(a.duration-b.duration)>1.5 || a.hashes.length!==2 || b.hashes.length!==2) return false;
  if (distance(...a.hashes)<25 || distance(...b.hashes)<25) return false;
  return a.hashes.every((h,i)=>distance(h,b.hashes[i])<=16);
}
export const bestFirst = (a,b) => b.pixels-a.pixels || b.speed-a.speed;

export function createQuality(manager, primary, path, inspect=inspectHls) {
  const records=new Map(), running=new Map(), queue=[];
  let active=0, timer;
  const fresh = row=>row && row.until>Date.now();
  if(path && fs.existsSync(path)) {
    for(const row of JSON.parse(fs.readFileSync(path,'utf8'))) if(fresh(row)) records.set(row.key,row);
  }
  function save(){
    if(!path || timer) return;
    timer=setTimeout(()=>{
      timer=null;
      try{
        fs.writeFileSync(path+'.new',JSON.stringify([...records.values()].filter(fresh)),{mode:0o600});
        fs.renameSync(path+'.new',path);
      }catch(e){console.error('quality cache',e.code);}
    },1500);
    timer.unref();
  }
  function enqueue(fn){
    if(queue.length>=40) return Promise.reject(Error('检测队列已满'));
    return new Promise((resolve,reject)=>{
      const start=()=>{
        active++;
        fn().then(resolve,reject).finally(()=>{active--;queue.shift()?.();});
      };
      if(active<2) start(); else queue.push(start);
    });
  }
  const channel=id=>id==='main'?primary:manager.getChannel(id);
  function lines(id,item){
    const ch=channel(id);
    if(!ch || ch.adapter.externalUrl) return [];
    if(ch.adapterType==='aggregate') return ch.adapter.candidates(item);
    return [{channelId:id,itemId:String(item)}];
  }
  const identity=(line,ep)=>JSON.stringify([line.channelId,line.itemId,String(ep)]);
  async function measure(line,ep){
    const key=identity(line,ep);
    if(fresh(records.get(key))) return records.get(key);
    if(running.has(key)) return running.get(key);
    const work=enqueue(async()=>{
      let row={key,...line,ep:String(ep),pixels:0,until:Date.now()+120000};
      try {
        const ch=channel(line.channelId);
        const play=await ch.adapter.play(line.itemId,ep);
        const q=await inspect(play.url,u=>manager.proxyMedia(ch,u,'',true));
        row={...row,pixels:q.pixels,master:!!q.variant,duration:q.duration,hashes:q.hashes,speed:q.speed,
          until:Date.now()+12*3600000,group:randomUUID()};
        if(q.pixels>=cutoff) {
          for(const prev of records.values()){
            if(fresh(prev) && prev.pixels>=cutoff && sameVideo(row,prev)) {
              row.group=prev.group;break;
            }
          }
        }
      }catch(e){row.failure=String(e.message).slice(0,55);}
      records.set(key,row);
      if(records.size>12000)records.delete(records.keys().next().value);
      save();
      return row;
    }).finally(()=>running.delete(key));
    running.set(key,work);
    return work;
  }
  function options(rows){
    const groups=new Set(rows.filter(r=>r.pixels>=cutoff).map(r=>r.group));
    return [...records.values()].filter(r=>fresh(r)&&groups.has(r.group)&&channel(r.channelId)).sort(bestFirst);
  }
  async function check(id,item,ep='1'){
    const results=await Promise.all(lines(id,item).map(l=>measure(l,ep)));
    return options(results);
  }
  return {
    async summary(id,items){
      const groups=await Promise.all(items.map(x=>check(id,x)));
      return groups.map(rows=>{
        const r=options(rows)[0];
        return r ? {group:r.group,pixels:r.pixels,speed:r.speed,source:r.channelId} : null;
      });
    },
    async play(id,item,ep,preferred){
      let choices=await check(id,item,ep);
      if(!choices.length) throw Error('未验证到 720P 以上可用线路');
      if(preferred) choices.sort((a,b)=>Number(b.channelId===preferred)-Number(a.channelId===preferred));
      for(const row of choices){
        const ch=channel(row.channelId);
        try{
          const p=await ch.adapter.play(row.itemId,row.ep);
          if (row.master) {
            // Re-resolve signed manifests at playback time. Never persist playback URLs.
            const playlist=await manager.proxyMedia(ch,p.url,'',true);
            const manifest=playlist.body.toString('utf8');
            if (playlist.status!==200 || !manifest.includes('#EXTM3U')) continue;
            const media=highestVariant(manifest,playlist.url||p.url);
            if (media) p.url=media;
          }
          return {...p,preferProxy:true,proxyChannelId:ch.id,activeSource:ch.id,activeSourceName:ch.name,
            lines:choices.map(x=>({channelId:x.channelId,channelName:channel(x.channelId).name,
              label:channel(x.channelId).name+' · '+x.pixels+'P'}))};
        }catch{}
      }
      throw Error('高清线路暂不可用');
    }
  };
}
