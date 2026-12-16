// 黄果短剧解析 Worker（Cloudflare Workers 免费档，ES Module 入口）
// 默认数据来源：https://huangguoai.io（可通过环境变量 SITE_URL 覆盖）
// 适配参考：jinshengchan/huangguo-fongmi、cluntop/tvbox(huangguo.py / huangguo2.py)
//
// 可通过 wrangler.toml [vars] 或 Cloudflare Dashboard 环境变量覆盖的配置：
// - SITE_URL: 上游源站地址（默认 https://huangguoai.io）
// - IMG_KEY / IMG_IV: 封面 AES-CBC 解密密钥与 IV
// - DX_PROTOCOL: 加密通道协议名（默认 dx150-edge-v1）
// - DX_PLAYBACK_ENDPOINT / DX_USER_ENDPOINT / DX_PUBLIC_ENDPOINT / DX_DYNAMIC_ENDPOINT
// - HLS_CDN_URLS: 逗号分隔的 hls.js CDN 地址列表
// - ALLOWED_ORIGINS: CORS 允许的 Origin（默认 *，可设逗号分隔白名单）
// - HG_SIG_SECRET: 可选，设置后对 /api/play 等业务接口启用 5 分钟窗口 HMAC-SHA256 签名校验

const DEFAULTS = {
  SITE_URL: 'https://huangguoai.io',
  UA: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
  IMG_KEY: 'f5d965df75336270',
  IMG_IV: '97b60394abc2fbe1',
  DX_PROTOCOL: 'dx150-edge-v1',
  DX_USER_ENDPOINT: '/api/user/request',
  DX_PLAYBACK_ENDPOINT: '/api/playback/request',
  DX_PUBLIC_ENDPOINT: '/api/public/request',
  DX_DYNAMIC_ENDPOINT: '/api/dynamic/request',
  HLS_CDN_URLS: 'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js,https://unpkg.com/hls.js@1.5.17/dist/hls.min.js',
  ALLOWED_ORIGINS: '*'
};

const EMPTY_PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CATEGORIES = [
  { type_id: 'recommend', type_name: '精选推荐' },
  { type_id: 'ai-duanju', type_name: 'AI成人短剧' },
  { type_id: 'ai-manju', type_name: 'AI成人漫剧' },
  { type_id: 'ai-huanlian', type_name: 'AI换脸' },
  { type_id: 'ai-mogai', type_name: 'AI魔改' },
  { type_id: 'ranks', type_name: '排行榜' },
  { type_id: 'chigua', type_name: '黄果吃瓜' },
  { type_id: 'topics', type_name: '话题精选' }
];
const SORTS = [
  { n: '最新更新', v: 'latest' },
  { n: '当前热播', v: 'hot' },
  { n: '独家原创', v: 'original' },
  { n: '随机推荐', v: 'random' }
];
const RANKS = ['hot', 'recommend', 'potential'];
const CHIGUA = ['all', 'remen', 'yuanchuang'];

function readConfig(env) {
  const e = env || {};
  const str = (k, fallback) => {
    const v = e[k];
    return typeof v === 'string' && v.trim() ? v.trim() : fallback;
  };
  const site = str('SITE_URL', DEFAULTS.SITE_URL).replace(/\/+$/, '');
  const hlsCdns = str('HLS_CDN_URLS', DEFAULTS.HLS_CDN_URLS)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    site,
    ua: str('UPSTREAM_UA', DEFAULTS.UA),
    imgKey: str('IMG_KEY', DEFAULTS.IMG_KEY),
    imgIv: str('IMG_IV', DEFAULTS.IMG_IV),
    dxProtocol: str('DX_PROTOCOL', DEFAULTS.DX_PROTOCOL),
    dxEp: {
      user: str('DX_USER_ENDPOINT', DEFAULTS.DX_USER_ENDPOINT),
      playback: str('DX_PLAYBACK_ENDPOINT', DEFAULTS.DX_PLAYBACK_ENDPOINT),
      public: str('DX_PUBLIC_ENDPOINT', DEFAULTS.DX_PUBLIC_ENDPOINT),
      dynamic: str('DX_DYNAMIC_ENDPOINT', DEFAULTS.DX_DYNAMIC_ENDPOINT)
    },
    hlsCdns: hlsCdns.length ? hlsCdns : DEFAULTS.HLS_CDN_URLS.split(','),
    allowedOrigins: str('ALLOWED_ORIGINS', DEFAULTS.ALLOWED_ORIGINS),
    sigSecret: str('HG_SIG_SECRET', '')
  };
}

function buildCors(request, cfg) {
  const allowed = cfg.allowedOrigins;
  let allowOrigin = '*';
  if (allowed && allowed !== '*') {
    const list = allowed.split(',').map((s) => s.trim()).filter(Boolean);
    const reqOrigin = request.headers.get('Origin') || '';
    if (reqOrigin && list.includes(reqOrigin)) allowOrigin = reqOrigin;
    else allowOrigin = list[0] || '*';
  }
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Accept,X-HG-Ts,X-HG-Sig,X-HG-Proof'
  };
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { ...cors, 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store' }
  });
}

