#!/usr/bin/env node
// 橙果短剧适配器自动化测试（mock fetch，不依赖外网可用性）

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createChannelManager } from '../server/channels/manager.mjs';
import { createChengguoAdapter } from '../server/channels/adapters/chengguo.mjs';

const KEY = Buffer.from('2acf7e91e9864673', 'utf8');
const IV = Buffer.from('1c29882d3ddfcfd6', 'utf8');
const SIGN_KEY = '5589d41f92a597d016b037ac37db243d';

function enc(obj) {
  const c = crypto.createCipheriv('aes-128-cbc', KEY, IV);
  return Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]).toString('base64');
}

function expectedSign(params) {
  const entries = {};
  for (const [k, v] of params.entries()) entries[k] = v;
  const parts = Object.keys(entries)
    .filter((k) => k !== 'sign' && k !== '_ver' && entries[k] != null)
    .sort()
    .map((k) => `${k}=${k === 'data' ? String(entries[k]).replace(/ /g, '+') : entries[k]}`);
  const sha = crypto.createHash('sha256').update(parts.join('&') + SIGN_KEY).digest('hex');
  return crypto.createHash('md5').update(sha).digest('hex');
}

const config = {
  id: 'chengguo',
  name: '橙果短剧',
  adapter: 'chengguo-api',
  siteUrl: 'https://chengguodj.example',
  apiUrl: 'https://api2.chengguodj.example',
  plainPicHost: 'imgpublic.example.live',
  allowedMediaHosts: ['imgpublic.example.live', 'hls.example.cn'],
  proxyCover: true,
  proxyMedia: false,
  cacheTtlSec: 120
};

// 测试校验规则：非 HTTPS 或空媒体白名单应拒绝
assert.throws(() => createChengguoAdapter({ ...config, apiUrl: 'http://api2.chengguodj.example' }));
assert.throws(() => createChengguoAdapter({ ...config, allowedMediaHosts: [] }));

const manager = createChannelManager({
  CUSTOM_CHANNELS_JSON: JSON.stringify({
    channels: [
      config,
      {
        id: 'agg-demo',
        name: '聚合示例',
        adapter: 'aggregate',
        sources: ['chengguo']
      },
      {
        id: 'second-static',
        name: '静态源',
        adapter: 'static-json',
        inlineItems: [['s1', '测试片', '作者', ['标签'], '01:00', '描述']]
      }
    ]
  })
});

// 验证严格按配置原始顺序返回（即使 aggregate 在基础源之前）
assert.deepEqual(manager.listChannels().map((c) => c.id), ['chengguo', 'agg-demo', 'second-static']);

const ch = manager.getChannel('chengguo');
const api = ch.adapter;
const originalFetch = globalThis.fetch;
const apiCalls = [];
let playAttempts = 0;

