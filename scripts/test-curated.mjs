#!/usr/bin/env node
// 真人精选仓库（curatedStore）、curated 适配器、navGroup 与 allowPublicProbe 自动化测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  createCuratedStore,
  extractVideoIdentity,
  normalizeStudioName,
  isNonRealOrBlocked,
  computeRuleScore,
  effectiveScore
} from '../server/channels/curatedStore.mjs';
import { createChannelManager } from '../server/channels/manager.mjs';
import { createQuality } from '../server/channels/quality.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-curated-test-'));
const curatedFile = path.join(tmpDir, 'curated.json');
const framesDir = path.join(tmpDir, 'frames');

try {
  // 1. 番号识别、厂牌归一化与非真人/男同过滤
  assert.equal(extractVideoIdentity('MDX-0123 性感在线女荷官').code, 'MDX0123');
  assert.equal(extractVideoIdentity('HSODA_062 温泉旅馆').code, 'HSODA062');
  assert.equal(normalizeStudioName('麻豆传媒映画', '任意标题'), '麻豆传媒');
  assert.equal(normalizeStudioName('蜜桃影像传媒', '任意标题'), '蜜桃传媒');
  assert.equal(normalizeStudioName('玩偶聚合', 'MDX-0123 女荷官'), '麻豆传媒');
  assert.equal(isNonRealOrBlocked('AI短剧《神瞳觉醒》'), true);
  assert.equal(isNonRealOrBlocked('糖心咖啡馆 第02集', ['巨乳', '糖心短剧'], '', { author: '糖心AI创意短剧' }), true);
  assert.equal(isNonRealOrBlocked('普通标题', ['糖心短剧']), true);
  assert.equal(isNonRealOrBlocked('普通标题', [], '', { actor: 'AI创意工坊' }), true);
  assert.equal(isNonRealOrBlocked('Deepfake 换脸测试'), true);
  assert.equal(isNonRealOrBlocked('虚拟数字人主播'), true);
  assert.equal(isNonRealOrBlocked('男同体育生'), true);
  assert.equal(isNonRealOrBlocked('极品高颜值露脸模特 1080P'), false);
  assert.equal(isNonRealOrBlocked('EdMosaic 健身教练与女神', ['国产传媒']), false);
  assert.equal(isNonRealOrBlocked('Nana_taipei 女王', ['女神'], '', { actor: 'Nana_taipei' }), false);
  assert.equal(isNonRealOrBlocked('RealThaiSolo 圣诞节', ['mini传媒']), false);
  assert.equal(isNonRealOrBlocked('18线短剧演员下海实拍', ['探花'], '', { actor: '猫先生' }), false);

  // 2. 规则评分权重：颜值露脸清晰 > 身材好清晰 > 戴口罩/偷拍
  const faceScore = computeRuleScore({ title: '麻豆 高颜值露脸女神 中字', pixels: 1080 });
  const bodyScore = computeRuleScore({ title: '极品身材大长腿黑丝', pixels: 720 });
  const maskScore = computeRuleScore({ title: '全程口罩不露脸偷拍', pixels: 720 });
  assert.ok(faceScore > bodyScore, `颜值露脸(${faceScore})应高于纯身材(${bodyScore})`);
  assert.ok(bodyScore > maskScore, `身材(${bodyScore})应高于口罩偷拍(${maskScore})`);

  // 3. 创建仓库测试去重、多线路合并、排序、演员规则、视觉导入
  const store = createCuratedStore({ filePath: curatedFile, framesDir });
  const r1 = store.upsertProbedItem({
    channelId: 'hkdoll',
    channelName: '玩偶聚合',
    itemId: 'v1',
    title: 'MDX-0123 高颜值露脸女神',
    actor: '仙儿嫒',
    pixels: 720,
    speed: 3000,
    durationSec: 1200,
    hashes: ['11'.repeat(32), 'aa'.repeat(32)]
  });
  assert.equal(r1.merged, false);

  const r2 = store.upsertProbedItem({
    channelId: 'tangxin',
    channelName: '糖心Vlog',
    itemId: 't1',
    title: 'MDX0123 性感女神完整版',
    pixels: 1080,
    speed: 6000,
    durationSec: 1200,
    hashes: ['22'.repeat(32), 'bb'.repeat(32)]
  });
  assert.equal(r2.merged, true, '相同番号应自动合并为同一条记录');
  assert.equal(r2.item.lines.length, 2, '合并后应具备 2 条线路');
  assert.equal(r2.item.pixels, 1080, '合并后应取最高分辨率');

  const bodyItem = store.upsertProbedItem({
    channelId: 'hkdoll',
    channelName: '玩偶聚合',
    itemId: 'v2',
    title: '极品身材黑丝女神',
    pixels: 1080,
    speed: 4000,
    durationSec: 900
  }).item;

  const pinItem = store.upsertProbedItem({
    channelId: 'hkdoll',
    channelName: '玩偶聚合',
    itemId: 'v3',
    title: '普通清晰视频',
    pixels: 720,
    speed: 2000,
    durationSec: 600
  }).item;

  store.reviewItem(r1.item.id, { tier: 'S' });
  store.reviewItem(bodyItem.id, { tier: 'A' });
  store.reviewItem(pinItem.id, { tier: 'B', pinned: true });

  const pub = store.listPublic({ category: 'all' });
  assert.deepEqual(pub.items.map((x) => x.id), [pinItem.id, r1.item.id, bodyItem.id], '排序应满足 置顶 > S级 > A级');

  // 演员拉黑自动剔除
  store.updateActorRule({ actor: '仙儿嫒', action: 'block' });
  assert.ok(!store.listPublic({ category: 'all' }).items.some((x) => x.id === r1.item.id), '拉黑演员后应从公开列表剔除');
  store.updateActorRule({ actor: '仙儿嫒', action: 'clear' });
  assert.ok(store.listPublic({ category: 'all' }).items.some((x) => x.id === r1.item.id));

  // 视觉打分导入不覆盖已人工标定条目，但可自动给待审条目分 S/A/B/rejected
  const pendingItem = store.upsertProbedItem({
    channelId: 'hkdoll',
    channelName: '玩偶聚合',
    itemId: 'v4',
    title: '待审S级',
    pixels: 1080,
    durationSec: 800
  }).item;
  const pendingA = store.upsertProbedItem({
    channelId: 'hkdoll',
    channelName: '玩偶聚合',
    itemId: 'v5',
    title: '待审A级',
    pixels: 720,
    durationSec: 800
  }).item;
  const pendingB = store.upsertProbedItem({
    channelId: 'hkdoll',
    channelName: '玩偶聚合',
    itemId: 'v6',
    title: '待审B级',
    pixels: 720,
    durationSec: 800
  }).item;
  const pendingRej = store.upsertProbedItem({
    channelId: 'hkdoll',
    channelName: '玩偶聚合',
    itemId: 'v7',
    title: '待审淘汰',
    pixels: 720,
    durationSec: 800
  }).item;
  const imp = store.importVisionScores([
    { id: r1.item.id, faceVisible: false, faceScore: 2, bodyScore: 2, sharpnessScore: 5 },
    { id: pendingItem.id, isRealPerson: true, faceVisible: true, faceScore: 9, bodyScore: 8, sharpnessScore: 9, model: 'test' },
    { id: pendingA.id, isRealPerson: true, faceVisible: false, faceScore: 3, bodyScore: 8, sharpnessScore: 7, model: 'test' },
    { id: pendingB.id, isRealPerson: true, faceVisible: true, faceScore: 6, bodyScore: 6, sharpnessScore: 6, model: 'test' },
    { id: pendingRej.id, isRealPerson: true, faceVisible: false, faceScore: 2, bodyScore: 4, sharpnessScore: 5, model: 'test' }
  ]);
  assert.equal(imp.updated, 4);
  assert.equal(imp.skipped, 1);
  assert.equal(store.findById(pendingItem.id).tier, 'S');
  assert.equal(store.findById(pendingA.id).tier, 'A');
  assert.equal(store.findById(pendingB.id).tier, 'B');
  assert.equal(store.findById(pendingRej.id).tier, 'rejected');
  assert.ok(effectiveScore(store.findById(pendingItem.id)) > effectiveScore(bodyItem));

  // 3b. 存量非真人 AI 短剧自动清理与防误杀、视觉导入不翻回测试
  const aiCuratedFile = path.join(tmpDir, 'curated-ai.json');
  fs.writeFileSync(aiCuratedFile, JSON.stringify({
    version: 1,
    actorRules: { boosted: [], blocked: [] },
    items: [
      {
        id: 'cur_ai_1',
        title: '糖心咖啡馆 第02集',
        actor: '糖心AI创意短剧',
        studio: '糖心Vlog',
        tags: ['巨乳', '糖心短剧'],
        pixels: 1080,
        durationSec: 194,
        tier: 'S',
        lines: [{ channelId: 'tangxin', channelName: '糖心Vlog', itemId: 'ai1', pixels: 1080, alive: true }]
      },
      {
        id: 'cur_real_1',
        title: '18线短剧演员下海实拍',
        actor: '猫先生',
        studio: '糖心Vlog',
        tags: ['探花'],
        pixels: 1080,
        durationSec: 1156,
        tier: 'B',
        lines: [{ channelId: 'tangxin', channelName: '糖心Vlog', itemId: 'r1', pixels: 1080, alive: true }]
      }
    ]
  }));
  const aiStore = createCuratedStore({ filePath: aiCuratedFile, framesDir });
  assert.equal(aiStore.findById('cur_ai_1').tier, 'rejected', '加载时应自动将存量 AI 短剧标为 rejected');
  assert.equal(aiStore.findById('cur_real_1').tier, 'B', '真人短剧演员视频不得误杀');
  const aiPubIds = aiStore.listPublic({ category: 'all' }).items.map((x) => x.id);
  assert.ok(!aiPubIds.includes('cur_ai_1'), '公开列表不得包含 AI 短剧');
  assert.ok(aiPubIds.includes('cur_real_1'), '公开列表应保留真人视频');
  aiStore.importVisionScores([
    { id: 'cur_ai_1', isRealPerson: true, faceVisible: true, faceScore: 9, bodyScore: 9, sharpnessScore: 9, model: 'test' }
  ]);
  assert.equal(aiStore.findById('cur_ai_1').tier, 'rejected', '视觉导入不得将 AI 短剧翻回非 rejected');

  // 3c. 翻页扩容越过旧 12 页上限 + droppedKeys 持久化不重复探测测试
  const scanFile = path.join(tmpDir, 'curated-scan.json');
  const probedIds = [];
  const mockChannel = {
    id: 'md91',
    name: '91MD',
    adapterType: 'maccms-api',
    adapter: {
      list: async ({ page }) => {
        if (page <= 12) {
          return { page, pagecount: 14, items: [{ id: `old_${page}`, title: `旧视频 第${page}号`, tags: [] }] };
        }
        if (page === 13) {
          return {
            page,
            pagecount: 14,
            items: [
              { id: 'low_1', title: '低清测试样本 480P', tags: [] },
              { id: 'dead_1', title: '死链测试样本', tags: [] }
            ]
          };
        }
        if (page === 14) {
          return { page, pagecount: 14, items: [{ id: 'good_14', title: '高颜值露脸 1080P 第14页', tags: [] }] };
        }
        return { page, pagecount: 14, items: [] };
      },
      play: async (id) => {
        probedIds.push(id);
        if (id === 'dead_1') throw new Error('dead');
        return { url: `https://example.org/${id}.m3u8` };
      }
    }
  };
  const mockScanManager = {
    listChannels: () => [{ id: 'md91', name: '91MD', adapter: 'maccms-api' }],
    getChannel: (id) => (id === 'md91' ? mockChannel : null),
    proxyMedia: async () => ({ status: 200 })
  };
  const waitScanDone = async (s) => {
    for (let i = 0; i < 100; i++) {
      if (!s.getScanStatus().running) return s.getScanStatus();
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('模拟扫描超时');
  };
  const preSeedItems = Array.from({ length: 12 }, (_, idx) => ({
    id: `cur_old_${idx + 1}`,
    title: `旧视频 第${idx + 1}号`,
    pixels: 1080,
    durationSec: 600,
    tier: 'B',
    lines: [{ channelId: 'md91', channelName: '91MD', itemId: `old_${idx + 1}`, pixels: 1080, alive: true }]
  }));
  fs.writeFileSync(scanFile, JSON.stringify({ version: 1, items: preSeedItems, droppedKeys: [] }));
  const mockInspect = async (url) => {
    if (url.includes('low_1')) return { pixels: 480, duration: 600, speed: 1000, hashes: [], frames: [] };
    return { pixels: 1080, duration: 900, speed: 4000, hashes: [], frames: [] };
  };
  const scanStore1 = createCuratedStore({ filePath: scanFile, framesDir, inspect: mockInspect });
  scanStore1.startScan(mockScanManager, { targetCount: 10, concurrency: 2 });
  const st1 = await waitScanDone(scanStore1);
  assert.equal(st1.kept, 1, '应越过原 12 页上限在第 14 页采到 good_14 并入库');
  assert.equal(st1.droppedLowRes, 1, '应丢弃低清样本');
  assert.equal(st1.droppedDead, 1, '应丢弃死链样本');
  const savedScan = JSON.parse(fs.readFileSync(scanFile, 'utf8'));
  assert.ok(savedScan.droppedKeys.includes('md91:low_1'), 'low_1 应持久化到 droppedKeys');
  assert.ok(savedScan.droppedKeys.includes('md91:dead_1'), 'dead_1 应持久化到 droppedKeys');

  probedIds.length = 0;
  const scanStore2 = createCuratedStore({ filePath: scanFile, framesDir, inspect: mockInspect });
  scanStore2.startScan(mockScanManager, { targetCount: 10, concurrency: 2 });
  const st2 = await waitScanDone(scanStore2);
  assert.equal(st2.collected, 0, '重新加载后不得再次采集已记录的死链/低清或已入库条目');
  assert.equal(probedIds.length, 0, '重新扫描时不得重复调用 play/inspect 探测死链与低清');

  // 4. 管理器 navGroup 与 allowPublicProbe（raw=true 放行公网，raw=false 严格白名单）
  const manager = createChannelManager({
    CUSTOM_CHANNELS_JSON: JSON.stringify({
      channels: [
        { id: 'curated', name: '真人精选', adapter: 'curated' },
        { id: 'hkdoll', name: '玩偶聚合', adapter: 'hkdoll', site: 'https://hongkongdollvideo.com', allowedMediaHosts: ['hongkongdollvideo.com'] },
        { id: 'raw1', name: '底层源', adapter: 'static-json', indexUrl: 'https://example.org/i.json', navGroup: 'more' }
      ]
    })
  }, { curatedStore: store });

  const chList = manager.listChannels();
  assert.equal(chList[0].navGroup, 'primary');
  assert.equal(chList[2].navGroup, 'more');

  const hkdollCh = manager.getChannel('hkdoll');
  // 对外 proxy (raw=false) 必须拦截非白名单域名
  const extBlocked = await manager.proxyMedia(hkdollCh, 'https://random-cdn.example.org/a.m3u8', 'https://hg.example.org', false);
  assert.equal(extBlocked.status, 403);
  // 内部探针 (raw=true) 仍必须拦截私网 SSRF
  const ssrfBlocked = await manager.proxyMedia(hkdollCh, 'http://127.0.0.1:8787/secret', 'https://hg.example.org', true);
  assert.equal(ssrfBlocked.status, 403);

  // curated 适配器多线路候选与列表验证
  const curAdapter = manager.getChannel('curated').adapter;
  assert.equal(curAdapter.candidates(r1.item.id).length, 2);
  assert.equal(curAdapter.candidates(r1.item.id)[0].channelId, 'tangxin', '1080P 线路应排在 720P 前面');

  // curated 代理拦截与 quality.play 底层代理频道透传测试
  const curCh = manager.getChannel('curated');
  assert.equal((await manager.proxyMedia(curCh, 'https://cdn.example.org/a.m3u8', 'https://hg.example.org', false)).status, 403);
  const qManager = createChannelManager({
    CUSTOM_CHANNELS_JSON: JSON.stringify({
      channels: [
        { id: 'curated', name: '真人精选', adapter: 'curated' },
        { id: 'tangxin', name: '糖心 Vlog', adapter: 'static-json', indexUrl: 'https://example.org/t.json', proxyMedia: true },
        { id: 'hkdoll', name: '玩偶聚合', adapter: 'hkdoll', site: 'https://hongkongdollvideo.com', proxyMedia: false }
      ]
    })
  }, { curatedStore: store });
  qManager.getChannel('tangxin').adapter.play = async () => ({ url: 'https://t.example.org/1.m3u8', preferProxy: true });
  qManager.getChannel('hkdoll').adapter.play = async () => ({ url: 'https://h.example.org/2.m3u8', preferProxy: false });
  const hdCur = createQuality(qManager, null, null, async () => { throw Error('skip'); });
  const playR1 = await hdCur.play('curated', r1.item.id, '1');
  assert.equal(playR1.proxyChannelId, 'tangxin', 'curated 应透传底层 proxyChannelId=tangxin');
  assert.equal(playR1.preferProxy, true, '应保留 tangxin 的 preferProxy=true');
  const playBody = await hdCur.play('curated', bodyItem.id, '1');
  assert.equal(playBody.proxyChannelId, 'hkdoll', 'curated 应透传底层 proxyChannelId=hkdoll');
  assert.equal(playBody.preferProxy, false, '应保留 hkdoll 的 preferProxy=false 直连');

  // 5. 权限隔离测试：普通朋友账号直访 /curate.html 与 /api/admin/curated/list 必须 403
  const port = 18000 + Math.floor(Math.random() * 10000);
  const usersFile = path.join(tmpDir, 'users.json');
  const serverProc = spawn(process.execPath, ['server/index.mjs'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      AUTH_USER: 'admin',
      AUTH_PASS: 'AdminPass123!',
      AUTH_USERS_FILE: usersFile,
      HG_CURATED_FILE: curatedFile,
      HG_CURATED_FRAMES_DIR: framesDir,
      CUSTOM_CHANNELS_JSON: JSON.stringify({ channels: [{ id: 'curated', name: '真人精选', adapter: 'curated' }] })
    },
    stdio: 'pipe'
  });

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('测试服务启动超时')), 5000);
    serverProc.stdout.on('data', (chunk) => {
      if (String(chunk).includes('listening')) { clearTimeout(t); resolve(); }
    });
    serverProc.on('exit', (code) => { clearTimeout(t); reject(new Error(`退出 ${code}`)); });
  });

  try {
    const base = `http://127.0.0.1:${port}`;
    const login = async (username, password) => {
      const r = await fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      assert.equal(r.status, 200);
      return (r.headers.get('set-cookie') || '').split(';')[0];
    };
    const adminCookie = await login('admin', 'AdminPass123!');
    const mkUser = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'friend1', password: 'FriendPass123!' })
    });
    assert.equal(mkUser.status, 201);
    const friendCookie = await login('friend1', 'FriendPass123!');

    assert.equal((await fetch(`${base}/curate.html`, { headers: { Cookie: adminCookie } })).status, 200);
    assert.equal((await fetch(`${base}/api/admin/curated/list`, { headers: { Cookie: adminCookie } })).status, 200);
    assert.equal((await fetch(`${base}/curate.html`, { headers: { Cookie: friendCookie } })).status, 403);
    assert.equal((await fetch(`${base}/api/admin/curated/list`, { headers: { Cookie: friendCookie } })).status, 403);
    assert.equal((await fetch(`${base}/api/admin/curated/frame/../../etc/passwd`, { headers: { Cookie: adminCookie } })).status, 404);

    // 短期 X-Curate-Token 权限范围与吊销测试
    const tokRes = await fetch(`${base}/api/admin/curated/sync-token`, { method: 'POST', headers: { Cookie: adminCookie } });
    assert.equal(tokRes.status, 200);
    const { token } = await tokRes.json();
    assert.ok(token && token.length === 64);
    assert.equal((await fetch(`${base}/api/admin/curated/list`, { headers: { 'X-Curate-Token': token } })).status, 200);
    assert.equal((await fetch(`${base}/api/admin/users`, { headers: { 'X-Curate-Token': token } })).status, 401);
    assert.equal((await fetch(`${base}/api/admin/curated/sync-token`, { method: 'POST', headers: { 'X-Curate-Token': token } })).status, 401);
    assert.equal((await fetch(`${base}/api/admin/curated/sync-token`, { method: 'DELETE', headers: { Cookie: adminCookie } })).status, 200);
    assert.equal((await fetch(`${base}/api/admin/curated/list`, { headers: { 'X-Curate-Token': token } })).status, 401);
  } finally {
    serverProc.kill();
  }

  console.log('[PASS] curatedStore 去重/合并/规则排序/演员规则/视觉导入/权限隔离/navGroup/SSRF 全部通过');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
