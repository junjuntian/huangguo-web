// 通用公开分页 API 适配器（adapter: "paginated-api"）
// 适用于标准 REST/JSON 分页接口，字段映射与 URL 模板均可通过配置自定义。

function getByPath(obj, pathStr) {
  if (!obj || !pathStr) return undefined;
  return String(pathStr).split('.').reduce((cur, key) => (cur && cur[key] !== undefined ? cur[key] : undefined), obj);
}

function renderUrl(tpl, vars) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(vars[k] !== undefined ? String(vars[k]) : ''));
}

export function createPaginatedApiAdapter(cfg) {
  const ttlMs = Math.max(15, Number(cfg.cacheTtlSec || 120)) * 1000;
  const timeoutMs = Math.max(3000, Number(cfg.timeoutMs || 15000));
  const map = Object.assign({
    itemsPath: 'items',
    totalPath: 'total',
    pagesPath: 'pagecount',
    detailPath: 'data',
    idField: 'id',
    titleField: 'title',
    coverField: 'cover',
    authorField: 'author',
    tagsField: 'tags',
    durationField: 'duration',
    descField: 'description',
    playUrlField: 'playUrl'
  }, cfg.mapping || {});

  const respCache = new Map();

  function buildHeaders() {
    const h = {
      'Accept': 'application/json, text/plain, */*',
      'User-Agent': cfg.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
      ...(cfg.headers || {})
    };
    if (cfg.referer && !h.Referer) h.Referer = cfg.referer;
    return h;
  }

  async function fetchJson(url, bypassCache = false) {
    const now = Date.now();
    if (!bypassCache && respCache.has(url)) {
      const hit = respCache.get(url);
      if (now - hit.at < ttlMs) return hit.data;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const r = await fetch(url, { headers: buildHeaders(), signal: controller.signal });
      if (!r.ok) throw new Error(`API 返回 HTTP ${r.status}`);
      const data = await r.json();
      respCache.set(url, { at: Date.now(), data });
      if (respCache.size > 120) {
        const firstKey = respCache.keys().next().value;
        respCache.delete(firstKey);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  function normalizeItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(getByPath(raw, map.idField) ?? '').trim();
    const title = String(getByPath(raw, map.titleField) ?? '').trim();
    if (!id || !title) return null;
    const rawTags = getByPath(raw, map.tagsField);
    const tags = Array.isArray(rawTags) ? rawTags.map((t) => String(t)).filter(Boolean) : [];
    return {
      id,
      title,
      cover: String(getByPath(raw, map.coverField) ?? ''),
      author: String(getByPath(raw, map.authorField) ?? ''),
      tags,
      duration: String(getByPath(raw, map.durationField) ?? ''),
      description: String(getByPath(raw, map.descField) ?? ''),
      playUrl: String(getByPath(raw, map.playUrlField) ?? '')
    };
  }

  const itemMemo = new Map();

  return {
    type: 'paginated-api',
    async getCategories() {
      const cats = Array.isArray(cfg.categories) && cfg.categories.length
        ? cfg.categories
        : [{ id: 'all', name: '全部' }];
      return cats.map((c) => ({ id: String(c.id), name: String(c.name || c.id) }));
    },
    async list({ category = 'all', q = '', page = 1, size = 36 }) {
      const safePage = Math.max(1, Number(page) || 1);
      const safeSize = Math.min(100, Math.max(1, Number(size) || 36));
      const tpl = q && cfg.searchUrlTemplate ? cfg.searchUrlTemplate : cfg.listUrlTemplate;
      if (!tpl) throw new Error('paginated-api 缺少 listUrlTemplate');

      const url = renderUrl(tpl, { category, q, page: safePage, size: safeSize });
      const raw = await fetchJson(url);
      const arr = getByPath(raw, map.itemsPath) || (Array.isArray(raw) ? raw : []);
      const items = [];
      for (const row of arr) {
        const it = normalizeItem(row);
        if (!it) continue;
        itemMemo.set(it.id, it);
        items.push({
          id: it.id, title: it.title, cover: it.cover, author: it.author,
          tags: it.tags, duration: it.duration, description: it.description
        });
      }
      const total = Number(getByPath(raw, map.totalPath)) || items.length;
      const pagecount = Number(getByPath(raw, map.pagesPath)) || Math.max(1, Math.ceil(total / safeSize));
      return { items, total, page: safePage, pagecount, size: safeSize };
    },
    async detail(id) {
      const sid = String(id);
      if (cfg.detailUrlTemplate) {
        const url = renderUrl(cfg.detailUrlTemplate, { id: sid });
        const raw = await fetchJson(url);
        const node = map.detailPath ? (getByPath(raw, map.detailPath) || raw) : raw;
        const it = normalizeItem(node);
        if (it) {
          itemMemo.set(it.id, it);
          return {
            ...it,
            episodes: Array.isArray(node.episodes) && node.episodes.length
              ? node.episodes.map((e, i) => ({ ep: String(e.ep || e.ep_num || (i + 1)), title: e.title || `第${i + 1}集`, url: e.url || '' }))
              : [{ ep: '1', title: '正片', url: it.playUrl || '' }],
            related: []
          };
        }
      }
      const cached = itemMemo.get(sid);
      if (!cached) return null;
      return {
        ...cached,
        episodes: [{ ep: '1', title: '正片', url: cached.playUrl || '' }],
        related: []
      };
    },
    async play(id, ep = '1') {
      const sid = String(id);
      if (cfg.playUrlTemplate) {
        const url = renderUrl(cfg.playUrlTemplate, { id: sid, ep });
        const raw = await fetchJson(url, true);
        const playUrl = String(getByPath(raw, map.playUrlField) || raw?.url || raw?.data?.url || '');
        if (!playUrl) throw new Error('播放接口未返回有效地址');
        return { url: playUrl, preferProxy: !!cfg.proxyMedia, referer: cfg.referer || '', duration: 0 };
      }
      const det = await this.detail(sid);
      const matchedEp = det?.episodes?.find((e) => String(e.ep) === String(ep));
      const playUrl = (matchedEp && matchedEp.url) || det?.playUrl || '';
      if (!playUrl) throw new Error('详情中未包含播放地址');
      return { url: playUrl, preferProxy: !!cfg.proxyMedia, referer: cfg.referer || '', duration: 0 };
    },
    async health() {
      const t0 = Date.now();
      const res = await this.list({ category: 'all', page: 1, size: 3 });
      return {
        ok: Array.isArray(res.items),
        latencyMs: Date.now() - t0,
        count: res.total || res.items.length,
        detail: `返回 ${res.items.length} 条（总计 ${res.total}）`
      };
    }
  };
}
