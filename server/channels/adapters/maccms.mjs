// MacCMS uses server-defined page sizes and separate line/episode delimiters.
function mediaUrl(value) {
  try {
    const u = new URL(value);
    if (['https:', 'http:'].includes(u.protocol) && !u.username && !u.password) return u.href;
  } catch {}
  return '';
}

function episodes(row) {
  const tracks = String(row.vod_play_url || '').split('$$$');
  const names = String(row.vod_play_from || '').split('$$$');
  const out = [];
  const namesWithHls = names.some(n=>/m3u8/i.test(n));
  tracks.forEach((track, i) => {
    if (namesWithHls && !/m3u8/i.test(names[i])) return;
    for (const part of track.split('#')) {
      const entry = part.trim();
      const div = /^https?:\/\//i.test(entry) ? -1 : entry.indexOf('$');
      const url = mediaUrl(entry.slice(div + 1).trim());
      if (!url) continue;
      const label = div > 0 ? entry.slice(0, div) : '正片';
      const prefix = tracks.length > 1 ? (names[i] || '线路' + (i + 1)) + ' · ' : '';
      out.push({ ep: String(out.length + 1), title: prefix + label, url });
    }
  });
  return out;
}

function item(row) {
  return {
    id: String(row.vod_id), title: String(row.vod_name || ''),
    cover: mediaUrl(row.vod_pic), author: String(row.vod_actor || ''),
    tags: String(row.vod_tag || row.type_name || '').split(/[,，]/).filter(Boolean),
    duration: String(row.vod_duration || ''), durationSec: 0,
    description: String(row.vod_blurb || row.vod_content || '').replace(/<[^>]*>/g, '')
  };
}

export function createMacCmsAdapter(cfg) {
  const base = new URL(cfg.apiUrl);
  if (base.protocol !== 'https:') throw new Error('MacCMS API 需要 HTTPS');
  if (!cfg.allowedMediaHosts?.length) throw new Error('请指定媒体域名白名单');
  const cache = new Map();
  const rows = new Map();
  async function request(params) {
    const u = new URL(base);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const hit = cache.get(u.href);
    if (hit?.expires > Date.now()) return hit.data;
    const res = await fetch(u, { signal: AbortSignal.timeout(15000), redirect: 'error',
      headers: { Accept: 'application/json', 'User-Agent': cfg.userAgent || 'Mozilla/5.0' } });
    if (!res.ok) throw new Error('MacCMS HTTP ' + res.status);
    const data = await res.json();
    if (!Array.isArray(data.list) || Number(data.code) === 0) throw new Error('MacCMS 响应异常');
    if (cache.size >= 80) cache.delete(cache.keys().next().value);
    if (cfg.cacheRows && params.ac === 'detail') for (const row of data.list) {
      rows.set(String(row.vod_id), {row, until:Date.now()+90000});
      if (rows.size>800) rows.delete(rows.keys().next().value);
    }
    cache.set(u.href, { data, expires: Date.now() + 1000 * (cfg.cacheTtlSec ?? 120) });
    return data;
  }
  async function find(id) {
    if (!/^\d+$/.test(id)) return null;
    const hit = rows.get(String(id));
    if (hit?.until>Date.now()) return hit.row;
    return (await request({ ac: 'detail', ids: id })).list.find(x => String(x.vod_id) === String(id));
  }
  return {
    async getCategories() {
      const cats = cfg.categories || (await request({})).class || [];
      return [{ id: 'all', name: cfg.defaultCategory ? '推荐' : '全部' }, ...cats.map(c => ({
        id: String(c.type_id ?? c.id), name: c.type_name ?? c.name
      })).filter(c => /^\d+$/.test(c.id))];
    },
    async list({ category = 'all', q = '', page = 1 } = {}) {
      const params = { ac: 'detail', pg: Math.max(1, Math.floor(Number(page) || 1)) };
      if (/^\d+$/.test(category)) params.t = category;
      if (!q.trim() && !params.t && cfg.defaultCategory) params.t = cfg.defaultCategory;
      if (q.trim()) params.wd = q.trim();
      const data = await request(params);
      // Some search endpoints report the unfiltered total even on the final page.
      const current = Number(data.page) || params.pg;
      const size = Number(data.limit) || data.list.length;
      const end = data.list.length < size;
      return { items: data.list.map(item), size, page: current,
        total: end ? (current - 1) * size + data.list.length : Number(data.total) || data.list.length,
        pagecount: end ? current : Number(data.pagecount) || 1 };
    },
    async detail(id) {
      const row = await find(id);
      if (!row) return null;
      return { ...item(row), episodes: episodes(row).map(({ ep, title }) => ({ ep, title })), related: [] };
    },
    async play(id, ep = '1') {
      const row = await find(id);
      const match = row && episodes(row).find(e => e.ep === String(ep));
      if (!match) throw new Error('该集没有可播放地址');
      return { url: match.url, preferProxy: !!cfg.proxyMedia, duration: 0 };
    },
    async health() {
      const start = Date.now();
      const data = await this.list();
      return { ok: !!data.items.length, count: data.total, latencyMs: Date.now() - start, detail: '列表检测' };
    }
  };
}
