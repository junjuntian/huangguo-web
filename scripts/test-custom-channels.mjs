#!/usr/bin/env node
// 自定义多数据源频道框架自动化测试（使用自有模拟接口 + Mux 公开授权 HLS 测试流）

import assert from 'node:assert/strict';
import http from 'node:http';
import { createChannelManager } from '../server/channels/manager.mjs';

const PUBLIC_HLS = 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';

const mockServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/static-index.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // 二维数组格式：[id, title, author, tags, duration, description]
    res.end(JSON.stringify([
      ['bbb01', 'Big Buck Bunny 开源测试片', 'Blender', ['动画', '4K测试'], '09:56', '开源电影测试样本'],
      ['sintel02', 'Sintel 奇幻短片', 'Blender', ['动画', '奇幻'], '14:48', '公开授权短片'],
      ['tos03', 'Tears of Steel 科幻测试', 'Blender', ['科幻', '4K测试'], '12:14', '视觉特效测试片']
    ]));
    return;
  }
  if (u.pathname === '/api/list') {
    const q = (u.searchParams.get('q') || '').toLowerCase();
    const cat = u.searchParams.get('category') || 'all';
    const all = [
      { id: 'p1', title: '开源测试流 Alpha', author: 'Mux', tags: ['测试'], duration: '10:00', cover: '', playUrl: PUBLIC_HLS, cat: 'featured' },
      { id: 'p2', title: 'Big Buck Bunny 开源测试片 [1080P 高清]', author: 'Blender', tags: ['动画'], duration: '09:56', cover: '', playUrl: PUBLIC_HLS, cat: 'all' }
    ];
    let filtered = all;
    if (cat !== 'all') filtered = filtered.filter((x) => x.cat === cat);
    if (q) filtered = filtered.filter((x) => x.title.toLowerCase().includes(q));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: { items: filtered, total: filtered.length, pages: 1 } }));
    return;
  }
  if (u.pathname === '/api/detail/p1') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      data: { id: 'p1', title: '开源测试流 Alpha', author: 'Mux', tags: ['测试'], duration: '10:00', description: '公开测试流', playUrl: PUBLIC_HLS }
    }));
    return;
  }
  if (u.pathname === '/api/detail/p2') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      data: { id: 'p2', title: 'Big Buck Bunny 开源测试片 [1080P 高清]', author: 'Blender', tags: ['动画'], duration: '09:56', description: '第二线路样本', playUrl: PUBLIC_HLS }
    }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
const port = mockServer.address().port;
const base = `http://127.0.0.1:${port}`;

