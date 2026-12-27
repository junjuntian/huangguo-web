import assert from 'node:assert/strict';
import {createYeguoAdapter} from '../server/channels/adapters/yeguo.mjs';
const row={id:'10',title:'测试',cover:{url:'https://example.org/test.png'}};
let played;
const adapter=createYeguoAdapter({allowedMediaHosts:['example.org']},()=>({
  catalog:{
    getCategories:async()=>[{id:'explore',label:'探索'}],
    list:async params=>({items:[row],total:50,next:Number(params.cursor)+1})
  },
  search:{search:async ({query})=>({items:query==='测试'?[row]:[]})},
  media:{
    getDetail:async()=>({...row,playlists:[{episodes:[{id:'e1',locked:true},{id:'e2',episodeNumber:2}]}]}),
    resolvePlayback:async ({episodeId})=>{
      played=episodeId;
      return {streams:[{url:'https://example.org/test.m3u8',format:'hls'}]};
    }
  }
}));
assert.equal((await adapter.getCategories())[0].id,'all');
assert.equal((await adapter.list({page:2})).pagecount,3);
assert.equal((await adapter.list({q:'测试'})).items[0].id,'10');
assert.equal((await adapter.detail('10')).episodes.length,1);
assert.equal((await adapter.play('10')).preferProxy,true);
assert.equal(played,'e2');
await assert.rejects(adapter.play('10','2'));
console.log('[PASS] Yeguo pagination, search, locked episode exclusion and playback');
