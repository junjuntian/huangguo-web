#!/usr/bin/env node
// hkdoll 玩偶聚合适配器单元测试

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  xorHex,
  decodePageParams,
  decodeEmbedToken,
  parseCards,
  parseCategories,
  parsePageCount,
  isPrivateOrUnsafeUrl,
  createHkdollAdapter
} from '../server/channels/adapters/hkdoll.mjs';

function encodeXorHex(str, key) {
  let hex = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i) ^ key.charCodeAt(i % key.length);
    hex += code.toString(16).padStart(2, '0');
  }
  return hex;
}

// 1. 双层 XOR 解密往返测试
const pageKey = '0123456789abcdef0123456789abcdef';
const tail = '9876543210';
const md5 = crypto.createHash('md5').update(tail).digest('hex');
const tokenKey = md5.slice(8, 24).split('').reverse().join('');
const streamUrl = 'https://cdn.example.org/2025/video/index.m3u8';
const token = encodeXorHex(JSON.stringify({ stream: streamUrl }), tokenKey) + tail;
const embedUrl = `https://player.example.org/embed?token=${token}`;
const pageParam = encodeXorHex(JSON.stringify({ player: { embedUrl } }), pageKey) + pageKey;

assert.equal(xorHex('00', 'a'), 'a');
assert.equal(decodePageParams(pageParam).player.embedUrl, embedUrl);
assert.equal(decodeEmbedToken(embedUrl), streamUrl);

// 2. SSRF/私网检测
assert.equal(isPrivateOrUnsafeUrl('http://127.0.0.1:8787/x.m3u8'), true);
assert.equal(isPrivateOrUnsafeUrl('https://localhost/x.m3u8'), true);
assert.equal(isPrivateOrUnsafeUrl('https://10.0.0.1/x.m3u8'), true);
assert.equal(isPrivateOrUnsafeUrl('https://192.168.1.1/x.m3u8'), true);
assert.equal(isPrivateOrUnsafeUrl('https://user:pass@cdn.example.org/x.m3u8'), true);
assert.equal(isPrivateOrUnsafeUrl('https://cdn.example.org/x.m3u8'), false);

// 3. 卡片解析（含 data-src 懒加载、过滤占位图、过滤男同关键词）
const html = `
<div class="scrollbar">
  <a href="https://hongkongdollvideo.com/latest/">最新</a>
  <a href="https://laoshiji.net">广告外链</a>
  <a href="https://hongkongdollvideo.com/麻豆传媒映画/">麻豆传媒映画</a>
  <a href="https://hongkongdollvideo.com/糖心Vlog/">糖心Vlog</a>
  <a href="/亚洲成人视频/">亚洲成人视频</a>
</div>
<div class="video-item">
  <div class="thumb">
    <a href="https://hongkongdollvideo.com/video/abc123def456.html" title="MDX0123 高颜值露脸女神">
      <img src="data:image/png;base64,iVBORw0KGgo=" data-src="/uploads/2025/cover1.webp">
      <div class="duration">39:34</div>
    </a>
  </div>
  <div class="video-info"><a class="video-title" href="https://hongkongdollvideo.com/video/abc123def456.html" title="MDX0123 高颜值露脸女神">MDX0123 高颜值露脸女神</a></div>
</div>
<div class="video-item">
  <div class="thumb">
    <a href="/video/gay999.html" title="男同体育生男友调教">
      <img src="https://hongkongdollvideo.com/uploads/g.jpg">
      <div class="duration">10:00</div>
    </a>
  </div>
</div>
<a href="/latest/12.html">12</a>
`;

const cards = parseCards(html, 'https://hongkongdollvideo.com');
assert.equal(cards.length, 1, '应解析出 1 条正常视频并过滤男同条目');
assert.equal(cards[0].id, 'abc123def456');
assert.equal(cards[0].cover, 'https://hongkongdollvideo.com/uploads/2025/cover1.webp');
assert.equal(cards[0].durationSec, 39 * 60 + 34);

const cats = parseCategories(html, 'https://hongkongdollvideo.com');
assert.deepEqual(cats.map((c) => c.id), ['all', '麻豆传媒映画', '糖心Vlog']);
assert.equal(parsePageCount(html, 1, 1), 12);

// 4. Adapter 初始化仅允许 HTTPS
assert.throws(() => createHkdollAdapter({ site: 'http://hongkongdollvideo.com' }));

// 5. Mock fetch 端到端测试 list / detail / play
const origFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const s = String(url);
  if (s.includes('/video/abc123def456.html')) {
    return new Response(`<h1>MDX0123 高颜值露脸女神</h1><a href="/tag/a/">露脸</a><script>var __PAGE__PARAMS__="${pageParam}";</script>`, { status: 200 });
  }
  return new Response(html, { status: 200 });
};
try {
  const adapter = createHkdollAdapter({ site: 'https://hongkongdollvideo.com' });
  const lst = await adapter.list({ page: 1 });
  assert.equal(lst.items.length, 1);
  const det = await adapter.detail('abc123def456');
  assert.equal(det.title, 'MDX0123 高颜值露脸女神');
  assert.deepEqual(det.tags, ['露脸']);
  const playRes = await adapter.play('abc123def456');
  assert.equal(playRes.url, streamUrl);
  assert.equal(playRes.preferProxy, false);
  assert.equal(adapter.isIssuedMediaHost('cdn.example.org'), true, 'play 签发域名应进入短期白名单');
  assert.equal(adapter.isIssuedMediaHost('unissued.example.org'), false, '未签发域名应返回 false');
  adapter.rememberMediaHost('https://127.0.0.1/bad.m3u8');
  assert.equal(adapter.isIssuedMediaHost('127.0.0.1'), false, '私网域名绝不能进入白名单');
} finally {
  globalThis.fetch = origFetch;
}

console.log('[PASS] hkdoll 适配器（双层 XOR / SSRF / 卡片与分类解析 / 男同过滤 / 端到端 Mock）');
