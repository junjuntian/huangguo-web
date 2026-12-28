// 真人精选仓库（curatedStore）：
// 1. 跨源去重（标准番号 + 归一化核心剧名 + PyAV 画面指纹）与多线路合一
// 2. 严格排除非真人（AI短剧/动漫/3D）与男同内容
// 3. 按「颜值露脸清晰 > 身材好清晰」规则打分排序，并预留本机视觉模型 visionScore 导入字段
// 4. 内置低并发（concurrency=2）后台扫描器：测活 -> PyAV 真分辨率 (>=720P) -> 抽取正片 35%/65% 两帧 JPEG
// 5. 原子落盘持久化，每 10 条断点续存

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isBlockedContent } from './contentFilter.mjs';
import { normalizeDedupKey } from './adapters/aggregate.mjs';
import { sameVideo } from './quality.mjs';
import { inspectHlsWithFrames } from './probe.mjs';

const NON_REAL_RE = /(?:^|[^a-z0-9])(?:ai|aigc|deepfake|sora)(?:$|[^a-z0-9])|AI\s*(?:创意|短剧|漫剧|换脸|魔改|生成|原创|动画|视频|合成|去衣|写真|制作|绘图)|糖心短剧|漫剧|动漫|里番|3D动画|H漫|黄漫|漫画|CG动画|二次元|韩漫|日漫|换脸|数字人/i;
const CODE_RE = /\b([A-Z]{2,6})[-_\s]?(\d{2,5})\b/i;
const CODE_IGNORE = new Set(['HD', 'FHD', 'UHD', 'MP4', 'TS', 'AV', 'NO', 'EP', 'VOL', 'PART', 'VIP', 'VR', 'POV', 'JOI', 'SM', 'NTR', 'COS', 'JK', 'OL', 'KM', 'MB', 'GB']);

const STUDIO_RULES = [
  { name: 'HongkongDoll', re: /hongkongdoll|玩偶姐姐/i, bonus: 18 },
  { name: '麻豆传媒', re: /麻豆|\bmd(?:x|s|ag|p)?[-_]?\d/i, bonus: 16 },
  { name: '糖心Vlog', re: /糖心|tangxin|\btx[-_]?\d/i, bonus: 16 },
  { name: '91制片厂', re: /91制片厂|\b91cm|\b91kcm|\b91ycm/i, bonus: 14 },
  { name: '天美传媒', re: /天美|\btmw?[-_]?\d|\btmg[-_]?\d/i, bonus: 14 },
  { name: '蜜桃传媒', re: /蜜桃|\bpm[-_]?\d|\bpmx[-_]?\d/i, bonus: 14 },
  { name: '精东影业', re: /精东|\bjd(?:y|yp|xy)?[-_]?\d/i, bonus: 14 },
  { name: '皇家华人', re: /皇家华人|\bras[-_]?\d|\brr[-_]?\d/i, bonus: 14 },
  { name: '星空无限', re: /星空|\bxkg[-_]?\d|\bxkty[-_]?\d/i, bonus: 12 },
  { name: '果冻传媒', re: /果冻|\bgd[-_]?\d/i, bonus: 12 },
  { name: '爱豆传媒', re: /爱豆|\bidg[-_]?\d/i, bonus: 12 },
  { name: '杏吧原创', re: /杏吧/i, bonus: 10 },
  { name: '大象传媒', re: /大象|\bdx[-_]?\d/i, bonus: 10 },
  { name: '兔子先生', re: /兔子先生|\btz[-_]?\d/i, bonus: 10 }
];

const FACE_KEYWORDS = [
  { re: /露脸|全露脸|清晰露脸/, score: 10 },
  { re: /高颜值|颜值/, score: 8 },
  { re: /女神|极品美女|绝美|校花|网红/, score: 7 },
  { re: /清纯|素颜|明星脸|模特|嫩模|甜妹|御姐|仙女/, score: 6 },
  { re: /中文字幕|中字|无码/, score: 5 }
];

const BODY_KEYWORDS = [
  { re: /极品身材|好身材|完美身材|S身材|魔鬼身材/, score: 6 },
  { re: /大长腿|美腿|长腿/, score: 4 },
  { re: /蜜桃臀|翘臀|美臀/, score: 4 },
  { re: /巨乳|爆乳|美乳|大奶|D杯|E杯|F杯/, score: 4 },
  { re: /黑丝|白丝|丝袜|纯欲|反差|性感|辣妹/, score: 3 }
];

const NEGATIVE_KEYWORDS = [
  { re: /不露脸|全程口罩|戴口罩|蒙面|遮脸/, penalty: 30 },
  { re: /口罩/, penalty: 20 },
  { re: /偷拍|监控|摄像头|偷窥|针孔|窃听/, penalty: 35 },
  { re: /模糊|枪版|糊图|画质差/, penalty: 25 },
  { re: /重口|猎奇|老头|大妈|呕吐|屎|尿/, penalty: 32 }
];

