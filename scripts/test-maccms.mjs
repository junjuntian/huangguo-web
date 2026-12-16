import assert from 'node:assert/strict';
import { createChannelManager } from '../server/channels/manager.mjs';

const config = { id: 'test', adapter: 'maccms-api', apiUrl: 'https://example.org/api.php/provide/vod/',
  allowedMediaHosts: ['cdn.example.org'], proxyMedia: true };
const manager = createChannelManager({ CUSTOM_CHANNELS_JSON: JSON.stringify([config]) });
const channel = manager.getChannel('test');
const api = channel.adapter;
const original = globalThis.fetch;
const calls = [];
const base = 'https://cdn.example.org/';
const row = { vod_id: 42, vod_name: '测试', vod_play_from: 'A$$$B',
  vod_play_url: base + '1.m3u8#第二集$' + base + '2.m3u8?x=$a$$$高清$' + base + '3.m3u8#坏$javascript:alert(1)' };
try {
  globalThis.fetch = async url => {
    if (String(url).startsWith(base)) return Response.redirect('http://127.0.0.1/');
    const p = new URL(url).searchParams;
    calls.push(p);
    return Response.json({ code: 1, class: [{ type_id: 3, type_name: '分类' }],
      list: Array(p.get('pg') === '2' ? 20 : 1).fill(row),
      page: p.get('pg') || '1', total: '41', limit: '20', pagecount: '3' });
  };
  assert.equal((await api.getCategories())[1].id, '3');
  const list = await api.list({ q: '示例 & +', page: 2, category: '3' });
  assert.deepEqual(Object.fromEntries(calls.at(-1)), { ac: 'detail', wd: '示例 & +', pg: '2', t: '3' });
  assert.deepEqual([list.page, list.size, list.pagecount, list.total], [2, 20, 3, 41]);
  assert.equal(list.items[0].id, '42');
  assert.equal((await api.detail('42')).episodes.length, 3);
  assert.equal(calls.at(-1).get('ids'), '42');
  assert.equal((await api.play('42')).url, base + '1.m3u8');
  assert.equal((await api.play('42', '2')).url, base + '2.m3u8?x=$a');
  assert.equal((await api.play('42', '3')).url, base + '3.m3u8');
  await assert.rejects(api.play('42', '4'));
  assert.equal(calls.length, 3);
  const short = await api.list({ q: 'short' });
  assert.deepEqual([short.total, short.pagecount], [1, 1]);
  assert.equal(await api.detail('7'), null);
  assert.equal((await manager.proxyMedia(channel, base + 'a', '')).status, 403);
  assert.equal((await api.health()).ok, true);
  console.log('[PASS] MacCMS categories, search, pagination, cache, episodes, sources and proxy redirects');
} finally {
  globalThis.fetch = original;
}
