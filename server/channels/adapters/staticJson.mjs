// 通用静态 JSON 索引适配器（adapter: "static-json"）
// 支持两种常见静态索引结构：
// 1. 二维数组：[id, title, author, tags, duration, description]
// 2. 对象数组：[{ id, title, author, tags, duration, description, cover, playUrl, category }]

const norm = (s) => (typeof s === 'string' ? s.trim() : '');
const fold = (s) => norm(s).normalize('NFKC').toLowerCase();
const tokenize = (s) => fold(s).split(/\s+/).filter(Boolean);

function parseDurationSec(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.floor(v));
  const parts = norm(v).split(':').map(Number);
  if (parts.length < 2 || parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

function renderTemplate(tpl, vars) {
  if (!tpl) return '';
  return String(tpl).replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
}

function normalizeRow(raw, cfg) {
  let id = '', title = '', author = '', tags = [], duration = '', description = '', cover = '', playUrl = '', category = '';
  if (Array.isArray(raw)) {
    id = String(raw[0] ?? '').trim();
    title = norm(raw[1]);
    author = norm(raw[2]);
    tags = Array.isArray(raw[3]) ? raw[3].map(norm).filter(Boolean) : [];
    duration = raw[4] ?? '';
    description = norm(raw[5]);
  } else if (raw && typeof raw === 'object') {
    id = String(raw.id ?? raw.vod_id ?? '').trim();
    title = norm(raw.title ?? raw.name ?? '');
    author = norm(raw.author ?? raw.creator ?? '');
    tags = Array.isArray(raw.tags) ? raw.tags.map(norm).filter(Boolean) : [];
    duration = raw.duration ?? raw.durationSec ?? '';
    description = norm(raw.description ?? raw.desc ?? '');
    cover = norm(raw.cover ?? raw.pic ?? '');
    playUrl = norm(raw.playUrl ?? raw.url ?? raw.stream ?? '');
    category = norm(raw.category ?? '');
  }
  if (!id || !title) return null;

  const vars = { id, mediaBase: String(cfg.mediaBase || '').replace(/\/+$/, ''), site: String(cfg.site || '').replace(/\/+$/, '') };
  const resolvedCover = cover || renderTemplate(cfg.coverTemplate || '{mediaBase}/{id}/cover.jpg', vars);
  const resolvedPlay = playUrl || renderTemplate(cfg.playTemplate || '{mediaBase}/{id}/index.m3u8', vars);
  const durationSec = parseDurationSec(duration);

  return {
    id,
    title,
    author,
    tags,
    category: category || tags[0] || '',
    duration: typeof duration === 'string' && duration ? duration : (durationSec ? `${Math.floor(durationSec / 60)}:${String(durationSec % 60).padStart(2, '0')}` : ''),
    durationSec,
    description,
    cover: resolvedCover,
    playUrl: resolvedPlay,
    _search: {
      title: fold(title),
      author: fold(author),
      tags: tags.map(fold),
      desc: fold(description)
    }
  };
}

function scoreItem(item, word) {
  const s = item._search;
  let score = 0;
  if (s.author === word) score += 8;
  else if (s.author.includes(word)) score += 3;
  if (s.tags.includes(word)) score += 6;
  else if (s.tags.some((t) => t.includes(word))) score += 2;
  if (s.title.includes(word)) score += 4;
  if (score === 0 && s.desc.includes(word)) score += 1;
  return score;
}

export function createStaticJsonAdapter(cfg) {
  const ttlMs = Math.max(60, Number(cfg.cacheTtlSec || 1800)) * 1000;
  const timeoutMs = Math.max(3000, Number(cfg.timeoutMs || 25000));
  let cache = { at: 0, items: null, byId: null, categories: [], inflight: null };

  function buildHeaders() {
    const h = {
      'Accept': 'application/json, text/plain, */*',
      'User-Agent': cfg.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
      ...(cfg.headers || {})
    };
    if (cfg.referer && !h.Referer) h.Referer = cfg.referer;
    return h;
  }

  async function loadIndex(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cache.items && (now - cache.at) < ttlMs) {
      return cache;
    }
    if (cache.inflight) return cache.inflight;

    cache.inflight = (async () => {
      // The inline branch can finish before the assignment above returns.
      // Give all callers the same pending promise before replacing cache.
      await Promise.resolve();
      try {
        let rawData;
        if (Array.isArray(cfg.inlineItems)) {
          rawData = cfg.inlineItems;
        } else {
          if (!cfg.indexUrl) throw new Error('static-json 缺少 indexUrl');
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const r = await fetch(cfg.indexUrl, { headers: buildHeaders(), signal: controller.signal });
            if (!r.ok) throw new Error(`索引接口返回 HTTP ${r.status}`);
            rawData = await r.json();
          } finally {
            clearTimeout(timer);
          }
        }

        const listRaw = Array.isArray(rawData) ? rawData : (Array.isArray(rawData?.items) ? rawData.items : []);
        const items = [];
        const byId = new Map();
        const tagCounts = new Map();

        for (const row of listRaw) {
          const it = normalizeRow(row, cfg);
          if (!it || byId.has(it.id)) continue;
          byId.set(it.id, it);
          items.push(it);
          for (const t of it.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
        }

        const topTags = Array.from(tagCounts.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 24)
          .map(([name, count]) => ({ id: name, name, count }));

        cache = {
          at: Date.now(),
          items,
          byId,
          categories: [{ id: 'all', name: '全部', count: items.length }, ...topTags],
          inflight: null
        };
        return cache;
      } catch (err) {
        cache.inflight = null;
        if (cache.items) return cache; // stale-if-error
        throw err;
      }
    })();

    return cache.inflight;
  }

  function toPublicItem(it) {
    return {
      id: it.id,
      title: it.title,
      author: it.author,
      tags: it.tags,
      duration: it.duration,
      durationSec: it.durationSec,
      description: it.description,
      cover: it.cover
    };
  }

  return {
    type: 'static-json',
    async getCategories() {
      const idx = await loadIndex();
      return idx.categories;
    },
    async list({ category = 'all', q = '', page = 1, size = 36 }) {
      const idx = await loadIndex();
      let pool = idx.items;

      if (category && category !== 'all') {
        const catFold = fold(category);
        pool = pool.filter((it) => it._search.tags.includes(catFold) || fold(it.category) === catFold || it._search.author === catFold);
      }

      const words = tokenize(q);
      if (words.length) {
        const scored = [];
        for (let i = 0; i < pool.length; i++) {
          let total = 0;
          let miss = false;
          for (const w of words) {
            const sc = scoreItem(pool[i], w);
            if (sc === 0) { miss = true; break; }
            total += sc;
          }
          if (!miss) scored.push({ it: pool[i], total, order: i });
        }
        scored.sort((a, b) => b.total - a.total || a.order - b.order);
        pool = scored.map((s) => s.it);
      }

      const total = pool.length;
      const safeSize = Math.min(100, Math.max(1, Number(size) || 36));
      const pagecount = Math.max(1, Math.ceil(total / safeSize));
      const safePage = Math.min(pagecount, Math.max(1, Number(page) || 1));
      const start = (safePage - 1) * safeSize;
      const items = pool.slice(start, start + safeSize).map(toPublicItem);

      return { items, total, page: safePage, pagecount, size: safeSize };
    },
    async detail(id) {
      const idx = await loadIndex();
      const it = idx.byId.get(String(id));
      if (!it) return null;
      const related = idx.items
        .filter((x) => x.id !== it.id && (x.author && x.author === it.author || x.tags.some((t) => it.tags.includes(t))))
        .slice(0, 8)
        .map(toPublicItem);
      return {
        ...toPublicItem(it),
        episodes: [{ ep: '1', title: '正片', duration: it.durationSec }],
        related: related.length ? related : idx.items.filter((x) => x.id !== it.id).slice(0, 8).map(toPublicItem)
      };
    },
    async play(id) {
      const idx = await loadIndex();
      const it = idx.byId.get(String(id));
      if (!it || !it.playUrl) throw new Error('未找到对应的播放地址');
      return {
        url: it.playUrl,
        preferProxy: !!cfg.proxyMedia,
        referer: cfg.referer || '',
        duration: it.durationSec
      };
    },
    async health() {
      const t0 = Date.now();
      const idx = await loadIndex(true);
      return {
        ok: idx.items.length > 0,
        latencyMs: Date.now() - t0,
        count: idx.items.length,
        detail: `已加载 ${idx.items.length} 条索引`
      };
    }
  };
}