const TIER_OFFSET = { S: 30000, A: 20000, B: 10000, pending: 0, rejected: -99999 };
const DEFAULT_REAL_SOURCES = ['hkdoll', 'tangxin', 'md91', 'dnz', 'jkun', 'taohua'];
const EXCLUDED_ADAPTERS = new Set(['curated', 'aggregate', 'chengguo-api', 'youzi', 'yeguo', 'official-link']);
const HKDOLL_PRIORITY_CATS = [
  'all', '麻豆传媒映画', '糖心Vlog', '91制片厂', '天美传媒',
  '蜜桃影像传媒', '精东影业', '皇家华人', '星空无限传媒', '果冻传媒'
];

export function extractVideoCode(title) {
  const src = String(title || '').toUpperCase();
  const m = src.match(CODE_RE);
  if (!m) return '';
  if (CODE_IGNORE.has(m[1])) return '';
  return `${m[1]}${m[2]}`;
}

export function extractVideoIdentity(title) {
  const code = extractVideoCode(title);
  const norm = normalizeDedupKey(title);
  return { code, norm, key: code || norm };
}

export function detectStudio(title, tags = [], sourceName = '') {
  const text = `${title || ''}\n${(tags || []).join(' ')}\n${sourceName || ''}`;
  for (const s of STUDIO_RULES) {
    if (s.re.test(text)) return { name: s.name, bonus: s.bonus };
  }
  return { name: sourceName || '其他', bonus: 0 };
}

const STUDIO_ALIAS_MAP = new Map([
  ['麻豆传媒映画', '麻豆传媒'],
  ['蜜桃影像传媒', '蜜桃传媒'],
  ['星空无限传媒', '星空无限'],
  ['天美影视', '天美传媒'],
  ['91制片', '91制片厂'],
  ['玩偶姐姐', 'HongkongDoll']
]);
const SOURCE_PLACEHOLDER_STUDIOS = new Set(['玩偶聚合', '91MD', '大奶子资源', 'JKun资源', '桃花资源', '其他', '']);

export function normalizeStudioName(rawStudio, title = '', tags = []) {
  const raw = String(rawStudio || '').trim();
  if (STUDIO_ALIAS_MAP.has(raw)) return STUDIO_ALIAS_MAP.get(raw);
  if (SOURCE_PLACEHOLDER_STUDIOS.has(raw)) {
    const detected = detectStudio(title, tags, raw);
    if (detected.name && !SOURCE_PLACEHOLDER_STUDIOS.has(detected.name)) return detected.name;
  }
  return raw || '其他';
}

export function isNonRealOrBlocked(title, tags = [], description = '', extra = {}) {
  const actor = typeof extra === 'string' ? extra : (extra?.actor || extra?.author || '');
  const studio = typeof extra === 'object' && extra ? (extra.studio || '') : '';
  const mergedDesc = [description, actor, studio].filter(Boolean).join('\n');
  if (isBlockedContent({ title, tags, description: mergedDesc })) return true;
  const text = `${title || ''}\n${(Array.isArray(tags) ? tags : []).join(' ')}\n${mergedDesc}`;
  return NON_REAL_RE.test(text);
}

function isItemNonReal(it) {
  if (!it) return false;
  return isNonRealOrBlocked(it.title, it.tags, '', { actor: it.actor || it.author, studio: it.studio });
}

function normActor(name) {
  return String(name || '').trim().toLowerCase();
}

export function computeRuleScore(item, actorRules = { boosted: [], blocked: [] }) {
  let score = 50;
  const title = String(item.title || '');
  const tagsText = Array.isArray(item.tags) ? item.tags.join(' ') : '';
  const text = `${title}\n${tagsText}`;

  const studioInfo = detectStudio(title, item.tags, item.studio);
  score += studioInfo.bonus;

  let faceBonus = 0;
  for (const k of FACE_KEYWORDS) {
    if (k.re.test(text)) faceBonus += k.score;
  }
  score += Math.min(24, faceBonus);

  let bodyBonus = 0;
  for (const k of BODY_KEYWORDS) {
    if (k.re.test(text)) bodyBonus += k.score;
  }
  score += Math.min(14, bodyBonus);

  for (const k of NEGATIVE_KEYWORDS) {
    if (k.re.test(text)) score -= k.penalty;
  }

  const pixels = Number(item.pixels || 0);
  if (pixels >= 1080) score += 20;
  else if (pixels >= 720) score += 10;

  const aliveLines = Array.isArray(item.lines) ? item.lines.filter((l) => l.alive !== false).length : 0;
  if (aliveLines >= 2) score += 6;

  const actor = normActor(item.actor || item.author);
  const boosted = (actorRules?.boosted || []).map(normActor);
  const blocked = (actorRules?.blocked || []).map(normActor);
  if (actor && boosted.some((a) => a && (actor === a || title.toLowerCase().includes(a)))) score += 25;
  if (actor && blocked.some((a) => a && actor === a)) score -= 80;

  return Math.max(0, Math.round(score));
}

