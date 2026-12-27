import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../channels.html', import.meta.url), 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];
const frames = [];
const pages = [];
let top = 0;
let failOnce = false;
const grid = {
  ids: [],
  set innerHTML(value) { this.ids = []; },
  get childElementCount() { return this.ids.length; },
  insertAdjacentHTML(_, text) { this.ids.push(...text.trim().split(' ')); }
};
const elements = {'#grid': grid, '#scroll-sentinel': {getBoundingClientRect: () => ({top})}};
const context = vm.createContext({
  AbortController, URLSearchParams, window: { innerHeight: 900 },
  document: {querySelector: s => elements[s] ||= {}},
  bindCards() {}, setStatus() {}, requestAnimationFrame: f => frames.push(f),
  PAGE_SIZE: 24,
  async fetch(url, options) {
    assert.ok(!url.endsWith('/quality'));
    if (failOnce) {failOnce=false;throw Error('offline');}
    const page = Number(new URL(url,'https://test.invalid').searchParams.get('page'));
    pages.push(page);
    const items = Array.from({length:24},(_,i)=>({id:String((page-1)*24+i+1)}));
    items.push(items[0]);
    return {ok:true,json:async()=>({items,page,pagecount:3})};
  }
});
const feed = script.slice(script.indexOf('const $'),script.indexOf('function customCardHtml'))
  + script.slice(script.indexOf('let listVersion'),script.indexOf('function resetList'));
vm.runInContext(feed+"\nfunction customCardHtml(x){return x.id+' ';} STATE.ch='test';",context);
await context.loadPage(true);
assert.equal(grid.ids.length,24);
assert.deepEqual(pages,[1]);
frames.shift()();
top=3000;
await new Promise(resolve=>setImmediate(resolve));
assert.equal(grid.ids.length,48);
frames.shift()();
assert.deepEqual(pages,[1,2]);
failOnce=true;
await context.loadPage(false);
assert.equal(grid.ids.length,48);
await context.loadPage(false);
assert.equal(grid.ids.length,72);
assert.equal(new Set(grid.ids).size,72);
assert.deepEqual(pages,[1,2,3]);
console.log('[PASS] Full-page progressive feed, short viewport refill, stop, retry and deduplication');
