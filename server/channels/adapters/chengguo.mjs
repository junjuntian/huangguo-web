// 橙果短剧独立适配器（adapter: "chengguo-api"）
// 参考 junjuntian/HGhub-Plugin/plugins/chengguo.source.js 实现，零外部依赖。
// 所有密钥/域名参数均支持通过配置覆盖，强制要求 HTTPS API 与非空媒体白名单。

import crypto from 'node:crypto';
import { isBlockedContent, isBlockedCategory } from '../contentFilter.mjs';

const DEFAULT_SITE = 'https://chengguodj.com';
const DEFAULT_API = 'https://api2.chengguodj.com';
const DEFAULT_PLAIN_PIC_HOST = 'imgpublic.ycomesc.live';
const DEFAULT_CRYPT_KEY = '2acf7e91e9864673';
const DEFAULT_CRYPT_IV = '1c29882d3ddfcfd6';
const DEFAULT_SIGN_KEY = '5589d41f92a597d016b037ac37db243d';
const DEFAULT_CRYPT_VER = 'v0';

// 2026-12 实测有效分类（原插件中的 zhenren 分类上游已返回 422 下线）
const FALLBACK_CHANNELS = [
  { id: 'yuanchuang', name: '橙果原创' },
  { id: 'aiduanju', name: 'AI短剧' },
  { id: 'manju', name: 'AI漫剧' },
  { id: 'mogai', name: 'AI魔改' }
];

const CRYPT_PIC_HOSTS = /(?:gyezbp\.cn|mmgbaa\.cn|ljsjlr\.cn|chengguopic\.|cglive\.)/i;
const ID_RE = /^[A-Za-z0-9\-_]+$/;
const EP_RE = /^\d+$/;

const norm = (s) => (typeof s === 'string' ? s : '');
const trim = (s) => norm(s).replace(/\s+/g, ' ').trim();

function positivePage(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function safeMediaUrl(value) {
  try {
    const u = new URL(value);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) return u.href;
  } catch {}
  return '';
}