export function effectiveScore(item, actorRules = { boosted: [], blocked: [] }) {
  const tier = item.tier || 'pending';
  const pinnedPart = item.pinned ? 100000 : 0;
  const tierPart = TIER_OFFSET[tier] ?? 0;

  let qualityPart = 0;
  if (item.visionScore && typeof item.visionScore === 'object') {
    const v = item.visionScore;
    qualityPart = (Number(v.faceScore) || 0) * 120
      + (v.faceVisible ? 150 : 0)
      + (Number(v.bodyScore) || 0) * 70
      + (Number(v.sharpnessScore) || 0) * 30;
  } else {
    qualityPart = (Number(item.ruleScore ?? computeRuleScore(item, actorRules)) || 0) * 10;
  }

  const resPart = (Number(item.pixels) || 0) >= 1080 ? 200 : ((Number(item.pixels) || 0) >= 720 ? 100 : 0);
  const speedPart = Math.min(80, Math.round((Number(item.speed) || 0) / 500));
  const actor = normActor(item.actor || item.author);
  const titleLower = String(item.title || '').toLowerCase();
  const boostHit = (actorRules?.boosted || []).some((a) => {
    const na = normActor(a);
    return na && (actor === na || titleLower.includes(na));
  });
  const actorPart = boostHit ? 250 : 0;
  const manualPart = Number(item.manualOrder || 0);

  return pinnedPart + tierPart + qualityPart + resPart + speedPart + actorPart + manualPart;
}

