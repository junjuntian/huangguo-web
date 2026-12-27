import assert from 'node:assert/strict';
import { createQuality, sameVideo } from '../server/channels/quality.mjs';
import { inspectHls,highestVariant } from '../server/channels/probe.mjs';
import { createChannelManager } from '../server/channels/manager.mjs';

const hashes=['ab'.repeat(32),'36'.repeat(32)];
const copy={duration:120,hashes};
assert.ok(sameVideo(copy,{duration:120.8,hashes}));
assert.ok(!sameVideo(copy,{duration:125,hashes}));
assert.ok(!sameVideo(copy,{duration:120,hashes:[hashes[0],hashes[0]]}));
assert.ok(!sameVideo(copy,{duration:120,hashes:[...hashes].reverse()}));
const variants='#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=640x360\nfirst.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=1080x1920\nbest.m3u8';
const base='https://cdn.example.org/';
assert.equal(highestVariant(variants,base),base+'best.m3u8');
const calls=[];
const sample=await inspectHls(base,async url=>{
  calls.push(url);
  return {status:200,body:Buffer.from(url===base?variants:'#EXTM3U\n#EXTINF:1,\nintro\n#EXTINF:59,\nmain\n#EXTINF:40,\nend')};
},async()=>[1080,1920,hashes[0]]);
assert.equal(sample.pixels,1080);
assert.deepEqual(calls,[base,base+'best.m3u8',base+'main',base+'end']);
const channels=['slow','fast','high','low'].map(id=>({id,name:id,adapter:'maccms-api',
  apiUrl:'https://example.org/',allowedMediaHosts:['cdn.example.org']}));
channels.push({id:'mix',adapter:'aggregate',verifyContent:true});
const m=createChannelManager({CUSTOM_CHANNELS_JSON:JSON.stringify(channels)});
for(const ch of channels.slice(0,4)){
  const a=m.getChannel(ch.id).adapter;
  a.list=async()=>({items:[{id:'1',title:'same'}],page:1,pagecount:1});
  a.play=async()=>({url:ch.id});
}
const a=m.getChannel('mix').adapter;
const items=(await a.list({})).items;
assert.equal(items.length,4);
const hd=createQuality(m,null,null,async id=>({...copy,pixels:{low:480,slow:720,fast:720,high:1080}[id],speed:id==='fast'?999:1}));
const ids=items.map(x=>x.id);
assert.equal(hd.cachedInfo('mix',ids[0]),undefined);
for (const id of ids) await hd.play('mix',id,'1');
await new Promise(resolve=>setImmediate(resolve));
assert.equal(hd.cachedInfo('mix',ids[3]).pixels,480);
assert.equal(hd.cachedInfo('mix',ids[0]).group,hd.cachedInfo('mix',ids[2]).group);
assert.equal((await hd.play('slow','1','1')).activeSource,'high');
assert.equal((await hd.play('mix',ids[0],'1','fast')).activeSource,'fast');
assert.equal((await hd.play('low','1','1','low')).url,'low');
const unknown=createQuality(m,null,null,async()=>{throw Error('offline');});
assert.equal((await unknown.play('low','1','1')).url,'low');
await new Promise(resolve=>setImmediate(resolve));
assert.equal((await unknown.play('low','1','1')).url,'low');
console.log('[PASS] Unfiltered playback, portrait HLS, visual duplicates and speed tie-break');