function abs(u, site) {
  if (!u) return '';
  if (u.indexOf('//') === 0) return 'https:' + u;
  if (u.charAt(0) === '/') return site + u;
  return u;
}
function stripSrOnly(s) {
  return String(s || '').replace(/<span[^>]*class="[^"]*sr-only[^"]*"[^>]*>[\s\S]*?<\/span>/gi, '');
}
function stripTags(s) {
  return String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}
function cleanTitle(s) {
  let t = stripTags(stripSrOnly(s));
  t = t.replace(/全集在线观看/g, '');
  t = t.replace(/[-–—|]\s*黄果短剧(吃瓜社区|社区)?\s*$/, '');
  t = t.replace(/黄果吃瓜侠\s*[·•]\s*\d{4}-\d{2}-\d{2}\s*[·•]\s*[^\s]*/g, '');
  t = t.replace(/吃瓜社区/g, '');
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}
function epTitle(n) {
  return '第' + String(n).replace(/[^0-9]/g, '') + '集';
}
function isRealImage(u) {
  if (!u) return false;
  if (/cover-placeholder|logo-huangguo|\.svg|mc\.yandex|google-analytics|pixel|tracker|\/icons\//i.test(u)) return false;
  return /\.(jpg|jpeg|png|webp)(\?|$)/i.test(u);
}
function magic(b) {
  if (!b || b.length < 3) return '';
  if (b[0] === 255 && b[1] === 216) return 'image/jpeg';
  if (b[0] === 137 && b[1] === 80 && b[2] === 78) return 'image/png';
  if (b[0] === 82 && b[1] === 73) return 'image/webp';
  if (b[0] === 71 && b[1] === 73) return 'image/gif';
  return '';
}

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
  return Array.from(sig).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifySignature(request, url, cfg) {
  if (!cfg.sigSecret) return { ok: true };
  const tsHeader = request.headers.get('X-HG-Ts') || '';
  const sigHeader = (request.headers.get('X-HG-Sig') || '').toLowerCase();
  if (!tsHeader || !sigHeader) return { ok: false, reason: 'sig:missing' };
  const ts = Number(tsHeader);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'sig:bad_ts' };
  const nowWin = Math.floor(Date.now() / 1000 / 300);
  const reqWin = Math.floor(ts / 300);
  if (Math.abs(nowWin - reqWin) > 1) return { ok: false, reason: 'sig:expired' };
  const expected = await hmacHex(cfg.sigSecret, reqWin + '\n' + url.pathname + url.search);
  if (expected !== sigHeader) return { ok: false, reason: 'sig:mismatch' };
  return { ok: true };
}

async function upstreamRequest(u, type, cfg) {
  try {
    const r = await fetch(u, {
      headers: {
        'User-Agent': cfg.ua,
        'Referer': cfg.site + '/',
        'Accept': type === 'json' ? 'application/json, text/plain, */*' : 'text/html,application/xhtml+xml,*/*;q=0.8'
      }
    });
    if (!r.ok) return type === 'json' ? null : '';
    if (type === 'json') {
      try { return await r.json(); } catch (e) { return null; }
    }
    return await r.text();
  } catch (e) {
    return type === 'json' ? null : '';
  }
}
const getHtml = (u, cfg) => upstreamRequest(u, 'html', cfg);
const getJson = (u, cfg) => upstreamRequest(u, 'json', cfg);

async function aesDecrypt(bytes, cfg) {
  if (!bytes || !bytes.length || bytes.length % 16) return null;
  try {
    const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(cfg.imgKey), 'AES-CBC', false, ['decrypt']);
    const p = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: new TextEncoder().encode(cfg.imgIv) }, k, bytes));
    const n = p[p.length - 1];
    if (n > 0 && n <= 16 && p.slice(-n).every((x) => x === n)) return p.slice(0, -n);
    return p;
  } catch (e) {
    return null;
  }
}
function imageProxy(u, site) {
  return isRealImage(u) ? '/media?url=' + encodeURIComponent(abs(u, site)) : '';
}
function buildRemarks(it) {
  if (!it) return '';
  const parts = [];
  if (it.is_finished) {
    const n = Number(it.total_episodes || it.episode_count || 0);
    parts.push(n ? '全' + n + '集' : '已完结');
  } else if (it.episode_count) {
    parts.push('更新至' + it.episode_count + '集');
  }
  if (it.score) parts.push(it.score + '分');
  if (Array.isArray(it.tags) && it.tags.length) parts.push(it.tags.slice(0, 3).join('·'));
  return parts.join(' · ');
}
function fromApiItem(it, site) {
  return {
    vod_id: String(it.id || it.video_id || ''),
    vod_name: cleanTitle(it.title || ''),
    vod_pic: imageProxy(it.cover || '', site),
    vod_remarks: buildRemarks(it),
    vod_score: it.score || 0,
    vod_hot: it.hot || 0,
    vod_tags: it.tags || [],
    vod_desc: it.description || '',
    vod_episode_count: it.episode_count || 0,
    vod_finished: !!it.is_finished,
    vod_original: !!it.is_original,
    vod_created: it.created_at || ''
  };
}
function fromRankItem(it, site) {
  const o = fromApiItem(it, site);
  o.vod_id = String(it.video_id || it.id || '');
  if (it.rank) o.vod_remarks = ('#' + it.rank + ' ' + (it.metric_label || '') + (it.metric_value || '') + ' · ' + o.vod_remarks).replace(/ · $/, '');
  return o;
}