function makeCuratedId(key) {
  return 'cur_' + crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 12);
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const x = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(x)}` : `${p(m)}:${p(x)}`;
}

export function createCuratedStore({
  filePath = '/var/lib/huangguo-web/curated.json',
  framesDir = '',
  inspect = inspectHlsWithFrames
} = {}) {
  const resolvedFramesDir = framesDir || path.join(path.dirname(filePath), 'curated-frames');
  let state = {
    version: 1,
    updatedAt: null,
    actorRules: { boosted: [], blocked: [] },
    scanMeta: { lastScanAt: null, scannedCount: 0, keptCount: 0, droppedCount: 0 },
    droppedKeys: [],
    items: []
  };
  let droppedSet = new Set();

  let scanStopFlag = false;
  let scanStatus = {
    running: false,
    phase: 'idle',
    targetCount: 0,
    collected: 0,
    processed: 0,
    kept: 0,
    droppedDead: 0,
    droppedLowRes: 0,
    mergedDup: 0,
    currentTitle: '',
    startedAt: null,
    finishedAt: null,
    error: ''
  };

  function ensureDirs() {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.mkdirSync(resolvedFramesDir, { recursive: true });
  }

  function load() {
    try {
      if (!fs.existsSync(filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        state = {
          version: 1,
          updatedAt: parsed.updatedAt || null,
          actorRules: {
            boosted: Array.isArray(parsed.actorRules?.boosted) ? parsed.actorRules.boosted : [],
            blocked: Array.isArray(parsed.actorRules?.blocked) ? parsed.actorRules.blocked : []
          },
          scanMeta: parsed.scanMeta && typeof parsed.scanMeta === 'object'
            ? parsed.scanMeta
            : { lastScanAt: null, scannedCount: 0, keptCount: 0, droppedCount: 0 },
          droppedKeys: Array.isArray(parsed.droppedKeys) ? parsed.droppedKeys.slice(-20000) : [],
          items: Array.isArray(parsed.items) ? parsed.items : []
        };
        droppedSet = new Set(state.droppedKeys);
        let normalizedChanged = false;
        for (const it of state.items) {
          const nextStudio = normalizeStudioName(it.studio, it.title, it.tags);
          if (nextStudio !== it.studio) {
            it.studio = nextStudio;
            normalizedChanged = true;
          }
          if (it.tier !== 'rejected' && isItemNonReal(it)) {
            it.tier = 'rejected';
            it.updatedAt = new Date().toISOString();
            normalizedChanged = true;
          }
        }
        if (normalizedChanged) save();
      }
    } catch (err) {
      console.error('[curated] 读取精选库失败:', err.message);
    }
  }

  function save() {
    try {
      ensureDirs();
      state.updatedAt = new Date().toISOString();
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch (err) {
      console.error('[curated] 保存精选库失败:', err.message);
    }
  }

  load();

  function recomputeScores() {
    for (const item of state.items) {
      item.ruleScore = computeRuleScore(item, state.actorRules);
    }
  }

  function findById(id) {
    return state.items.find((x) => x.id === String(id)) || null;
  }

  function findByIdentityOrHash(cand, hashes, duration) {
    const { code, norm } = extractVideoIdentity(cand.title);
    for (const it of state.items) {
      if (code && it.code && it.code === code) return it;
      if (norm && norm.length >= 4 && it.normKey === norm) return it;
      if (Array.isArray(hashes) && hashes.length === 2 && Array.isArray(it.hashes) && it.hashes.length === 2) {
        if (sameVideo({ duration, hashes }, { duration: it.durationSec || 0, hashes: it.hashes })) {
          return it;
        }
      }
    }
    return null;
  }

  function mergeLineInto(existing, lineInfo) {
    const dup = existing.lines.find((l) => l.channelId === lineInfo.channelId && l.itemId === String(lineInfo.itemId));
    if (!dup) {
      existing.lines.push({
        channelId: lineInfo.channelId,
        channelName: lineInfo.channelName || lineInfo.channelId,
        itemId: String(lineInfo.itemId),
        pixels: Number(lineInfo.pixels || 0),
        speed: Number(lineInfo.speed || 0),
        alive: lineInfo.alive !== false
      });
    } else {
      if (lineInfo.pixels) dup.pixels = Math.max(dup.pixels || 0, Number(lineInfo.pixels));
      if (lineInfo.speed) dup.speed = Number(lineInfo.speed);
      if (lineInfo.alive !== undefined) dup.alive = lineInfo.alive !== false;
    }
    if (lineInfo.pixels && lineInfo.pixels > (existing.pixels || 0)) existing.pixels = lineInfo.pixels;
    if (lineInfo.speed && lineInfo.speed > (existing.speed || 0)) existing.speed = lineInfo.speed;
    if (!existing.cover && lineInfo.cover) {
      existing.cover = lineInfo.cover;
      existing.coverChannelId = lineInfo.channelId;
    }
    if (Array.isArray(lineInfo.tags)) {
      const merged = new Set([...(existing.tags || []), ...lineInfo.tags]);
      existing.tags = [...merged].slice(0, 20);
    }
    if (!existing.actor && lineInfo.actor) existing.actor = lineInfo.actor;
    existing.ruleScore = computeRuleScore(existing, state.actorRules);
  }

  function upsertProbedItem(record) {
    const idInfo = extractVideoIdentity(record.title);
    const existing = findByIdentityOrHash(record, record.hashes, record.durationSec);
    if (existing) {
      mergeLineInto(existing, record);
      return { item: existing, merged: true };
    }
    const studioInfo = detectStudio(record.title, record.tags, record.studio || record.channelName);
    const id = record.id || makeCuratedId(`${idInfo.key}|${record.channelId}:${record.itemId}`);
    const item = {
      id,
      code: idInfo.code,
      normKey: idInfo.norm,
      title: record.title,
      studio: normalizeStudioName(record.studio || studioInfo.name, record.title, record.tags),
      actor: record.actor || record.author || '',
      tags: Array.isArray(record.tags) ? record.tags.slice(0, 20) : [],
      cover: record.cover || '',
      coverChannelId: record.coverChannelId || record.channelId || '',
      durationSec: Math.round(Number(record.durationSec || 0)),
      duration: record.duration || fmtDuration(record.durationSec),
      pixels: Number(record.pixels || 0),
      speed: Number(record.speed || 0),
      hashes: Array.isArray(record.hashes) ? record.hashes : [],
      frames: Array.isArray(record.frames) ? record.frames : [],
      lines: [{
        channelId: record.channelId,
        channelName: record.channelName || record.channelId,
        itemId: String(record.itemId),
        pixels: Number(record.pixels || 0),
        speed: Number(record.speed || 0),
        alive: true
      }],
      tier: record.tier || (isNonRealOrBlocked(record.title, record.tags, '', { actor: record.actor || record.author, studio: record.studio }) ? 'rejected' : 'pending'),
      pinned: !!record.pinned,
      manualOrder: Number(record.manualOrder || 0),
      visionScore: record.visionScore || null,
      ruleScore: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    item.ruleScore = computeRuleScore(item, state.actorRules);
    state.items.push(item);
    return { item, merged: false };
  }

  function isActorBlocked(item) {
    const blocked = (state.actorRules?.blocked || []).map(normActor).filter(Boolean);
    if (!blocked.length) return false;
    const actor = normActor(item.actor);
    return actor && blocked.includes(actor);
  }

  function computeStats() {
    const s = { total: 0, pending: 0, S: 0, A: 0, B: 0, rejected: 0, uhdCount: 0, hdCount: 0 };
    for (const it of state.items) {
      s.total++;
      const t = it.tier || 'pending';
      if (s[t] !== undefined) s[t]++;
      if (t !== 'rejected') {
        if ((it.pixels || 0) >= 1080) s.uhdCount++;
        else if ((it.pixels || 0) >= 720) s.hdCount++;
      }
    }
    return s;
  }

  function getStudios() {
    const counts = new Map();
    for (const it of state.items) {
      if (it.tier === 'rejected' || (it.pixels || 0) < 720) continue;
      if (isItemNonReal(it)) continue;
      if (!(it.lines || []).some((l) => l.alive !== false)) continue;
      const name = it.studio || '其他';
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([name, count]) => ({ id: `studio:${name}`, name, count }));
  }

  function getPublicCategories() {
    const stats = computeStats();
    const cats = [
      { id: 'all', name: '全部精品', count: stats.total - stats.rejected },
      { id: 'tier_s', name: 'S级 · 颜值露脸', count: stats.S },
      { id: 'tier_a', name: 'A级 · 极品身材', count: stats.A },
      { id: 'uhd', name: '1080P 超清', count: stats.uhdCount }
    ];
    return cats.concat(getStudios());
  }

  function listPublic({ category = 'all', q = '', page = 1, size = 36 } = {}) {
    const safePage = Math.max(1, Number(page) || 1);
    const safeSize = Math.min(100, Math.max(1, Number(size) || 36));
    const kw = String(q || '').trim().toLowerCase();

    let rows = state.items.filter((it) => {
      if (it.tier === 'rejected') return false;
      if (isItemNonReal(it)) return false;
      if (isActorBlocked(it)) return false;
      if ((it.pixels || 0) < 720) return false;
      if (!(it.lines || []).some((l) => l.alive !== false)) return false;
      if (category === 'tier_s' && it.tier !== 'S') return false;
      if (category === 'tier_a' && it.tier !== 'A') return false;
      if (category === 'uhd' && (it.pixels || 0) < 1080) return false;
      if (category.startsWith('studio:') && (it.studio || '其他') !== category.slice(7)) return false;
      if (kw) {
        const hay = `${it.title}\n${it.actor}\n${it.studio}\n${(it.tags || []).join(' ')}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });

    rows.sort((a, b) => effectiveScore(b, state.actorRules) - effectiveScore(a, state.actorRules));
    const total = rows.length;
    const pagecount = Math.max(1, Math.ceil(total / safeSize));
    const start = (safePage - 1) * safeSize;
    const slice = rows.slice(start, start + safeSize).map((it) => {
      const aliveLines = (it.lines || []).filter((l) => l.alive !== false);
      const tierLabel = it.pinned ? '置顶' : (it.tier === 'S' ? 'S级' : (it.tier === 'A' ? 'A级' : (it.tier === 'B' ? 'B级' : '')));
      const resLabel = (it.pixels || 0) >= 1080 ? '1080P' : (it.pixels >= 720 ? '720P' : '');
      const badge = [tierLabel, resLabel].filter(Boolean).join(' · ');
      return {
        id: it.id,
        title: it.title,
        author: it.actor || it.studio || '',
        studio: it.studio || '',
        tags: it.tags || [],
        duration: it.duration || fmtDuration(it.durationSec),
        durationSec: it.durationSec || 0,
        cover: it.cover || '',
        coverChannelId: it.coverChannelId || (aliveLines[0]?.channelId || ''),
        lineCount: aliveLines.length,
        sources: aliveLines.map((l) => l.channelName || l.channelId),
        tier: it.tier || 'pending',
        pinned: !!it.pinned,
        pixels: it.pixels || 0,
        badge,
        visionSummary: it.visionScore ? {
          faceVisible: !!it.visionScore.faceVisible,
          faceScore: Number(it.visionScore.faceScore) || 0,
          bodyScore: Number(it.visionScore.bodyScore) || 0,
          sharpnessScore: Number(it.visionScore.sharpnessScore) || 0
        } : null
      };
    });
    return { items: slice, total, page: safePage, pagecount, size: safeSize };
  }

  function listAdmin({ filter = 'pending', source = '', minPixels = 0, q = '', page = 1, size = 30 } = {}) {
    const safePage = Math.max(1, Number(page) || 1);
    const safeSize = Math.min(100, Math.max(1, Number(size) || 30));
    const kw = String(q || '').trim().toLowerCase();
    const minP = Number(minPixels) || 0;

    let rows = state.items.filter((it) => {
      if (filter && filter !== 'all' && (it.tier || 'pending') !== filter) return false;
      if (minP > 0 && (it.pixels || 0) < minP) return false;
      if (source && !(it.lines || []).some((l) => l.channelId === source)) return false;
      if (kw) {
        const hay = `${it.title}\n${it.actor}\n${it.studio}\n${it.code}\n${(it.tags || []).join(' ')}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });

    rows.sort((a, b) => effectiveScore(b, state.actorRules) - effectiveScore(a, state.actorRules));
    const total = rows.length;
    const pagecount = Math.max(1, Math.ceil(total / safeSize));
    const start = (safePage - 1) * safeSize;
    return {
      items: rows.slice(start, start + safeSize).map((it) => ({
        ...it,
        effectiveScore: effectiveScore(it, state.actorRules)
      })),
      total,
      page: safePage,
      pagecount,
      size: safeSize,
      stats: computeStats(),
      actorRules: state.actorRules,
      scanMeta: state.scanMeta,
      scanStatus
    };
  }

  function reviewItem(id, patch = {}) {
    const item = findById(id);
    if (!item) {
      const err = new Error('未找到该精选条目');
      err.status = 404;
      throw err;
    }
    const prev = {
      tier: item.tier,
      pinned: !!item.pinned,
      actor: item.actor,
      studio: item.studio,
      manualOrder: item.manualOrder || 0
    };
    if (patch.tier !== undefined) {
      if (!['S', 'A', 'B', 'pending', 'rejected'].includes(patch.tier)) {
        throw new Error('无效的档位');
      }
      item.tier = patch.tier;
      item.manualReviewed = true;
    }
    if (patch.pinned !== undefined) item.pinned = !!patch.pinned;
    if (patch.actor !== undefined) item.actor = String(patch.actor || '').trim().slice(0, 60);
    if (patch.studio !== undefined) item.studio = String(patch.studio || '').trim().slice(0, 60);
    if (patch.manualOrder !== undefined) item.manualOrder = Number(patch.manualOrder) || 0;
    item.ruleScore = computeRuleScore(item, state.actorRules);
    item.updatedAt = new Date().toISOString();
    save();
    return { item, prev, stats: computeStats() };
  }

  function updateActorRule({ actor, action }) {
    const name = String(actor || '').trim();
    if (!name) throw new Error('演员名不能为空');
    const lower = normActor(name);
    state.actorRules.boosted = state.actorRules.boosted.filter((a) => normActor(a) !== lower);
    state.actorRules.blocked = state.actorRules.blocked.filter((a) => normActor(a) !== lower);
    if (action === 'boost') state.actorRules.boosted.push(name);
    else if (action === 'block') state.actorRules.blocked.push(name);
    else if (action !== 'clear') throw new Error('无效的演员规则操作');
    recomputeScores();
    save();
    return { actorRules: state.actorRules, stats: computeStats() };
  }

  function importVisionScores(records, { overwriteManual = false } = {}) {
    if (!Array.isArray(records)) throw new Error('records 必须为数组');
    let updated = 0, skipped = 0;
    for (const rec of records) {
      if (!rec || typeof rec !== 'object') { skipped++; continue; }
      const item = (rec.id && findById(rec.id))
        || (rec.code && state.items.find((x) => x.code && x.code === String(rec.code).toUpperCase()))
        || (rec.normKey && state.items.find((x) => x.normKey === rec.normKey));
      if (!item) { skipped++; continue; }
      if (item.manualReviewed && !overwriteManual) { skipped++; continue; }
      if (isItemNonReal(item)) {
        if (item.tier !== 'rejected') {
          item.tier = 'rejected';
          item.updatedAt = new Date().toISOString();
          updated++;
        } else {
          skipped++;
        }
        continue;
      }
      const faceScore = Math.max(0, Math.min(10, Number(rec.faceScore) || 0));
      const bodyScore = Math.max(0, Math.min(10, Number(rec.bodyScore) || 0));
      const sharpnessScore = Math.max(0, Math.min(10, Number(rec.sharpnessScore) || 0));
      const faceVisible = !!rec.faceVisible;
      const isRealPerson = rec.isRealPerson !== false;
      item.visionScore = {
        faceScore,
        bodyScore,
        sharpnessScore,
        faceVisible,
        isRealPerson,
        model: String(rec.model || ''),
        scoredAt: new Date().toISOString()
      };
      if (rec.suggestedTier && ['S', 'A', 'B', 'rejected', 'pending'].includes(rec.suggestedTier)) {
        item.tier = rec.suggestedTier;
      } else if (!isRealPerson || sharpnessScore <= 3 || (!faceVisible && bodyScore < 7)) {
        item.tier = 'rejected';
      } else if (faceVisible && faceScore >= 8 && sharpnessScore >= 6 && (item.pixels || 0) >= 720) {
        item.tier = 'S';
      } else if (bodyScore >= 8 && sharpnessScore >= 6 && (item.pixels || 0) >= 720) {
        item.tier = 'A';
      } else if ((faceScore >= 6 || bodyScore >= 6) && sharpnessScore >= 5) {
        item.tier = 'B';
      }
      item.updatedAt = new Date().toISOString();
      updated++;
    }
    if (updated > 0) save();
    return { updated, skipped, stats: computeStats() };
  }

  function markLineDead(id, channelId, itemId) {
    const item = findById(id);
    if (!item) return;
    const line = (item.lines || []).find((l) => l.channelId === channelId && String(l.itemId) === String(itemId));
    if (line) {
      line.alive = false;
      item.updatedAt = new Date().toISOString();
      save();
    }
  }

  function getFramePath(filename) {
    const name = String(filename || '');
    if (!/^[a-z0-9_-]+\.jpg$/i.test(name)) return null;
    const full = path.resolve(resolvedFramesDir, name);
    const baseDir = path.resolve(resolvedFramesDir) + path.sep;
    if (!full.startsWith(baseDir)) return null;
    return fs.existsSync(full) ? full : null;
  }

  function hasSeenLine(channelId, itemId) {
    const sid = String(itemId);
    return state.items.some((it) => (it.lines || []).some((l) => l.channelId === channelId && String(l.itemId) === sid));
  }

  function markDropped(channelId, itemId) {
    const key = `${channelId}:${itemId}`;
    if (droppedSet.has(key)) return;
    droppedSet.add(key);
    state.droppedKeys.push(key);
    if (state.droppedKeys.length > 20000) {
      const removed = state.droppedKeys.shift();
      droppedSet.delete(removed);
    }
  }

  async function collectCandidates(manager, targetCount, allowedSources) {
    const listAll = manager.listChannels();
    const targetSources = listAll
      .filter((c) => !EXCLUDED_ADAPTERS.has(c.adapter))
      .filter((c) => (allowedSources?.length ? allowedSources.includes(c.id) : DEFAULT_REAL_SOURCES.includes(c.id)));

    const seenLineSet = new Set();
    for (const it of state.items) {
      for (const l of (it.lines || [])) {
        seenLineSet.add(`${l.channelId}:${l.itemId}`);
      }
    }

    const rawPool = [];
    const seenKeys = new Set();
    const perSourceQuota = Math.max(150, Math.ceil((targetCount * 1.6) / Math.max(1, targetSources.length)));

    for (const meta of targetSources) {
      if (scanStopFlag) break;
      const ch = manager.getChannel(meta.id);
      if (!ch || !ch.adapter?.list) continue;
      let taken = 0;

      if (ch.adapterType === 'hkdoll') {
        for (const cat of HKDOLL_PRIORITY_CATS) {
          if (scanStopFlag || taken >= perSourceQuota) break;
          for (let page = 1; page <= 15; page++) {
            if (scanStopFlag || taken >= perSourceQuota) break;
            try {
              const res = await ch.adapter.list({ category: cat, page, size: 36 });
              const items = res?.items || [];
              if (!items.length) break;
              for (const it of items) {
                if (!it?.id || !it?.title) continue;
                if (isNonRealOrBlocked(it.title, it.tags, '', { author: it.author, studio: cat === 'all' ? '' : cat })) continue;
                const key = `${ch.id}:${it.id}`;
                if (seenLineSet.has(key) || droppedSet.has(key) || seenKeys.has(key)) continue;
                seenKeys.add(key);
                rawPool.push({
                  channelId: ch.id,
                  channelName: ch.name,
                  itemId: String(it.id),
                  title: it.title,
                  author: it.author || '',
                  tags: Array.isArray(it.tags) ? it.tags : [],
                  cover: it.cover || '',
                  studioHint: cat === 'all' ? '' : cat,
                  preScore: computeRuleScore({ title: it.title, tags: it.tags, author: it.author, studio: cat === 'all' ? '' : cat }, state.actorRules)
                });
                taken++;
              }
              if (page >= (Number(res.pagecount) || 1)) break;
            } catch {
              break;
            }
          }
        }
      } else {
        const maxPages = ch.adapterType === 'static-json' ? 80 : 60;
        for (let page = 1; page <= maxPages; page++) {
          if (scanStopFlag || taken >= perSourceQuota) break;
          try {
            const res = await ch.adapter.list({ category: 'all', page, size: 50 });
            const items = res?.items || [];
            if (!items.length) break;
            for (const it of items) {
              if (!it?.id || !it?.title) continue;
              if (isNonRealOrBlocked(it.title, it.tags, '', { author: it.author })) continue;
              const key = `${ch.id}:${it.id}`;
              if (seenLineSet.has(key) || droppedSet.has(key) || seenKeys.has(key)) continue;
              seenKeys.add(key);
              rawPool.push({
                channelId: ch.id,
                channelName: ch.name,
                itemId: String(it.id),
                title: it.title,
                author: it.author || '',
                tags: Array.isArray(it.tags) ? it.tags : [],
                cover: it.cover || '',
                studioHint: '',
                preScore: computeRuleScore({ title: it.title, tags: it.tags, author: it.author }, state.actorRules)
              });
              taken++;
            }
            if (page >= (Number(res.pagecount) || 1)) break;
          } catch {
            break;
          }
        }
      }
    }

    // 预排序：优先扫规则分高的候选（露脸/高颜值/口碑厂牌）
    rawPool.sort((a, b) => b.preScore - a.preScore);

    // 预去重：同番号/同归一化标题合并为一条主候选（保留高分来源优先）
    const dedup = [];
    const byIdentity = new Map();
    for (const c of rawPool) {
      const idKey = extractVideoIdentity(c.title).key || `${c.channelId}:${c.itemId}`;
      if (byIdentity.has(idKey)) continue;
      byIdentity.set(idKey, c);
      dedup.push(c);
      if (dedup.length >= targetCount) break;
    }
    return dedup;
  }

  async function runScan(manager, opts = {}) {
    const targetCount = Math.max(10, Math.min(3000, Number(opts.targetCount) || 1500));
    const concurrency = Math.max(1, Math.min(2, Number(opts.concurrency) || 2));
    const allowedSources = Array.isArray(opts.sources) ? opts.sources.filter(Boolean) : [];

    scanStopFlag = false;
    scanStatus = {
      running: true,
      phase: 'collecting',
      targetCount,
      collected: 0,
      processed: 0,
      kept: 0,
      droppedDead: 0,
      droppedLowRes: 0,
      mergedDup: 0,
      currentTitle: '正在多源采集并预筛真人候选…',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: ''
    };

    try {
      ensureDirs();
      const candidates = await collectCandidates(manager, targetCount, allowedSources);
      scanStatus.collected = candidates.length;
      scanStatus.phase = 'probing';

      let idx = 0;
      let sinceSave = 0;

      async function worker() {
        while (!scanStopFlag) {
          const i = idx++;
          if (i >= candidates.length) break;
          const cand = candidates[i];
          scanStatus.currentTitle = `[${cand.channelName}] ${cand.title.slice(0, 42)}`;
          const ch = manager.getChannel(cand.channelId);
          try {
            if (!ch || !ch.adapter?.play) throw new Error('频道不可用');
            const p = await ch.adapter.play(cand.itemId, '1');
            if (!p?.url) throw new Error('无播放地址');
            const q = await inspect(p.url, (u) => manager.proxyMedia(ch, u, '', true));
            if (!q || (Number(q.pixels) || 0) < 720 || (Number(q.duration) || 0) < 60) {
              scanStatus.droppedLowRes++;
              markDropped(cand.channelId, cand.itemId);
            } else {
              const idInfo = extractVideoIdentity(cand.title);
              const existing = findByIdentityOrHash(cand, q.hashes, q.duration);
              if (existing) {
                mergeLineInto(existing, {
                  ...cand,
                  pixels: q.pixels,
                  speed: q.speed,
                  durationSec: q.duration,
                  alive: true
                });
                scanStatus.mergedDup++;
              } else {
                const curId = makeCuratedId(`${idInfo.key}|${cand.channelId}:${cand.itemId}`);
                const frameNames = [];
                if (Array.isArray(q.frames)) {
                  q.frames.forEach((buf, fi) => {
                    if (Buffer.isBuffer(buf) && buf.length > 200) {
                      const fname = `${curId}_${fi + 1}.jpg`;
                      fs.writeFileSync(path.join(resolvedFramesDir, fname), buf, { mode: 0o644 });
                      frameNames.push(fname);
                    }
                  });
                }
                upsertProbedItem({
                  id: curId,
                  channelId: cand.channelId,
                  channelName: cand.channelName,
                  itemId: cand.itemId,
                  title: cand.title,
                  author: cand.author,
                  studio: cand.studioHint || '',
                  tags: cand.tags,
                  cover: cand.cover,
                  coverChannelId: cand.channelId,
                  durationSec: q.duration,
                  pixels: q.pixels,
                  speed: q.speed,
                  hashes: q.hashes,
                  frames: frameNames
                });
                scanStatus.kept++;
              }
            }
          } catch {
            scanStatus.droppedDead++;
            markDropped(cand.channelId, cand.itemId);
          } finally {
            scanStatus.processed++;
            sinceSave++;
            if (sinceSave >= 10) {
              sinceSave = 0;
              save();
            }
          }
        }
      }

      await Promise.all(Array.from({ length: concurrency }, worker));
      state.scanMeta = {
        lastScanAt: new Date().toISOString(),
        scannedCount: (state.scanMeta?.scannedCount || 0) + scanStatus.processed,
        keptCount: state.items.filter((x) => x.tier !== 'rejected').length,
        droppedCount: (state.scanMeta?.droppedCount || 0) + scanStatus.droppedDead + scanStatus.droppedLowRes
      };
      save();
      scanStatus.phase = scanStopFlag ? 'stopped' : 'done';
      scanStatus.currentTitle = scanStopFlag ? '已手动停止（进度已保存）' : '扫描完成';
    } catch (err) {
      scanStatus.phase = 'error';
      scanStatus.error = String(err?.message || err);
    } finally {
      scanStatus.running = false;
      scanStatus.finishedAt = new Date().toISOString();
    }
  }

  function startScan(manager, opts = {}) {
    if (scanStatus.running) return { started: false, status: scanStatus };
    runScan(manager, opts).catch((err) => {
      scanStatus.running = false;
      scanStatus.phase = 'error';
      scanStatus.error = String(err?.message || err);
    });
    return { started: true, status: scanStatus };
  }

  function stopScan() {
    if (scanStatus.running) {
      scanStopFlag = true;
      scanStatus.currentTitle = '正在停止…';
    }
    return scanStatus;
  }

  function getScanStatus() {
    return { ...scanStatus, stats: computeStats() };
  }

  return {
    getStats: computeStats,
    getPublicCategories,
    listPublic,
    listAdmin,
    findById,
    upsertProbedItem,
    reviewItem,
    updateActorRule,
    importVisionScores,
    markLineDead,
    getFramePath,
    startScan,
    stopScan,
    getScanStatus,
    save
  };
}