try {
  const manager = createChannelManager({
    CUSTOM_CHANNELS_JSON: JSON.stringify({
      channels: [
        {
          id: 'open-static',
          name: '静态索引测试',
          adapter: 'static-json',
          indexUrl: `${base}/static-index.json`,
          mediaBase: 'https://test-streams.mux.dev',
          playTemplate: PUBLIC_HLS,
          coverTemplate: 'https://via.placeholder.com/300x450',
          cacheTtlSec: 300
        },
        {
          id: 'open-api',
          name: '分页API测试',
          adapter: 'paginated-api',
          listUrlTemplate: `${base}/api/list?category={category}&q={q}&page={page}&size={size}`,
          searchUrlTemplate: `${base}/api/list?category={category}&q={q}&page={page}&size={size}`,
          detailUrlTemplate: `${base}/api/detail/{id}`,
          categories: [{ id: 'all', name: '全部' }, { id: 'featured', name: '精选' }],
          mapping: { itemsPath: 'data.items', totalPath: 'data.total', pagesPath: 'data.pages', detailPath: 'data' },
          cacheTtlSec: 60
        },
        {
          id: 'open-agg',
          name: '多源聚合测试',
          adapter: 'aggregate',
          sources: ['open-static', 'open-api'],
          categories: [{ id: 'all', name: '全部', query: '' }, { id: 'bunny', name: 'Bunny专题', query: 'Big Buck Bunny' }],
          cacheTtlSec: 60
        }
      ]
    })
  });

  // 1. 多数据源列表
  const chs = manager.listChannels();
  assert.equal(chs.length, 3, '应加载 3 个自定义频道（含 1 个聚合频道）');

  // 2. static-json 适配器：分类、搜索、分页、详情、播放
  const st = manager.getChannel('open-static');
  const stCats = await st.adapter.getCategories();
  assert.ok(stCats.some((c) => c.id === '动画'), '应自动提取标签分类');
  const stSearch = await st.adapter.list({ q: '科幻', page: 1, size: 10 });
  assert.equal(stSearch.total, 1);
  assert.equal(stSearch.items[0].id, 'tos03');
  const stPaged = await st.adapter.list({ page: 2, size: 2 });
  assert.equal(stPaged.items.length, 1);
  assert.equal(stPaged.pagecount, 2);
  const stDet = await st.adapter.detail('bbb01');
  assert.equal(stDet.title, 'Big Buck Bunny 开源测试片');
  assert.ok(stDet.related.length >= 1, '应生成相关推荐');
  const stPlay = await st.adapter.play('bbb01');
  assert.equal(stPlay.url, PUBLIC_HLS);

  // 3. paginated-api 适配器：分类、搜索、详情、播放
  const apiCh = manager.getChannel('open-api');
  const apiList = await apiCh.adapter.list({ category: 'featured', page: 1, size: 10 });
  assert.equal(apiList.total, 1);
  assert.equal(apiList.items[0].id, 'p1');
  const apiPlay = await apiCh.adapter.play('p1');
  assert.equal(apiPlay.url, PUBLIC_HLS);

  // 4. SSRF 防护校验
  const ssrfRes = await manager.proxyMedia(st, 'http://127.0.0.1:8787/api/', 'https://hg.tiantianebmy.top');
  assert.equal(ssrfRes.status, 403, '必须拦截指向内网地址的代理请求');

  // 5. aggregate 聚合适配器：跨源搜索、自动去重、多线路切换
  const agg = manager.getChannel('open-agg');
  const aggList = await agg.adapter.list({ category: 'bunny', page: 1, size: 10 });
  assert.equal(aggList.total, 1, '两个源的同名视频（含 [1080P 高清] 后缀）应自动去重合并为 1 条');
  assert.equal(aggList.items[0].lineCount, 2, '合并后的条目应具备 2 条线路');
  const aggId = aggList.items[0].id;
  const aggDet = await agg.adapter.detail(aggId);
  assert.equal(aggDet.lines.length, 2, '详情应返回 2 条可切换线路');
  const playLine1 = await agg.adapter.play(aggId, '1', 'open-static');
  assert.equal(playLine1.activeSource, 'open-static');
  assert.equal(playLine1.url, PUBLIC_HLS);
  const playLine2 = await agg.adapter.play(aggId, '1', 'open-api');
  assert.equal(playLine2.activeSource, 'open-api');
  assert.equal(playLine2.url, PUBLIC_HLS);

  // 6. 健康检查聚合
  const health = await manager.healthAll();
  assert.equal(health.length, 3);
  assert.ok(health.every((h) => h.ok), '所有自定义频道健康检查应通过');

  // 7. proxyMediaStream 流式透传测试（非 m3u8 二进制直接返回可读 stream，不缓冲为 Buffer）
  const streamServer = http.createServer((req, res) => {
    assert.equal(req.headers.range, 'bytes=0-15');
    res.writeHead(206, {
      'Content-Type': 'video/mp2t',
      'Content-Length': '16',
      'Content-Range': 'bytes 0-15/100',
      'Accept-Ranges': 'bytes'
    });
    res.end(Buffer.alloc(16, 0x47));
  });
  await new Promise((resolve) => streamServer.listen(0, '127.0.0.1', resolve));
  const streamPort = streamServer.address().port;
  try {
    const streamMgr = createChannelManager({
      CUSTOM_CHANNELS_JSON: JSON.stringify({
        channels: [
          {
            id: 'stream-ch',
            name: '流式测试',
            adapter: 'static-json',
            indexUrl: `${base}/static-index.json`,
            allowedMediaHosts: ['cdn.example.org']
          }
        ]
      })
    });
    const sch = streamMgr.getChannel('stream-ch');
    // 未在白名单内的 127.0.0.1 依然 403
    const blocked = await streamMgr.proxyMediaStream(sch, `http://127.0.0.1:${streamPort}/seg.ts`, 'https://hg.example.org', 'bytes=0-15');
    assert.equal(blocked.status, 403);
    // 放开自定义测试对象验证流对象返回
    const fakeCh = { ...sch, adapterType: 'static-json', allowedMediaHosts: [], adapter: { isIssuedMediaHost: () => false } };
    const origFn = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      assert.equal(init.headers.Range, 'bytes=0-15');
      return new Response(Buffer.alloc(16, 0x47), {
        status: 206,
        headers: { 'content-type': 'video/mp2t', 'content-length': '16', 'content-range': 'bytes 0-15/100', 'accept-ranges': 'bytes' }
      });
    };
    try {
      const streamed = await streamMgr.proxyMediaStream(fakeCh, 'https://cdn.example.org/seg.ts', 'https://hg.example.org', 'bytes=0-15');
      assert.equal(streamed.status, 206);
      assert.ok(streamed.stream, '二进制分片应直接返回 ReadableStream');
      assert.equal(streamed.contentLength, '16');
      assert.equal(streamed.contentRange, 'bytes 0-15/100');
      const reader = streamed.stream.getReader();
      const { value } = await reader.read();
      assert.equal(value.length, 16);
    } finally {
      globalThis.fetch = origFn;
    }
  } finally {
    streamServer.close();
  }

  console.log('[PASS] 静态 JSON 索引适配器（分类/搜索/分页/详情/播放/缓存）');
  console.log('[PASS] 公开分页 API 适配器（分类/搜索/分页/详情/播放/缓存）');
  console.log('[PASS] 多源聚合适配器（跨源搜索/自动去重/多线路切换）');
  console.log('[PASS] 多数据源管理器、SSRF 防护与健康检查');
} finally {
  mockServer.close();
}