export function createChengguoAdapter(cfg = {}) {
  const siteUrl = String(cfg.siteUrl || DEFAULT_SITE).replace(/\/+$/, '');
  const apiBase = new URL(cfg.apiUrl || DEFAULT_API);
  if (apiBase.protocol !== 'https:') throw new Error('橙果 API 需要 HTTPS');
  if (!Array.isArray(cfg.allowedMediaHosts) || cfg.allowedMediaHosts.length === 0) {
    throw new Error('请指定橙果媒体域名白名单 (allowedMediaHosts)');
  }

  const apiOrigin = apiBase.href.replace(/\/+$/, '');
  const plainPicHost = String(cfg.plainPicHost || DEFAULT_PLAIN_PIC_HOST).trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const cryptKey = Buffer.from(String(cfg.cryptKey || DEFAULT_CRYPT_KEY), 'utf8');
  const cryptIv = Buffer.from(String(cfg.cryptIv || DEFAULT_CRYPT_IV), 'utf8');
  const signKey = String(cfg.signKey || DEFAULT_SIGN_KEY);
  const cryptVer = String(cfg.cryptVer || DEFAULT_CRYPT_VER);
  const ttlMs = Math.max(15, Number(cfg.cacheTtlSec ?? 180)) * 1000;
  const timeoutMs = Math.max(3000, Number(cfg.timeoutMs || 15000));
  const userAgent = String(cfg.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36');

  const cache = new Map();
  let cachedCategories = null;
  let cachedCategoriesAt = 0;

  function aesEncode(obj) {
    const cipher = crypto.createCipheriv('aes-128-cbc', cryptKey, cryptIv);
    return Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]).toString('base64');
  }

  function aesDecode(text) {
    const raw = Buffer.from(norm(text).replace(/ /g, '+'), 'base64');
    const decipher = crypto.createDecipheriv('aes-128-cbc', cryptKey, cryptIv);
    return Buffer.concat([decipher.update(raw), decipher.final()]).toString('utf8');
  }

  function signature(fields) {
    const parts = Object.keys(fields)
      .filter((k) => k !== 'sign' && k !== '_ver' && fields[k] !== null && fields[k] !== undefined)
      .sort()
      .map((k) => `${k}=${k === 'data' ? String(fields[k]).replace(/ /g, '+') : fields[k]}`);
    const sha = crypto.createHash('sha256').update(parts.join('&') + signKey).digest('hex');
    return crypto.createHash('md5').update(sha).digest('hex');
  }

  function coverOf(row) {
    const cover = row && row.cover;
    const rawUrl = typeof cover === 'string' ? cover : (cover && cover.url) || '';
    const isEncrypted = !!(cover && typeof cover === 'object' && cover.encrypted === true);
    const fallback = typeof cover === 'string' ? row.cover_fallback_url : (cover && cover.fallback_url);

    const safe = safeMediaUrl(rawUrl);
    if (safe) {
      if (isEncrypted || CRYPT_PIC_HOSTS.test(safe)) {
        return safe.replace(/^https?:\/\/[^/]+/i, `https://${plainPicHost}`);
      }
      return safe;
    }

    const fb = norm(fallback);
    if (!fb) return '';
    return safeMediaUrl(/^https?:\/\//i.test(fb) ? fb : `${siteUrl}${fb.startsWith('/') ? '' : '/'}${fb}`);
  }

  function normalizeTags(rawTags, channelName) {
    const tags = [];
    if (Array.isArray(rawTags)) {
      for (const t of rawTags) {
        const name = trim(typeof t === 'string' ? t : (t && t.name));
        if (name && name.length <= 30 && !tags.includes(name)) tags.push(name);
      }
    }
    if (channelName && !tags.includes(channelName)) tags.unshift(channelName);
    return tags.slice(0, 20);
  }

  function normalizeItem(row) {
    if (!row || !row.slug) return null;
    const id = trim(row.slug);
    const title = trim(row.title);
    if (!id || !title) return null;
    const channelObj = row.channel || row.line;
    const channelName = channelObj && channelObj.name ? trim(channelObj.name).slice(0, 12) : '';
    const totalEps = Number(row.total_episode_count);
    const publishedEps = Number(row.published_episode_count);
    const epCount = Number.isInteger(totalEps) && totalEps > 0
      ? totalEps
      : (Number.isInteger(publishedEps) && publishedEps > 0 ? publishedEps : 0);

    return {
      id,
      title,
      cover: coverOf(row),
      author: channelName,
      tags: normalizeTags(row.tags, ''),
      duration: epCount > 0 ? `全${epCount}集` : '',
      durationSec: 0,
      description: trim(row.intro).slice(0, 2000)
    };
  }

  function extractItems(data) {
    const rows = Array.isArray(data?.items) ? data.items : (Array.isArray(data?.dramas) ? data.dramas : []);
    const out = [];
    const seen = new Set();
    for (const row of rows) {
      const it = normalizeItem(row);
      if (!it || seen.has(it.id)) continue;
      if (isBlockedContent(it)) continue;
      seen.add(it.id);
      out.push(it);
    }
    return out;
  }

  function rawRowCount(data) {
    if (Array.isArray(data?.items)) return data.items.length;
    if (Array.isArray(data?.dramas)) return data.dramas.length;
    return 0;
  }

  function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    return hit;
  }

  function cacheSet(key, data) {
    if (cache.size >= 120) cache.delete(cache.keys().next().value);
    cache.set(key, { data, expires: Date.now() + ttlMs });
  }

  async function apiCall(path, body = {}, jsonBody = false) {
    const headers = { Accept: 'application/json', Origin: siteUrl, 'User-Agent': userAgent };
    let payload;
    if (jsonBody) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body || {});
    } else {
      const fields = {
        _ver: cryptVer,
        data: aesEncode(body || {}),
        timestamp: Math.floor(Date.now() / 1000),
        client: 'ios'
      };
      fields.sign = signature(fields);
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      payload = ['_ver', 'client', 'data', 'sign', 'timestamp']
        .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(fields[k])}`)
        .join('&');
    }

    const res = await fetch(`${apiOrigin}${path}`, {
      method: 'POST',
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) {
      const err = new Error(`橙果接口返回 HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }

    let envelope;
    try {
      envelope = await res.json();
    } catch {
      throw new Error('橙果接口返回格式非合法 JSON');
    }
    if (!envelope || typeof envelope.data !== 'string') {
      throw new Error('橙果接口返回结构异常（缺少 data 密文）');
    }

    let parsed;
    try {
      parsed = JSON.parse(aesDecode(envelope.data));
    } catch {
      throw new Error('橙果接口数据解密失败');
    }
    if (!parsed || parsed.success === false) {
      const msg = (parsed && parsed.error && parsed.error.message) || '橙果接口请求失败';
      throw new Error(msg);
    }
    return parsed.data || {};
  }

  async function cachedCall(path, body = {}, forceRefresh = false) {
    const hit = cacheGet(path);
    if (!forceRefresh && hit && hit.expires > Date.now()) {
      return hit.data;
    }
    try {
      const data = await apiCall(path, body, false);
      cacheSet(path, data);
      return data;
    } catch (err) {
      if (hit && hit.data && err.status !== 404) return hit.data; // stale-if-error
      throw err;
    }
  }

  async function loadChannelSections() {
    if (cachedCategories && (Date.now() - cachedCategoriesAt) < ttlMs) {
      return cachedCategories;
    }
    try {
      const home = await cachedCall('/api/v1/home');
      const sections = Array.isArray(home?.channel_sections) ? home.channel_sections : [];
      const dynamic = [];
      for (const sec of sections) {
        const code = trim(sec?.code || sec?.slug || sec?.channel?.code);
        const name = trim(sec?.name || sec?.title || sec?.channel?.name);
        if (code && name && ID_RE.test(code) && !isBlockedCategory(name)) dynamic.push({ id: code, name });
      }
      cachedCategories = dynamic.length ? dynamic : FALLBACK_CHANNELS;
      cachedCategoriesAt = Date.now();
      return cachedCategories;
    } catch {
      return cachedCategories || FALLBACK_CHANNELS;
    }
  }

  return {
    type: 'chengguo-api',

    async getCategories() {
      const dynamic = await loadChannelSections();
      return [
        { id: 'all', name: '全部热播' },
        { id: 'featured', name: '首页推荐' },
        { id: 'freshest', name: '最新上架' },
        ...dynamic
      ];
    },

    async list({ category = 'all', q = '', page = 1 } = {}) {
      const want = positivePage(page);
      const query = trim(q);

      // 关键词搜索
      if (query) {
        const path = `/api/v1/search?q=${encodeURIComponent(query)}&page=${want}`;
        let data;
        try {
          data = await cachedCall(path);
        } catch (err) {
          if (want > 1 && err.status === 404) {
            return { items: [], total: 0, page: want, pagecount: want - 1, size: 30 };
          }
          throw err;
        }
        // Search may return a different CDN without the encrypted flag.
        const items = extractItems(data).map(item => {
          const cover = safeMediaUrl(item.cover);
          if (!cover) return item;
          const url = new URL(cover);
          return { ...item, cover: 'https://' + plainPicHost + url.pathname + url.search };
        });
        const rawCount = rawRowCount(data);
        const pg = data.pagination || {};
        const pageSize = Number(pg.dramas_page_size || pg.page_size || 30) || 30;
        const hasMore = rawCount > 0 && !!pg.dramas_has_more;
        const pagecount = hasMore ? want + 1 : want;
        const total = hasMore ? (want * Math.max(rawCount, pageSize) + 1) : ((want - 1) * pageSize + items.length);
        return { items, total, page: want, pagecount, size: pageSize };
      }

      // 首页推荐（合并 featured + hot 去重）
      if (category === 'featured') {
        const home = await cachedCall('/api/v1/home');
        const featItems = extractItems(home?.featured || {});
        const hotItems = extractItems(home?.hot || {});
        const seen = new Set();
        const merged = [];
        for (const it of [...featItems, ...hotItems]) {
          if (seen.has(it.id)) continue;
          seen.add(it.id);
          merged.push(it);
        }
        return { items: merged, total: merged.length, page: 1, pagecount: 1, size: merged.length || 30 };
      }

      // 最新上架
      if (category === 'freshest') {
        const home = await cachedCall('/api/v1/home');
        const items = extractItems(home?.freshest || {});
        return { items, total: items.length, page: 1, pagecount: 1, size: items.length || 30 };
      }

      // 全部热播或指定分类
      const cat = trim(category) || 'all';
      if (cat !== 'all' && !ID_RE.test(cat)) {
        throw new Error('分类 ID 不合法');
      }
      const path = cat === 'all'
        ? `/api/v1/dramas?page=${want}`
        : `/api/v1/channels/${encodeURIComponent(cat)}?page=${want}`;

      let data;
      try {
        data = await cachedCall(path);
      } catch (err) {
        if (want > 1 && err.status === 404) {
          return { items: [], total: 0, page: want, pagecount: want - 1, size: 30 };
        }
        throw err;
      }

      const items = extractItems(data);
      const rawCount = rawRowCount(data);
      const pg = data.pagination || {};
      const pageSize = Number(pg.page_size || 30) || 30;
      const totalPages = Number(pg.total_pages) || (rawCount >= pageSize ? want + 1 : want);
      const total = Number(pg.total) || ((want - 1) * pageSize + items.length);
      return { items, total, page: Number(pg.page) || want, pagecount: totalPages, size: pageSize };
    },

    async detail(id) {
      const slug = trim(id);
      if (!ID_RE.test(slug)) throw new Error('作品 ID 不合法');
      let data;
      try {
        data = await cachedCall(`/api/v1/dramas/${encodeURIComponent(slug)}`);
      } catch (err) {
        if (err.status === 404) return null;
        throw err;
      }
      if (!data || (!data.slug && !data.title)) return null;

      const base = normalizeItem({ ...data, slug: data.slug || slug });
      const channelName = trim(data.channel && data.channel.name);
      base.tags = normalizeTags(data.tags, channelName);
      if (isBlockedContent(base)) return null;

      const rows = Array.isArray(data.episodes) ? data.episodes : [];
      const episodes = [];
      for (const row of rows) {
        const number = Number(row.number);
        if (!Number.isFinite(number) || number < 0) continue;
        episodes.push({
          ep: String(number),
          title: trim(row.title) || `第${number}集`,
          duration: Number(row.duration_seconds) > 0 ? Number(row.duration_seconds) : 0
        });
      }

      const related = extractItems({ items: Array.isArray(data.related) ? data.related : [] }).slice(0, 8);
      return {
        ...base,
        episodes,
        related
      };
    },

    async play(id, ep = '1', preferredSource = '') {
      const slug = trim(id);
      const epStr = trim(String(ep || '1'));
      if (!ID_RE.test(slug)) throw new Error('作品 ID 不合法');
      if (!EP_RE.test(epStr)) throw new Error('分集 ID 不合法');

      const path = `/api/v1/dramas/${encodeURIComponent(slug)}/episodes/${epStr}`;
      let data;
      let lastErr = null;
      // 播放接口偶发 503，重试一次再报错
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          data = await apiCall(path, {}, true);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (lastErr) {
        throw new Error(`橙果取流失败：${lastErr.message}`);
      }

      const media = data.media || {};
      const h264Url = safeMediaUrl(media.source_url);
      const h265Url = safeMediaUrl(media.h265_url);
      if (!h264Url && !h265Url) {
        throw new Error('该集未返回有效播放地址');
      }

      const lines = [];
      if (h264Url) {
        lines.push({
          index: lines.length,
          channelId: 'h264',
          channelName: 'H.264',
          itemId: slug,
          label: `线路 ${lines.length + 1} · H.264`
        });
      }
      if (h265Url) {
        lines.push({
          index: lines.length,
          channelId: 'h265',
          channelName: 'HEVC',
          itemId: slug,
          label: `线路 ${lines.length + 1} · HEVC (H.265)`
        });
      }

      const wantHevc = (preferredSource === 'h265' || preferredSource === 'auto-h265') && !!h265Url;
      const url = wantHevc ? h265Url : (h264Url || h265Url);
      const activeSource = wantHevc ? 'h265' : (h264Url ? 'h264' : 'h265');
      const activeSourceName = activeSource === 'h265' ? 'HEVC' : 'H.264';

      return {
        url,
        preferProxy: !!cfg.proxyMedia,
        referer: cfg.referer || '',
        duration: 0,
        activeSource,
        activeSourceName,
        lines
      };
    },

    async health() {
      const start = Date.now();
      const data = await cachedCall('/api/v1/dramas?page=1', {}, true);
      const items = extractItems(data);
      const total = Number(data?.pagination?.total) || items.length;
      return {
        ok: items.length > 0,
        latencyMs: Date.now() - start,
        count: total,
        detail: items.length > 0 ? `正常（共 ${total} 部）` : '列表为空'
      };
    }
  };
}