try {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.hostname === 'imgpublic.example.live') {
      return Response.redirect('http://127.0.0.1/secret');
    }

    const ct = (init.headers && init.headers['Content-Type']) || '';
    if (ct.includes('application/x-www-form-urlencoded')) {
      const form = new URLSearchParams(String(init.body || ''));
      assert.equal(form.get('sign'), expectedSign(form), '签名必须与协议算法一致');
      assert.equal(form.get('_ver'), 'v0');
    } else if (u.pathname.includes('/episodes/')) {
      assert.equal(ct, 'application/json');
    }

    apiCalls.push(u.pathname + u.search);

    if (u.pathname === '/api/v1/home') {
      return Response.json({
        data: enc({
          success: true,
          data: {
            hot: { items: [{ slug: 'hot-1', title: '热播一', cover: { url: 'https://pic.ljsjlr.cn/a.png', encrypted: true }, channel: { name: '橙果原创' } }] },
            featured: { items: [{ slug: 'feat-1', title: '推荐一', cover: { url: 'https://pic.gyezbp.cn/b.png', encrypted: true }, total_episode_count: 10 }] },
            freshest: { items: [{ slug: 'fresh-1', title: '最新一', cover: 'https://pic.mmgbaa.cn/c.png' }] },
            channel_sections: [
              { code: 'yuanchuang', name: '橙果原创', items: [] },
              { code: 'aiduanju', name: 'AI短剧', items: [] }
            ]
          }
        })
      });
    }

    if (u.pathname === '/api/v1/dramas') {
      const pg = Number(u.searchParams.get('page') || 1);
      return Response.json({
        data: enc({
          success: true,
          data: {
            items: [
              {
                slug: `d-${pg}`,
                title: `短剧第${pg}页`,
                cover: { url: `https://pic.ljsjlr.cn/${pg}.png`, encrypted: true },
                channel: { name: 'AI短剧' },
                total_episode_count: 5,
                tags: [{ name: '都市' }],
                intro: '她与男同事并肩工作'
              },
              {
                slug: `bl-${pg}`,
                title: `应被过滤样本${pg}`,
                cover: { url: `https://pic.ljsjlr.cn/bl-${pg}.png`, encrypted: true },
                tags: [{ name: '天菜男同' }],
                intro: ''
              }
            ],
            pagination: { page: pg, page_size: 30, total: 60, total_pages: 2 }
          }
        })
      });
    }

    if (u.pathname === '/api/v1/channels/yuanchuang') {
      const pg = Number(u.searchParams.get('page') || 1);
      if (pg > 1) return new Response('not found', { status: 404 });
      return Response.json({
        data: enc({
          success: true,
          data: {
            items: [{ slug: 'yc-1', title: '原创一', cover: { url: 'https://pic.ljsjlr.cn/yc.png', encrypted: true } }],
            pagination: { page: 1, page_size: 30, total: 1, total_pages: 1 }
          }
        })
      });
    }

    if (u.pathname === '/api/v1/search') {
      const pg = Number(u.searchParams.get('page') || 1);
      if (pg > 2) return new Response('not found', { status: 404 });
      return Response.json({
        data: enc({
          success: true,
          data: {
            items: [{ slug: `s-${pg}`, title: `搜索结果${pg}`, cover: { url: 'https://alternate.example.org/s.png?v=2' } }],
            pagination: { page: pg, dramas_page_size: 30, dramas_has_more: pg === 1 }
          }
        })
      });
    }

    if (u.pathname === '/api/v1/dramas/bl-1') {
      return Response.json({
        data: enc({
          success: true,
          data: {
            slug: 'bl-1',
            title: '应被过滤样本1',
            tags: [{ name: '天菜男同' }],
            episodes: [{ number: 1, title: '第1集' }]
          }
        })
      });
    }

    if (u.pathname === '/api/v1/dramas/d-1') {
      return Response.json({
        data: enc({
          success: true,
          data: {
            slug: 'd-1',
            title: '短剧第1页',
            intro: '详细简介',
            cover: { url: 'https://pic.ljsjlr.cn/1.png', encrypted: true },
            channel: { name: 'AI短剧' },
            tags: [{ name: '都市' }],
            total_episode_count: 2,
            episodes: [
              { number: 1, title: '第1集', duration_seconds: 120 },
              { number: 2, title: '第2集', duration_seconds: 135 }
            ],
            related: [{ slug: 'rel-1', title: '相关推荐', cover: { url: 'https://pic.ljsjlr.cn/r.png', encrypted: true } }]
          }
        })
      });
    }

    if (u.pathname === '/api/v1/dramas/d-1/episodes/1') {
      playAttempts += 1;
      if (playAttempts === 1) return new Response('service unavailable', { status: 503 });
      return Response.json({
        data: enc({
          success: true,
          data: {
            media: {
              source_url: 'https://hls.example.cn/v/main.m3u8',
              h265_url: 'https://hls.example.cn/v/hevc.m3u8',
              format: 'hls'
            }
          }
        })
      });
    }

    return new Response('unexpected: ' + u.pathname, { status: 500 });
  };

  // 1. 动态分类（含全部/推荐/最新）
  const cats = await api.getCategories();
  assert.deepEqual(cats.map((c) => c.id), ['all', 'featured', 'freshest', 'yuanchuang', 'aiduanju']);

  // 2. 首页推荐与最新（封面替换为明文域名）
  const feat = await api.list({ category: 'featured' });
  assert.equal(feat.items.length, 2);
  assert.equal(feat.items[0].cover, 'https://imgpublic.example.live/b.png');
  const fresh = await api.list({ category: 'freshest' });
  assert.equal(fresh.items[0].cover, 'https://imgpublic.example.live/c.png');

  // 3. 分类列表、第二页、过滤拦截与越界 404 处理
  const p1 = await api.list({ category: 'all', page: 1 });
  assert.equal(p1.total, 60);
  assert.equal(p1.pagecount, 2);
  assert.equal(p1.items.length, 1, '天菜男同条目必须被过滤，含男同事的正常剧必须保留');
  assert.equal(p1.items[0].id, 'd-1');
  const blockedDet = await api.detail('bl-1');
  assert.equal(blockedDet, null, '直访被过滤条目的详情应返回 null');
  const p2 = await api.list({ category: 'all', page: 2 });
  assert.equal(p2.items[0].id, 'd-2');
  const ycOver = await api.list({ category: 'yuanchuang', page: 2 });
  assert.deepEqual(ycOver.items, []);

  // 4. 关键词搜索与 dramas_has_more 分页
  const s1 = await api.list({ q: '总裁', page: 1 });
  assert.equal(s1.pagecount, 2);
  assert.equal(s1.items[0].cover, 'https://imgpublic.example.live/s.png?v=2');
  const s2 = await api.list({ q: '总裁', page: 2 });
  assert.equal(s2.pagecount, 2);
  const s3 = await api.list({ q: '总裁', page: 3 });
  assert.deepEqual(s3.items, []);

  // 5. 缓存命中（再次读取 /api/v1/dramas?page=1 不增加请求次数）
  const beforeCount = apiCalls.length;
  await api.list({ category: 'all', page: 1 });
  assert.equal(apiCalls.length, beforeCount, '缓存期内不应重复请求上游');

  // 6. 详情、剧集与相关推荐
  const det = await api.detail('d-1');
  assert.equal(det.episodes.length, 2);
  assert.equal(det.episodes[0].ep, '1');
  assert.equal(det.related.length, 1);
  assert.equal(det.related[0].cover, 'https://imgpublic.example.live/r.png');

  // 7. 播放双线路 + 503 自动重试
  const playH264 = await api.play('d-1', '1');
  assert.equal(playAttempts, 2, '遇 503 应重试一次');
  assert.equal(playH264.activeSource, 'h264');
  assert.equal(playH264.url, 'https://hls.example.cn/v/main.m3u8');
  assert.equal(playH264.lines.length, 2);

  const playHevc = await api.play('d-1', '1', 'h265');
  assert.equal(playHevc.activeSource, 'h265');
  assert.equal(playHevc.url, 'https://hls.example.cn/v/hevc.m3u8');

  // 8. SSRF 重定向拦截
  const ssrf = await manager.proxyMedia(ch, 'https://imgpublic.example.live/x.png', 'https://hg.tiantianebmy.top');
  assert.equal(ssrf.status, 403);

  // 9. 健康检查
  const h = await api.health();
  assert.equal(h.ok, true);
  assert.equal(h.count, 60);

  console.log('[PASS] Chengguo adapter: crypto/sign, dynamic categories, home/search/pagination, plain covers, cache, detail, H.264/HEVC lines, 503 retry, SSRF and health');
} finally {
  globalThis.fetch = originalFetch;
}
