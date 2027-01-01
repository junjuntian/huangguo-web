import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const id = 'custom:sample:one';
const picture = 'https://viewer.invalid/api/custom/sample/proxy?url=https%3A%2F%2Fcdn.invalid%2Fimage.jpg';
const posts = [];
const context = vm.createContext({
  window: { HG_CONFIG: { site: 'https://upstream.invalid', worker: 'https://viewer.invalid' } },
  fetch: async (url, options = {}) => {
    assert.equal(url, '/api/library');
    if (options.method === 'POST') posts.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({ account: 'fixture', favorites: [], history: [{ vod_id: id, vod_pic: '', ep: '1', time: 12, duration: 80 }], episodes: { [JSON.stringify([id, '1'])]: { vod_id: id, ep: '1', time: 12, duration: 80 } } }) };
  }
});
vm.runInContext(fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8'), context);
const { HGStore, cardHtml, imgTag, mediaUrl } = vm.runInContext('({ HGStore, cardHtml, imgTag, mediaUrl })', context);
for (const cover of [picture, '/api/custom/sample/proxy?url=https%3A%2F%2Fcdn.invalid%2Fimage.jpg', 'https://cdn.invalid/plain.jpg']) {
  const html = cardHtml({ vod_id: id, vod_name: 'External', vod_pic: cover });
  assert.ok(html.includes('<img src="https://'));
  assert.ok(!html.includes('data-src='), 'external history must bypass primary AES decryption');
  assert.ok(!html.includes('<img src="data:'), 'external history must not remain a gray placeholder');
}
assert.equal(mediaUrl('/api/custom/sample/proxy?url=x'), 'https://viewer.invalid/api/custom/sample/proxy?url=x');
assert.equal(mediaUrl('/media?url=x'), 'https://viewer.invalid/media?url=x');
assert.equal(mediaUrl('/static/image.jpg'), 'https://upstream.invalid/static/image.jpg');
assert.ok(!imgTag('/media?url=x', 'Main proxy').includes('data-src='));
assert.ok(imgTag('https://upstream.invalid/encrypted.jpg', 'Legacy main').includes('data-src='));

await HGStore.refresh();
HGStore.refreshHistoryCover(id, picture);
await new Promise(setImmediate);
assert.equal(posts.length, 1, 'replaying at the same time must repair an old empty cover');
assert.equal(posts[0].item.vod_pic, picture);
assert.equal(HGStore.getHistory()[0].vod_pic, picture);
assert.equal(posts[0].item.ep,'1');
assert.equal(posts[0].item.time,12);
assert.equal(posts[0].item.duration,80);
assert.ok(fs.readFileSync(new URL('../channel-play.html',import.meta.url),'utf8').includes("HGStore.refreshHistoryCover(DATA.compositeId, it.cover || '')"));
HGStore.saveProgress({ vod_id: id, ep: '1', time: 13, duration: 80, vod_pic: '' });
await new Promise(setImmediate);
assert.equal(posts[1].item.vod_pic, picture, 'transient empty metadata must preserve a known cover');
console.log('[PASS] History covers render plain channel images, preserve main decryption and refresh old empty metadata');
