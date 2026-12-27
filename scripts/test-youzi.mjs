import assert from 'node:assert/strict';
import {createYouziAdapter} from '../server/channels/adapters/youzi.mjs';

const site='https://test.example';
const a=createYouziAdapter({site});
const old=globalThis.fetch;
let boot=0;
try{
  globalThis.fetch=async url=>{
    assert.equal(url.origin,site);
    if(url.pathname==='/search/'){
      assert.equal(url.searchParams.get('q'),'测试');
      assert.notEqual(url.searchParams.get('page'),'1');
      return new Response('<a href="/dramas/test/"><img src="/art.webp"><p class="drama-card-title" title="测试"></p></a><a href="/search/?q=x&amp;page=3"></a>');
    }
    if(url.pathname==='/dramas/test/')return new Response('<a href="/dramas/test/season-1/episode-1/"></a>');
    if(url.pathname.endsWith('episode-1/'))return new Response('<div data-video="abcd1234"></div>');
    if(url.pathname==='/api/account/bootstrap'){
      ++boot;
      return new Response('{}',{headers:{'Set-Cookie':'sample=abc; Path=/'}});
    }
    return Response.json({url:site+'/media/abcd1234/master.m3u8'});
  };
  const page=await a.list({q:'测试',page:1});
  assert.equal(page.pagecount,3);
  assert.equal(page.items[0].id,'test');
  await a.list({q:'测试',page:2});
  await Promise.all([a.play('test'),a.play('test')]);
  assert.equal(boot,1);
  assert.ok(a.mediaHeaders(site+'/media/abcd1234/1.ts').Cookie);
  assert.deepEqual(a.mediaHeaders('https://another.example/media/abcd1234/1.ts'),{});
  assert.deepEqual(a.mediaHeaders(site+'/account'),{});
  console.log('[PASS] Youzi pagination, anonymous session and cookie scoping');
}finally{globalThis.fetch=old;}