// 按容器块边界切分，避免跨卡片串行
function splitBlocks(html, cls) {
  const starts = [];
  const re = new RegExp('<div[^>]*class="[^"]*\\b' + cls + '\\b[^"]*"[^>]*>', 'g');
  let m;
  while ((m = re.exec(html))) starts.push(m.index);
  const out = [];
  for (let i = 0; i < starts.length; i++) out.push(html.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : Math.min(html.length, starts[i] + 8000)));
  return out;
}
function parseCards(html, site) {
  const blocks = splitBlocks(html, 'hg-drama-card');
  const out = [];
  const seen = {};
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const lm = b.match(/href="([^"]*\/video\/(\d+)\/)"/) || b.match(/href="([^"]*\/detail\/(\d+)\/)"/);
    if (!lm) continue;
    const id = lm[2];
    if (seen[id]) continue;
    const tm = b.match(/class="[^"]*hg-drama-card__title[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    let name = tm ? cleanTitle(tm[1]) : '';
    if (!name) {
      const am = b.match(/<img[^>]+alt="([^"]+)"/i);
      if (am) name = cleanTitle(am[1]);
    }
    if (!name || /^\d+$/.test(name)) continue;
    const pics = [];
    const ri = /(?:data-src|data-original|src)="([^"]+)"/gi;
    let x;
    while ((x = ri.exec(b))) if (isRealImage(x[1])) pics.push(x[1]);
    const em = b.match(/hg-drama-card__episode[^>]*>([\s\S]*?)<\/span>/i);
    const sm = b.match(/hg-drama-card__score[^>]*>([\s\S]*?)<\/span>/i);
    const dm = b.match(/hg-drama-card__desc[^>]*>([\s\S]*?)<\/p>/i);
    seen[id] = 1;
    out.push({
      vod_id: id,
      vod_name: name,
      vod_pic: imageProxy(pics[0] || '', site),
      vod_remarks: [em && cleanTitle(em[1]), sm && cleanTitle(sm[1])].filter(Boolean).join(' · '),
      vod_tags: [],
      vod_desc: dm ? cleanTitle(dm[1]) : ''
    });
  }
  return out;
}
function parseRankCards(html, site) {
  const blocks = splitBlocks(html, 'hg-rank-item');
  const out = [];
  const seen = {};
  const src = blocks.length ? blocks : [html];
  for (let i = 0; i < src.length; i++) {
    const b = src[i];
    const lm = b.match(/href="([^"]*\/detail\/(\d+)\/)"/);
    if (!lm) continue;
    const id = lm[2];
    if (seen[id]) continue;
    const tm = b.match(/hg-rank-item__title[^>]*>([\s\S]*?)<\/a>/i) || b.match(/<a[^>]*>([\s\S]*?)<\/a>/i);
    const name = cleanTitle(tm ? tm[1] : '');
    if (!name || name.length > 80) continue;
    const pics = [];
    const ri = /(?:data-src|data-original|src)="([^"]+)"/gi;
    let x;
    while ((x = ri.exec(b))) if (isRealImage(x[1])) pics.push(x[1]);
    const tg = b.match(/hg-rank-item__tags[^>]*>([\s\S]*?)<\/[a-z]+>/i);
    seen[id] = 1;
    out.push({ vod_id: id, vod_name: name, vod_pic: imageProxy(pics[0] || '', site), vod_remarks: tg ? cleanTitle(tg[1]) : '排行榜', vod_tags: [], vod_desc: '' });
  }
  return out;
}
function parseChigua(html, site) {
  const starts = [];
  const re = /<a[^>]*class="[^"]*hg-post-card[^"]*"[^>]*>/g;
  let m;
  while ((m = re.exec(html))) starts.push(m.index);
  const out = [];
  const seen = {};
  for (let i = 0; i < starts.length; i++) {
    const b = html.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : Math.min(html.length, starts[i] + 6000));
    const hm = b.match(/href="\/archives\/(\d+)\//);
    if (!hm) continue;
    const pid = hm[1];
    if (seen[pid]) continue;
    const tm = b.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
    const name = cleanTitle(tm ? tm[1] : '');
    if (!name || name.length > 120) continue;
    const im = b.match(/<img[^>]+data-src="([^"]+)"/i) || b.match(/<img[^>]+src="([^"]+)"/i);
    const mm = b.match(/hg-post-card__meta[^>]*>([\s\S]*?)<\/p>/i);
    seen[pid] = 1;
    out.push({ vod_id: 'archives_' + pid, vod_name: name, vod_pic: imageProxy(im ? im[1] : '', site), vod_remarks: mm ? cleanTitle(mm[1]) : '吃瓜', vod_tags: [], vod_desc: '' });
  }
  return out;
}
function parseEpisodes(id, html, site) {
  const list = [{ ep: '1', url: site + '/video/' + id + '/', title: epTitle(1) }];
  const seen = { '1': 1 };
  const re = new RegExp('href="([^"]*\\/video\\/' + id + '\\/ep-(\\d+)\\/)"', 'gi');
  let m;
  while ((m = re.exec(html))) {
    const n = m[2];
    if (!seen[n]) {
      seen[n] = 1;
      list.push({ ep: n, url: abs(m[1], site), title: epTitle(n) });
    }
  }
  return list.sort((a, b) => Number(a.ep) - Number(b.ep));
}
function coverOf(html) {
  const m = html.match(/id=["']videoInitialData["'][^>]*>([\s\S]*?)<\/script>/i);
  if (m) {
    try {
      const d = JSON.parse(m[1]);
      if (isRealImage(d.coverSrc)) return d.coverSrc;
    } catch (e) {}
  }
  const og = html.match(/<meta[^>]+(?:property|name)=["']og:image["'][^>]+content=["']([^"']+)["']/i);
  return og && isRealImage(og[1]) ? og[1] : '';
}

async function category(tid, sort, page, size, cfg) {
  const api = await getJson(cfg.site + '/api/videos/category/' + encodeURIComponent(tid) + '?page=' + page + '&size=' + size + '&sort=' + encodeURIComponent(sort), cfg);
  if (api && api.data && Array.isArray(api.data.items) && api.data.items.length) {
    const p = api.data.pagination || {};
    return { list: api.data.items.map((it) => fromApiItem(it, cfg.site)), page: p.page || page, pagecount: p.pages || 1, total: p.total || api.data.items.length, limit: p.size || size, source: 'api' };
  }
  const html = await getHtml(cfg.site + '/' + tid + ('/' + (page > 1 ? page + '/' : '')), cfg);
  const cards = parseCards(html, cfg.site);
  const pm = html.match(/data-panel-total="(\d+)"/);
  const total = pm ? Number(pm[1]) : 0;
  return { list: cards, page, pagecount: total ? Math.max(1, Math.ceil(total / size)) : 1, total: total || cards.length, limit: size, source: 'html' };
}
async function ranks(type, page, size, cfg) {
  const api = await getJson(cfg.site + '/api/ranks/' + encodeURIComponent(type) + '?page=' + page + '&size=' + size, cfg);
  if (api && api.data && Array.isArray(api.data.items) && api.data.items.length) {
    const p = api.data.pagination || {};
    return { list: api.data.items.map((it) => fromRankItem(it, cfg.site)), page: p.page || page, pagecount: p.pages || 1, total: p.total || api.data.items.length, limit: p.size || size, source: 'api' };
  }
  const html = await getHtml(cfg.site + '/ranks/' + (type || 'hot') + ('/' + (page > 1 ? page + '/' : '')), cfg);
  const cards = parseRankCards(html, cfg.site);
  return { list: cards.slice(0, size), page, pagecount: 1, total: cards.length, limit: size, source: 'html' };
}
async function topics(slug, page, size, cfg) {
  if (!slug) {
    const api = await getJson(cfg.site + '/api/topics', cfg);
    const items = (api && api.data && api.data.items) || [];
    return {
      list: items.map((t) => ({
        vod_id: 'topic_' + t.slug,
        vod_name: cleanTitle(t.title),
        vod_pic: imageProxy(t.cover || '', cfg.site),
        vod_remarks: t.video_count + '部',
        vod_tags: [],
        vod_desc: t.intro || ''
      })),
      page: 1, pagecount: 1, total: items.length, limit: size, source: 'api'
    };
  }
  const html = await getHtml(cfg.site + '/topics/' + encodeURIComponent(slug) + '/' + (page > 1 ? '?page=' + page : ''), cfg);
  const cards = parseCards(html, cfg.site);
  const pm = html.match(/data-pages="(\d+)"/);
  return { list: cards.slice(0, size), page, pagecount: pm ? Number(pm[1]) : 1, total: cards.length, limit: size, source: 'html' };
}
async function chigua(cate, page, size, cfg) {
  const base = cate && cate !== 'all' ? '/chigua/' + encodeURIComponent(cate) : '/chigua';
  const html = await getHtml(cfg.site + base + '/' + (page > 1 ? 'page/' + page + '/' : ''), cfg);
  const out = parseChigua(html, cfg.site);
  const pm = html.match(/data-pages="(\d+)"/);
  return { list: out.slice(0, size), page, pagecount: pm ? Number(pm[1]) : 1, total: out.length, limit: size, source: 'html' };
}
async function detail(id, cfg) {
  if (/^archives_/.test(id)) {
    const pid = id.replace('archives_', '');
    const html = await getHtml(cfg.site + '/archives/' + pid + '/', cfg);
    const h1 = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1];
    const tt = (html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1];
    let name = cleanTitle(h1 || tt);
    if (!name) name = '吃瓜' + pid;
    let v = '';
    const vm = html.match(/<video[^>]+src="(https?:\/\/[^"]+)"/i) || html.match(/<iframe[^>]+src="(https?:\/\/[^"]+)"/i) || html.match(/(https?:\/\/[^\s"'<>]+\.(?:m3u8|mp4)[^\s"'<>]*)/i);
    if (vm) v = vm[1];
    return {
      list: [{
        vod_id: id, vod_name: name, vod_pic: imageProxy(coverOf(html), cfg.site),
        vod_remarks: '吃瓜', vod_desc: '', vod_tags: [],
        episodes: v ? [{ ep: '1', url: v, title: epTitle(1) }] : []
      }]
    };
  }
  const api = await getJson(cfg.site + '/api/videos/' + encodeURIComponent(id), cfg);
  if (api && api.data && api.data.id) {
    const d = api.data;
    const eps = (d.episodes || []).map((e) => {
      const n = String(e.ep_num);
      return {
        ep: n,
        url: n === '1' ? cfg.site + '/video/' + id + '/' : cfg.site + '/video/' + id + '/ep-' + n + '/',
        title: epTitle(n),
        duration: e.duration || 0
      };
    });
    const finalEps = eps.length
      ? eps
      : parseEpisodes(id, await getHtml(cfg.site + '/video/' + id + '/', cfg), cfg.site);
    return {
      list: [{
        vod_id: String(d.id),
        vod_name: cleanTitle(d.title || id),
        vod_pic: imageProxy(d.cover || '', cfg.site),
        vod_remarks: buildRemarks(d),
        vod_desc: d.description || '',
        vod_score: d.score || 0,
        vod_tags: d.tags || [],
        vod_year: (d.created_at || '').slice(0, 4),
        vod_episode_count: d.episode_count || finalEps.length,
        vod_finished: !!d.is_finished,
        vod_original: !!d.is_original,
        vod_created: d.created_at || '',
        vod_author: (d.author && d.author.name) || '',
        vod_hot: (d.counts && d.counts.hot) || d.hot || 0,
        vod_play_count: (d.counts && d.counts.play) || 0,
        vod_like: (d.counts && d.counts.like) || 0,
        vod_collect: (d.counts && d.counts.collect) || 0,
        episodes: finalEps,
        source: 'api'
      }]
    };
  }
  const html = await getHtml(cfg.site + '/video/' + id + '/', cfg);
  const fallbackEps = parseEpisodes(id, html, cfg.site);
  return {
    list: [{
      vod_id: id,
      vod_name: cleanTitle((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1]) || id,
      vod_pic: imageProxy(coverOf(html), cfg.site),
      vod_remarks: '', vod_desc: '', vod_tags: [],
      episodes: fallbackEps,
      source: 'html'
    }]
  };
}
async function search(keyword, page, size, cfg) {
  const api = await getJson(cfg.site + '/api/search?keyword=' + encodeURIComponent(keyword) + '&page=' + page + '&size=' + size, cfg);
  if (api && api.data && Array.isArray(api.data.items) && api.data.items.length) {
    const p = api.data.pagination || {};
    return { list: api.data.items.map((it) => fromApiItem(it, cfg.site)), page: p.page || page, pagecount: p.pages || 1, total: p.total || api.data.items.length, limit: p.size || size, source: 'api' };
  }
  const html = await getHtml(cfg.site + '/search/video/' + encodeURIComponent(keyword) + '/', cfg);
  const cards = parseCards(html, cfg.site);
  return { list: cards, page, pagecount: 1, total: cards.length, limit: size, source: 'html' };
}

async function media(url, cfg, cors) {
  const fallback = () => new Response(EMPTY_PNG, { headers: { ...cors, 'content-type': 'image/png' } });
  if (!/^https?:\/\//i.test(url || '')) return fallback();
  let r = null;
  try {
    r = await fetch(url, { headers: { 'User-Agent': cfg.ua, 'Referer': cfg.site + '/' } });
  } catch (e) {
    return fallback();
  }
  if (!r || !r.ok) return fallback();
  const b = new Uint8Array(await r.arrayBuffer());
  const direct = magic(b);
  if (direct) return new Response(b, { headers: { ...cors, 'content-type': direct, 'cache-control': 'public,max-age=86400' } });
  const p = await aesDecrypt(b, cfg);
  const t = p ? magic(p) : '';
  if (p && t) return new Response(p, { headers: { ...cors, 'content-type': t, 'cache-control': 'public,max-age=86400' } });
  return fallback();
}
async function proxyRaw(url, origin, cfg, cors) {
  if (!/^https?:\/\//i.test(url || '')) return new Response(null, { status: 400, headers: cors });
  let r = null;
  try {
    r = await fetch(url, { headers: { 'User-Agent': cfg.ua, 'Referer': cfg.site + '/' } });
  } catch (e) {
    return new Response(null, { status: 502, headers: cors });
  }
  const ct = r.headers.get('content-type') || '';
  const buf = new Uint8Array(await r.arrayBuffer());
  if (new TextDecoder().decode(buf.slice(0, 7)) === '#EXTM3U') {
    let base = null;
    try { base = new URL(url); } catch (e) { base = null; }
    const rw = (href) => {
      let t = href;
      try { t = new URL(href, base).href; } catch (e) {}
      return origin + '/raw?url=' + encodeURIComponent(t);
    };
    const text = new TextDecoder().decode(buf).split('\n').map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.charAt(0) === '#') return line.replace(/URI="([^"]+)"/gi, (w, p1) => 'URI="' + rw(p1) + '"');
      return rw(t);
    }).join('\n');
    return new Response(text, { headers: { ...cors, 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' } });
  }
  return new Response(buf, { headers: { ...cors, 'content-type': ct || 'application/octet-stream', 'cache-control': 'public,max-age=3600' } });
}
async function hlsLib(cfg, cors) {
  for (let i = 0; i < cfg.hlsCdns.length; i++) {
    try {
      const r = await fetch(cfg.hlsCdns[i]);
      if (r.ok) {
        const b = await r.arrayBuffer();
        return new Response(b, { headers: { ...cors, 'content-type': 'application/javascript;charset=utf-8', 'cache-control': 'public,max-age=604800' } });
      }
    } catch (e) {}
  }
  return new Response('/* hls.js unavailable */', { status: 502, headers: { ...cors, 'content-type': 'application/javascript' } });
}
function m3u8Info(text) {
  let sec = 0;
  const re = /#EXTINF:([\d.]+)/g;
  let m;
  while ((m = re.exec(text))) sec += parseFloat(m[1]);
  return {
    duration: Math.round(sec * 10) / 10,
    segments: (text.match(/#EXTINF/g) || []).length,
    key: (text.match(/EXT-X-KEY:METHOD=([A-Z0-9-]+)/i) || [])[1] || '',
    master: /EXT-X-STREAM-INF/i.test(text)
  };
}

// ===== dx150-edge-v1 加密协议（站点 2026-11-09 起启用）=====
// 业务接口迁到 /api/{playback|public|dynamic|user}/request，内层才是真实 HTTP 请求。
// 握手：ECDH P-256 -> HKDF-SHA256 派生双密钥 -> AES-GCM 双向加密。
function dxB64u(b) { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function dxUb64u(v) { const s = atob(v.replace(/-/g, '+').replace(/_/g, '/')); const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; }
function dxUb64(v) { const s = atob(v); const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; }
function dxB64(b) { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return btoa(s); }
function dxNonce(seq) { const b = new Uint8Array(12); new DataView(b.buffer).setUint32(8, seq, false); return b; }

const dxSessions = {};

async function dxOpen(scope, cfg) {
  const enc = new TextEncoder();
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' };
  const pair = await crypto.subtle.generateKey(ecdh, false, ['deriveBits']);
  const pub = await crypto.subtle.exportKey('raw', pair.publicKey);
  const hr = await fetch(cfg.site + cfg.dxEp[scope], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': cfg.ua, 'Referer': cfg.site + '/' },
    body: JSON.stringify({ v: 1, type: 'hello', client_pub: dxB64u(new Uint8Array(pub)) })
  });
  if (!hr.ok) throw new Error('dx hello ' + hr.status);
  const hello = await hr.json();
  if (!hello || hello.v !== 1 || hello.type !== 'hello') throw new Error('dx bad hello');
  const sp = await crypto.subtle.importKey('raw', dxUb64u(hello.server_pub), ecdh, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: sp }, pair.privateKey, 256);
  const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const salt = dxUb64u(hello.salt);
  const info = [cfg.dxProtocol, scope, hello.site, hello.kid, hello.sid].join('\n');
  const mk = (d, o) => crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info + '\n' + d) }, hkdf, { name: 'AES-GCM', length: 256 }, false, [o]);
  const k = await Promise.all([mk('req', 'encrypt'), mk('res', 'decrypt')]);
  const lt = Math.floor(Date.now() / 1000);
  const s = { info, kid: hello.kid, sid: hello.sid, off: hello.server_time - lt, exp: lt + hello.expires_at - hello.server_time, seq: 0, rk: k[0], sk: k[1] };
  dxSessions[cfg.site + '|' + scope] = s;
  return s;
}
async function dxCall(scope, cfg, packet) {
  const enc = new TextEncoder();
  const key = cfg.site + '|' + scope;
  let s = dxSessions[key];
  if (!s || s.exp <= Math.floor(Date.now() / 1000) + 5) s = await dxOpen(scope, cfg);
  const seq = ++s.seq;
  const ts = Math.floor(Date.now() / 1000) + s.off;
  const iv = dxNonce(seq);
  const p = (d) => ({ name: 'AES-GCM', iv, additionalData: enc.encode([s.info, d, seq, ts].join('\n')) });
  const c = await crypto.subtle.encrypt(p('req'), s.rk, enc.encode(JSON.stringify({ request: packet })));
  const rr = await fetch(cfg.site + cfg.dxEp[scope], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': cfg.ua, 'Referer': cfg.site + '/' },
    body: JSON.stringify({ v: 1, type: 'call', kid: s.kid, sid: s.sid, seq, ts, ciphertext: dxB64u(new Uint8Array(c)) })
  });
  if (!rr.ok) {
    delete dxSessions[key];
    throw new Error('dx call ' + rr.status);
  }
  const j = await rr.json();
  const plain = await crypto.subtle.decrypt(p('res'), s.sk, dxUb64u(j.ciphertext));
  const inner = JSON.parse(new TextDecoder().decode(plain));
  return { status: inner.status, body: new TextDecoder().decode(dxUb64(inner.body)) };
}
function dxPacket(method, path, obj) {
  const bytes = new TextEncoder().encode(obj === undefined ? '' : JSON.stringify(obj));
  return { method, path, body: dxB64(bytes), content_type: obj === undefined ? '' : 'application/json', visitor_id: '' };
}
async function playViaDx(id, ep, cfg) {
  const r = await dxCall('playback', cfg, dxPacket('POST', '/api/videos/' + id + '/episodes/' + ep + '/playback', {}));
  if (r.status !== 200) {
    throw new Error('上游加密播放接口返回状态 ' + r.status);
  }
  let parsed;
  try {
    parsed = JSON.parse(r.body);
  } catch (e) {
    throw new Error('上游加密播放响应非合法 JSON');
  }
  const d = (parsed && parsed.data) || {};
  const st = d.streams || {};
  const url = st.main || st.preview || '';
  if (!url) {
    throw new Error('上游未返回有效播放地址（streams.main / preview 为空）');
  }
  return {
    url,
    hevc: st.hevc || '',
    cdn: d.cdn || {},
    duration: Number(d.duration || 0) || 0,
    streamType: st.main ? 'main' : 'preview'
  };
}

// 仅用于吃瓜文章或直链地址的轻量提取（旧版 /api/videos/{id}/play 已于 2026-11-09 失效并清理）
async function playArchiveOrDirect(rawParam, ep, cfg) {
  const epNum = String(ep || '1');
  if (/^https?:\/\/[^"'<>\s]+?\.(?:m3u8|mp4)(?:\?[^"'<>\s]*)?$/i.test(rawParam)) {
    return { id: '', ep: epNum, stream: rawParam, declared: 0, title: '', source: 'direct', probe: null };
  }
  if (!/^https?:\/\//i.test(rawParam)) {
    return { id: '', ep: epNum, stream: '', declared: 0, title: '', source: 'page', probe: null };
  }
  const html = await getHtml(rawParam, cfg);
  let stream = '';
  const vm = html.match(/<video[^>]+src="(https?:\/\/[^"]+)"/i) || html.match(/(https?:\/\/[^\s"'<>]+\.(?:m3u8|mp4)(?:\?[^\s"'<>]*)?)/i);
  if (vm) stream = String(vm[1]).replace(/\\u0026/g, '&').replace(/\\\//g, '/');
  return { id: '', ep: epNum, stream, declared: 0, title: '', source: 'page', probe: null };
}

async function handle(request, env) {
  const cfg = readConfig(env);
  const cors = buildCors(request, cfg);
  if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

  const url = new URL(request.url);
  const origin = url.origin;
  try {
    if (url.pathname === '/hls.js') return hlsLib(cfg, cors);
    if (url.pathname === '/media') return media(url.searchParams.get('url'), cfg, cors);
    if (url.pathname === '/raw') return proxyRaw(url.searchParams.get('url'), origin, cfg, cors);
    if (url.pathname.indexOf('/api') !== 0) {
      return new Response('Huangguo Parser API', { headers: { ...cors, 'content-type': 'text/plain;charset=utf-8' } });
    }

    const p = url.pathname.slice(4);
    const page = Math.max(1, Number(url.searchParams.get('page') || 1) || 1);
    const size = Math.min(60, Math.max(1, Number(url.searchParams.get('size') || 24) || 24));
    const sort = url.searchParams.get('sort') || 'latest';

    if (p === '/' || p === '') {
      return json({
        status: 'ok',
        site: cfg.site,
        dxProtocol: cfg.dxProtocol,
        sigRequired: !!cfg.sigSecret,
        categories: CATEGORIES,
        sorts: SORTS
      }, 200, cors);
    }
    if (p === '/categories') return json({ categories: CATEGORIES, sorts: SORTS, ranks: RANKS, chigua: CHIGUA }, 200, cors);

    // 可选签名校验：仅当环境变量配置了 HG_SIG_SECRET 时生效
    const sigCheck = await verifySignature(request, url, cfg);
    if (!sigCheck.ok) return json({ error: sigCheck.reason }, 403, cors);

    if (p === '/all') {
      const out = { categories: CATEGORIES, sorts: SORTS, ranks: RANKS, chigua: CHIGUA, sections: {} };
      const sec = async (k, fn) => {
        try { out.sections[k] = await fn(); } catch (e) { out.sections[k] = { error: String(e) }; }
      };
      await sec('recommend', () => category('ai-duanju', 'latest', 1, 12, cfg));
      await sec('ranksHot', () => ranks('hot', 1, 10, cfg));
      await sec('topics', () => topics('', 1, 9, cfg));
      await sec('chigua', () => chigua('all', 1, 8, cfg));
      return json(out, 200, cors);
    }
    if (p.indexOf('/category/') === 0) return json(await category(p.split('/')[2] || 'ai-duanju', sort, page, size, cfg), 200, cors);
    if (p.indexOf('/ranks/') === 0) return json(await ranks(p.split('/')[2] || 'hot', page, size, cfg), 200, cors);
    if (p.indexOf('/topics') === 0) return json(await topics(url.searchParams.get('slug') || '', page, size, cfg), 200, cors);
    if (p.indexOf('/chigua') === 0) return json(await chigua(url.searchParams.get('cate') || 'all', page, size, cfg), 200, cors);
    if (p.indexOf('/search/') === 0) return json(await search(decodeURIComponent(p.split('/')[2] || ''), page, size, cfg), 200, cors);
    if (p.indexOf('/detail/') === 0) return json(await detail(p.split('/')[2] || '', cfg), 200, cors);
    if (p === '/play') {
      const rawParam = decodeURIComponent(url.searchParams.get('url') || '');
      const epParam = url.searchParams.get('ep') || '1';
      if (!rawParam) {
        return json({ error: '缺少 url 参数', code: 'play:missing_url' }, 400, cors);
      }
      const idMatch = (String(rawParam).match(/\/video\/(\d+)/) || String(rawParam).match(/^(\d+)$/) || [])[1] || '';
      if (idMatch) {
        try {
          const dx = await playViaDx(idMatch, epParam, cfg);
          let probe = null;
          try {
            const hdr = { 'User-Agent': cfg.ua, 'Referer': cfg.site + '/' };
            if (dx.cdn && dx.cdn.authKey) hdr[dx.cdn.authKey] = dx.cdn.authValue || '';
            const pr = await fetch(dx.url, { headers: hdr });
            if (pr.ok) probe = m3u8Info(await pr.text());
          } catch (e) {}
          return json({
            url: dx.url,
            proxy: origin + '/raw?url=' + encodeURIComponent(dx.url),
            preferDirect: true,
            id: idMatch,
            ep: epParam,
            hevc: dx.hevc || '',
            hevcProxy: dx.hevc ? origin + '/raw?url=' + encodeURIComponent(dx.hevc) : '',
            streamType: dx.streamType,
            source: 'dx150',
            declaredDuration: dx.duration || (probe ? probe.duration : 0),
            workerProbe: probe
          }, 200, cors);
        } catch (e) {
          return json({
            error: String((e && e.message) || e),
            code: 'play:dx_failed',
            id: idMatch,
            ep: epParam,
            source: 'dx150'
          }, 502, cors);
        }
      }
      const info = await playArchiveOrDirect(rawParam, epParam, cfg);
      if (!info.stream) {
        return json({ error: '未能从目标页面提取到有效播放地址', code: 'play:not_found', ep: epParam, source: info.source }, 404, cors);
      }
      return json({
        url: info.stream,
        proxy: origin + '/raw?url=' + encodeURIComponent(info.stream),
        preferDirect: true,
        id: info.id,
        ep: info.ep,
        title: info.title,
        source: info.source,
        declaredDuration: info.declared,
        workerProbe: info.probe
      }, 200, cors);
    }
    if (p === '/recommend') return json(await category('ai-duanju', 'latest', 1, 20, cfg), 200, cors);
    return json(await category(p.replace(/^\//, '').replace(/\/$/, '') || 'ai-duanju', sort, page, size, cfg), 200, cors);
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 502, cors);
  }
}

export default {
  async fetch(request, env) {
    return handle(request, env);
  }
};
