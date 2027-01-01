// 黄果解析站 · 共享脚本（Netflix 风格 + 续播 / 历史 / 收藏 / 无限加载）
// 所有易变配置统一从 config.js（window.HG_CONFIG）读取。

const HG_CFG = (typeof window !== 'undefined' && window.HG_CONFIG) ? window.HG_CONFIG : {};
const SITE = String(HG_CFG.site || 'https://huangguoai.io').replace(/\/+$/, '');
const WORKER = String(HG_CFG.worker || (typeof location !== 'undefined' ? location.origin : '')).replace(/\/+$/, '');
const PAGE_SIZE = Number(HG_CFG.pageSize) || 50;

const IMG_KEY = String(HG_CFG.imgKey || 'f5d965df75336270');
const IMG_IV = String(HG_CFG.imgIv || '97b60394abc2fbe1');
const HG_SIG_SECRET = String(HG_CFG.sigSecret || '');

const UA_HEADERS = { 'Accept': 'application/json, text/plain, */*' };

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtShortTime(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

// 账号资料由服务端保存，倍速仍为设备偏好。
const HGStore = (() => {
  let account;
  let favorites = [];
  let historyList = [];
  let episodes = {};
  let pending = 0;
  let revision = 0;
  let queue = Promise.resolve();

  function notifyFailure() {
    let banner = document.getElementById('library-error');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'library-error';
      banner.setAttribute('role', 'alert');
      banner.style.cssText = 'position:fixed;bottom:16px;left:5%;background:#862323;color:white;padding:12px;z-index:9999';
      document.body.appendChild(banner);
    }
    banner.textContent = '账号记录同步失败，请检查网络并刷新页面。';
  }

  async function refresh() {
    if (pending) return false;
    const start = ++revision;
    try {
      const response = await fetch('/api/library', { cache: 'no-store' });
      if (response.status === 401) location.replace('/login');
      if (!response.ok) throw Error('library');
      const data = await response.json();
      if (start !== revision) return false;
      if (account && account !== data.account) {
        location.reload();
        return false;
      }
      account = data.account;
      favorites = data.favorites;
      historyList = data.history;
      episodes = data.episodes;
      return true;
    } catch {
      notifyFailure();
      return false;
    }
  }

  function send(action, item) {
    revision++;
    pending++;
    queue = queue.then(async () => {
      const response = await fetch('/api/library', {
        method: 'POST', keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account, action, item })
      });
      if (response.status === 401) location.replace('/login');
      if (response.status === 409) location.reload();
      if (!response.ok) throw Error('library');
    }).catch(notifyFailure).finally(() => { pending--; });
  }

  const SPD_KEY = 'hg_playback_speed_v1';

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }
  function writeJson(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
  }

  function getFavorites() {
    return favorites.slice();
  }
  function isFav(id) {
    const sid = String(id || '');
    return getFavorites().some((x) => String(x.vod_id) === sid);
  }
  function toggleFav(item) {
    const sid = String(item.vod_id || item.id || '');
    if (!sid) return false;
    const list = getFavorites();
    const idx = list.findIndex((x) => String(x.vod_id) === sid);
    if (idx >= 0) {
      list.splice(idx, 1);
      favorites = list;
      send('unfavorite', { vod_id: sid });
      return false;
    }
    list.unshift({
      vod_id: sid,
      vod_name: item.vod_name || item.name || sid,
      vod_pic: item.vod_pic || item.pic || '',
      vod_remarks: item.vod_remarks || item.remarks || '',
      vod_score: item.vod_score || item.score || '',
      addedAt: Date.now()
    });
    favorites = list.slice(0, 300);
    send('favorite', favorites[0]);
    return true;
  }
  function clearFavorites() {
    favorites = [];
    send('clearFavorites');
  }

  function getHistory() {
    return historyList.slice();
  }
  function getProgress(id, ep) {
    const sid = String(id || '');
    if (ep !== undefined && ep !== null) {
      const rec = episodes[JSON.stringify([sid, String(ep)])];
      if (rec) return rec;
    }
    const h = getHistory().find((x) => String(x.vod_id) === sid);
    if (!h) return null;
    if (ep !== undefined && ep !== null && String(h.ep) !== String(ep)) return null;
    return { ep: String(h.ep || '1'), time: Number(h.time || 0), duration: Number(h.duration || 0) };
  }
  function getWatchedEps(id) {
    const sid = String(id || '');
    const watched = {};
    for (const rec of Object.values(episodes)) {
      if (rec.vod_id === sid) {
        const ep = rec.ep;
        const pct = rec && rec.duration > 0 ? Math.min(100, Math.round((rec.time / rec.duration) * 100)) : 0;
        if (pct > 3 || (rec && rec.time >= 5)) watched[ep] = Math.max(pct, 15);
      }
    }
    return watched;
  }
  function saveProgress(entry) {
    const sid = String(entry.vod_id || entry.id || '');
    if (!sid) return;
    const ep = String(entry.ep || '1');
    const time = Math.max(0, Math.floor(Number(entry.time) || 0));
    const duration = Math.max(0, Math.floor(Number(entry.duration) || 0));

    const key = JSON.stringify([sid, ep]);
    const previous = episodes[key];
    const oldHistory = historyList.find((x) => String(x.vod_id) === sid);
    const picture = entry.vod_pic || entry.pic || (oldHistory && oldHistory.vod_pic) || '';
    if (previous && previous.time === time && previous.duration === duration && oldHistory && oldHistory.vod_pic === picture) return;
    episodes[key] = { vod_id: sid, ep, time, duration, updatedAt: Date.now() };

    // 观看历史列表
    const list = getHistory().filter((x) => String(x.vod_id) !== sid);
    list.unshift({
      vod_id: sid,
      vod_name: entry.vod_name || entry.name || sid,
      vod_pic: picture,
      vod_remarks: entry.vod_remarks || entry.remarks || '',
      vod_score: entry.vod_score || entry.score || '',
      ep,
      time,
      duration,
      updatedAt: Date.now()
    });
    historyList = list.slice(0, 200);
    send('progress', historyList[0]);
  }
  function removeHistory(id) {
    const sid = String(id || '');
    historyList = historyList.filter(x => x.vod_id !== sid);
    for (const [key, record] of Object.entries(episodes)) {
      if (record.vod_id === sid) delete episodes[key];
    }
    send('removeHistory', { vod_id: sid });
  }
  function refreshHistoryCover(id, picture) {
    if (!picture) return;
    const old = historyList.find((x) => String(x.vod_id) === String(id));
    if (old) saveProgress({ ...old, vod_pic: picture });
  }
  function clearHistory() {
    historyList = [];
    episodes = {};
    send('clearHistory');
  }

  function getSpeed() {
    const v = Number(readJson(SPD_KEY, 1));
    return [0.5, 0.75, 1, 1.25, 1.5, 2].includes(v) ? v : 1;
  }
  function setSpeed(rate) {
    writeJson(SPD_KEY, Number(rate) || 1);
  }

  return {
    getFavorites, isFav, toggleFav, clearFavorites,
    getHistory, getProgress, getWatchedEps, saveProgress, refreshHistoryCover, removeHistory, clearHistory,
    get account() { return account; }, refresh, getSpeed, setSpeed
  };
})();

// ===== 退出登录 =====
async function logout() {
  try { await fetch('/auth/logout', { method: 'POST' }); } catch (e) {}
  location.replace('/login');
}

// ===== 封面：AES-CBC 解密 =====
const coverCache = new Map();

function looksLikeImage(u) {
  if (!u) return false;
  if (/cover-placeholder|logo-huangguo|\.svg|mc\.yandex|google-analytics|pixel|tracker|\/icons\//i.test(u)) return false;
  return /\.(jpg|jpeg|png|webp)(\?|$)/i.test(u);
}

async function decryptCover(url) {
  if (!looksLikeImage(url)) return '';
  if (coverCache.has(url)) return coverCache.get(url);
  try {
    const r = await fetch(url);
    if (!r.ok) return '';
    const buf = new Uint8Array(await r.arrayBuffer());
    if (!buf.length || buf.length % 16) return '';
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(IMG_KEY), 'AES-CBC', false, ['decrypt']);
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: new TextEncoder().encode(IMG_IV) }, key, buf));
    const pad = plain[plain.length - 1];
    const body = (pad > 0 && pad <= 16 && plain.slice(-pad).every((x) => x === pad)) ? plain.slice(0, -pad) : plain;
    let type = 'image/jpeg';
    if (body[0] === 0x89 && body[1] === 0x50) type = 'image/png';
    else if (body[0] === 0x52 && body[1] === 0x49) type = 'image/webp';
    else if (body[0] === 0x47 && body[1] === 0x49) type = 'image/gif';
    let bin = '';
    for (let i = 0; i < body.length; i += 8192) bin += String.fromCharCode.apply(null, body.subarray(i, i + 8192));
    const dataUrl = 'data:' + type + ';base64,' + btoa(bin);
    coverCache.set(url, dataUrl);
    return dataUrl;
  } catch (e) { return ''; }
}

// ===== 反爬签名 =====
async function hmacHex(msg) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(HG_SIG_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
  return Array.from(sig).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function signHeaders(pathWithQuery) {
  if (!HG_SIG_SECRET) return {};
  const win = Math.floor(Date.now() / 1000 / 300);
  const sig = await hmacHex(win + '\n' + pathWithQuery);
  return { 'X-HG-Ts': String(win * 300), 'X-HG-Sig': sig };
}

function mediaUrl(p) {
  if (!p) return '';
  if (/^https?:\/\//i.test(p)) return p;
  if (/^\/(?:api\/custom\/|media(?:\?|$)|raw(?:\?|$))/.test(p)) return WORKER + p;
  if (p.charAt(0) === '/') return SITE + p;
  return p;
}

function imgTag(url, alt, cls, plain) {
  const real = mediaUrl(url);
  const path = real.replace(/^https?:\/\/[^/]+/i, '');
  if (real && (plain || /^\/(?:api\/custom\/[^/?]+\/proxy|media)(?:\?|$)/.test(path))) {
    return '<img src="' + esc(real) + '"' + (cls ? ' class="' + cls + '"' : '') + ' loading="lazy" alt="' + esc(alt || '') + '">';
  }
  const ph = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="320"><rect width="240" height="320" fill="#1f1f1f"/></svg>'
  );
  const klass = cls ? ' class="' + cls + '"' : '';
  const attr = real ? ' data-src="' + esc(real) + '"' : '';
  return '<img src="' + ph + '"' + attr + klass + ' loading="lazy" alt="' + esc(alt || '') + '">';
}

// 按需加载 hls.js：优先公共 CDN，失败回退自有后端 /hls.js
let hlsLoadPromise = null;
function loadHlsLib() {
  if (typeof window === 'undefined') return Promise.resolve(false);
  if (window.Hls) return Promise.resolve(true);
  if (hlsLoadPromise) return hlsLoadPromise;
  const cdnList = Array.isArray(HG_CFG.hlsUrls) && HG_CFG.hlsUrls.length
    ? HG_CFG.hlsUrls.slice()
    : [
      'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js',
      'https://unpkg.com/hls.js@1.5.17/dist/hls.min.js'
    ];
  if (WORKER) cdnList.push(WORKER + '/hls.js');

  hlsLoadPromise = new Promise((resolve) => {
    let i = 0;
    function next() {
      if (window.Hls) { resolve(true); return; }
      if (i >= cdnList.length) { resolve(false); return; }
      const s = document.createElement('script');
      s.src = cdnList[i++];
      s.async = true;
      s.onload = () => resolve(!!window.Hls);
      s.onerror = () => { s.remove(); next(); };
      document.head.appendChild(s);
    }
    next();
  });
  return hlsLoadPromise;
}

// ===== 路径翻译与响应归一化 =====
function translatePath(path) {
  let p = path.split('?')[0];
  const qs = path.indexOf('?') >= 0 ? path.slice(path.indexOf('?')) : '';
  let m;
  if ((m = p.match(/^\/category\/([^\/]+)$/))) return '/videos/category/' + m[1] + qs;
  if ((m = p.match(/^\/search\/(.+)$/))) {
    const sep = qs ? '&' : '?';
    return '/search?q=' + m[1] + (qs ? sep + qs.slice(1) : '');
  }
  if ((m = p.match(/^\/detail\/([^\/]+)$/))) return '/videos/' + m[1];
  return p + qs;
}

function buildEpisodes(it) {
  const id = String(it.id || it.video_id || '');
  if (Array.isArray(it.episodes) && it.episodes.length) {
    return it.episodes.map((e, idx) => {
      const n = String(e.ep_num || e.ep || (idx + 1));
      return {
        ep: n,
        url: n === '1' ? SITE + '/video/' + id + '/' : SITE + '/video/' + id + '/ep-' + n + '/',
        title: '第' + n + '集',
        duration: e.duration || 0
      };
    });
  }
  const count = Number(it.episode_count || it.total_episodes || 0);
  const eps = [];
  for (let i = 1; i <= Math.max(1, count); i++) {
    const n = String(i);
    eps.push({
      ep: n,
      url: n === '1' ? SITE + '/video/' + id + '/' : SITE + '/video/' + id + '/ep-' + n + '/',
      title: '第' + n + '集',
      duration: 0
    });
  }
  return eps;
}

const BLOCKED_TAG_SUBS = ['男同', '耽美', '男男', '同性恋', '基佬', '基情', '同志'];
const BLOCKED_TAG_EXACT = new Set(
  (Array.isArray(HG_CFG.blockedTags) && HG_CFG.blockedTags.length
    ? HG_CFG.blockedTags
    : ['男同', '天菜男同', '耽美', '男男', '同性恋', '基佬', '基情', '同志', 'gay', 'bl']
  ).map((s) => String(s).normalize('NFKC').toLowerCase().trim()).filter(Boolean)
);
const BLOCKED_EXTRAS = (Array.isArray(HG_CFG.blockedKeywords) ? HG_CFG.blockedKeywords : [])
  .map((s) => String(s).normalize('NFKC').toLowerCase().trim())
  .filter(Boolean);
const BLOCKED_TEXT_RES = [
  /男同(?!事|学|桌|胞)/i,
  /天菜男同|耽美|壮熊|基佬|男男|同性恋|体育生男友|小伪娘|男寝.{0,8}调教|勾引直男/i,
  /(?:^|[^a-z0-9])(gay|yaoi|boyslove)(?:$|[^a-z0-9])/i,
  /(?:^|[\s【\[\(（/·-])bl(?:$|[\s】\]\)）/·-]|短剧|向|漫)/i
];

function isBlockedItem(it) {
  if (!it || typeof it !== 'object') return false;
  const tags = Array.isArray(it.vod_tags) ? it.vod_tags : (Array.isArray(it.tags) ? it.tags : []);
  for (const raw of tags) {
    const t = String(raw || '').normalize('NFKC').toLowerCase().trim();
    if (!t) continue;
    if (BLOCKED_TAG_EXACT.has(t)) return true;
    if (BLOCKED_TAG_SUBS.some((kw) => t.includes(kw))) return true;
    if (BLOCKED_EXTRAS.some((kw) => t.includes(kw))) return true;
  }
  const title = String(it.vod_name || it.title || '');
  const desc = String(it.vod_desc || it.description || it.intro || '');
  const text = title + '\n' + desc;
  for (const re of BLOCKED_TEXT_RES) {
    if (re.test(text)) return true;
  }
  if (BLOCKED_EXTRAS.length) {
    const lowered = text.normalize('NFKC').toLowerCase();
    if (BLOCKED_EXTRAS.some((kw) => lowered.includes(kw))) return true;
  }
  return false;
}

function shapeResponse(path, raw) {
  const p = path.split('?')[0];
  if (p === '/' || p === '/categories') return raw;
  const d = raw && raw.data;
  if (!d) return raw;
  if (/^\/detail\//.test(p)) {
    const item = fromItem(d);
    if (isBlockedItem(item)) return { list: [], total: 0, page: 1, pagecount: 1, source: 'direct', blocked: true };
    item.episodes = buildEpisodes(d);
    return { list: [item], total: 1, page: 1, pagecount: 1, source: 'direct' };
  }
  if (Array.isArray(d.items)) {
    const pg = d.pagination || {};
    const total = Number(pg.total || d.items.length || 0);
    const size = Number(pg.size || PAGE_SIZE) || PAGE_SIZE;
    const pagecount = Number(pg.pages) || Math.max(1, Math.ceil(total / size));
    return {
      list: d.items.map(fromItem).filter((it) => !isBlockedItem(it)),
      total,
      page: Number(pg.page || 1) || 1,
      pagecount,
      source: 'direct'
    };
  }
  if (d.id) {
    const item = fromItem(d);
    if (isBlockedItem(item)) return { list: [], total: 0, page: 1, pagecount: 1, source: 'direct', blocked: true };
    item.episodes = buildEpisodes(d);
    return { list: [item], total: 1, page: 1, pagecount: 1, source: 'direct' };
  }
  return raw;
}

async function api(path, options) {
  const target = translatePath(path);
  const url = SITE + '/api' + target;
  try {
    const r = await fetch(url, Object.assign({ headers: Object.assign({}, UA_HEADERS) }, options || {}));
    if (!r.ok) throw Error('HTTP ' + r.status);
    return shapeResponse(path, await r.json());
  } catch (e) {
    const sig = await signHeaders('/api' + path);
    const r2 = await fetch(WORKER + '/api' + path, Object.assign({ headers: Object.assign({}, UA_HEADERS, sig) }, options || {}));
    if (r2.status === 401) { location.replace('/login'); throw Error('需要登录'); }
    if (!r2.ok) throw e;
    const data = await r2.json();
    if (data && Array.isArray(data.list)) {
      data.list = data.list.filter((it) => !isBlockedItem(it));
    }
    return data;
  }
}

function cleanTitle(s) {
  let t = String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  t = t.replace(/全集在线观看/g, '');
  t = t.replace(/[-–—|]\s*黄果短剧(吃瓜社区|社区)?\s*$/, '');
  t = t.replace(/黄果吃瓜侠\s*[·•]\s*\d{4}-\d{2}-\d{2}\s*[·•]\s*\S*/g, '');
  t = t.replace(/吃瓜社区/g, '');
  return t.replace(/\s+/g, ' ').trim();
}

function remarksOf(it) {
  const parts = [];
  if (it.is_finished) {
    const n = Number(it.total_episodes || it.episode_count || 0);
    parts.push(n ? '全' + n + '集' : '已完结');
  } else if (it.episode_count) parts.push('更新至' + it.episode_count + '集');
  if (it.score) parts.push(it.score + '分');
  return parts.join(' · ');
}

function fromItem(it) {
  const id = it.slug && !it.id ? ('topic_' + it.slug) : String(it.video_id || it.id || '');
  const epCount = Number(it.episode_count || it.total_episodes || (Array.isArray(it.episodes) ? it.episodes.length : 0) || 0);
  const remarks = it.slug && it.video_count !== undefined
    ? (it.video_count + '部')
    : remarksOf(it);
  return {
    vod_id: id,
    vod_name: cleanTitle(it.title || it.content || ''),
    vod_pic: mediaUrl(it.cover || ''),
    vod_remarks: remarks,
    vod_score: it.score || '',
    vod_desc: it.description || it.intro || '',
    vod_tags: Array.isArray(it.tags) ? it.tags : [],
    vod_year: String(it.created_at || '').slice(0, 4),
    vod_episode_count: epCount,
    vod_finished: !!it.is_finished,
    vod_created: it.created_at || '',
    vod_author: (it.author && it.author.name) || '',
    vod_hot: (it.counts && it.counts.hot) || it.hot || 0,
    episode_count: epCount,
    total_episodes: Number(it.total_episodes || epCount || 0),
    is_finished: !!it.is_finished
  };
}

// ===== 卡片组件 =====
function cardHtml(x, opts) {
  const o = opts || {};
  const isTopic = /^topic_/.test(x.vod_id || '');
  const fav = !isTopic && HGStore.isFav(x.vod_id);
  const score = x.vod_score ? `<span class="badge-score">${esc(String(x.vod_score))}</span>` : '';
  const pic = x.vod_pic ? imgTag(x.vod_pic, x.vod_name, '', /^custom:/.test(x.vod_id || '')) : '<div class="cover-empty">HG</div>';
  const favBtn = (!isTopic && !o.hideFav)
    ? `<button class="card-fav${fav ? ' active' : ''}" type="button" title="${fav ? '取消收藏' : '加入收藏'}" data-fav-id="${esc(x.vod_id)}">${fav ? '♥' : '♡'}</button>`
    : '';
  const delBtn = o.removable
    ? `<button class="card-del" type="button" title="移除记录" data-del-id="${esc(x.vod_id)}">✕</button>`
    : '';
  const pct = typeof o.progressPct === 'number' ? Math.max(0, Math.min(100, o.progressPct)) : -1;
  const bar = pct >= 0 ? `<div class="card-progress"><span style="width:${pct}%"></span></div>` : '';
  const sub = o.subText !== undefined ? o.subText : (x.vod_remarks || '短剧');
  const epAttr = o.ep ? ` data-ep="${esc(String(o.ep))}"` : '';
  const cls = o.landscape ? 'card card-landscape' : 'card';

  return `<article class="${cls}" data-id="${esc(x.vod_id)}"${epAttr} data-name="${esc(x.vod_name)}" data-pic="${esc(x.vod_pic || '')}" data-remarks="${esc(x.vod_remarks || '')}" data-score="${esc(String(x.vod_score || ''))}">`
    + `<div class="cover">${pic}${score}${favBtn}${delBtn}${bar}</div>`
    + `<div class="card-body"><h3>${esc(x.vod_name)}</h3><p>${esc(sub)}</p></div></article>`;
}

function top10CardHtml(x, rank) {
  const pic = x.vod_pic ? imgTag(x.vod_pic, x.vod_name) : '<div class="cover-empty">HG</div>';
  return `<article class="top10-card card" data-id="${esc(x.vod_id)}" data-name="${esc(x.vod_name)}" data-pic="${esc(x.vod_pic || '')}" data-remarks="${esc(x.vod_remarks || '')}" data-score="${esc(String(x.vod_score || ''))}">`
    + `<span class="top10-num" aria-hidden="true">${rank}</span>`
    + `<div class="cover">${pic}<div class="top10-title">${esc(x.vod_name)}</div></div></article>`;
}

function gridHtml(list, opts) {
  return (list || []).map((x) => cardHtml(x, opts)).join('');
}

function openPlayWindow(url) {
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.click();
}

function bindCards(el, callbacks) {
  if (!el) return;
  const cb = callbacks || {};
  el.querySelectorAll('.card').forEach((c) => {
    if (c.dataset.bound) return;
    c.dataset.bound = '1';
    c.onclick = (ev) => {
      if (ev.target.closest('.card-fav') || ev.target.closest('.card-del') || ev.target.closest('.card-admin-bar')) return;
      const id = c.dataset.id;
      const ep = c.dataset.ep || HGStore.getProgress(id)?.ep || '1';
      if (/^custom:([^:]+):(.+)$/.test(id)) {
        const m = id.match(/^custom:([^:]+):(.+)$/);
        openPlayWindow('channel-play.html?ch=' + encodeURIComponent(m[1]) + '&id=' + encodeURIComponent(m[2]) + '&ep=' + encodeURIComponent(ep));
      } else if (/^topic_/.test(id)) {
        location.href = 'topics.html?slug=' + encodeURIComponent(id.replace('topic_', ''));
      } else {
        openPlayWindow('play.html?id=' + encodeURIComponent(id) + '&ep=' + encodeURIComponent(ep));
      }
    };
    const favBtn = c.querySelector('.card-fav');
    if (favBtn) {
      favBtn.onclick = (ev) => {
        ev.stopPropagation();
        const nowFav = HGStore.toggleFav({
          vod_id: c.dataset.id,
          vod_name: c.dataset.name,
          vod_pic: c.dataset.pic,
          vod_remarks: c.dataset.remarks,
          vod_score: c.dataset.score
        });
        favBtn.classList.toggle('active', nowFav);
        favBtn.textContent = nowFav ? '♥' : '♡';
        favBtn.title = nowFav ? '取消收藏' : '加入收藏';
        if (cb.onFavChange) cb.onFavChange(c.dataset.id, nowFav);
      };
    }
    const delBtn = c.querySelector('.card-del');
    if (delBtn) {
      delBtn.onclick = (ev) => {
        ev.stopPropagation();
        if (cb.onRemove) cb.onRemove(c.dataset.id, c);
      };
    }
  });
}

// 无限滚动观察器：只要触底就持续拉取后续分页
function observeInfiniteScroll(sentinelEl, onLoadMore) {
  if (!sentinelEl || typeof IntersectionObserver === 'undefined') return null;
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) onLoadMore();
    }
  }, { rootMargin: '700px 0px' });
  io.observe(sentinelEl);
  return io;
}

// ===== 封面自动解密观察器 =====
async function hydrateCovers(root) {
  const jobs = [];
  root.querySelectorAll('img[data-src]:not([data-src-done])').forEach((img) => {
    img.setAttribute('data-src-done', '1');
    const url = img.getAttribute('data-src');
    if (url) jobs.push({ url, img });
  });
  let idx = 0;
  async function runner() {
    while (idx < jobs.length) {
      const job = jobs[idx++];
      const dataUrl = await decryptCover(job.url);
      if (dataUrl) job.img.src = dataUrl;
    }
  }
  await Promise.all(Array.from({ length: 6 }, runner));
}

function bootCoverObserver() {
  if (typeof MutationObserver === 'undefined' || !document.body) return;
  document.querySelectorAll('a[data-official-link]').forEach((a) => { a.href = SITE; });
  document.querySelectorAll('[data-logout]').forEach((btn) => { btn.onclick = logout; });
  bootCustomChannelNav();
  bootAdminNav();
  const scan = (node) => {
    if (!node || node.nodeType !== 1) return;
    hydrateCovers(node);
    if (node.matches && node.matches('img[data-src]:not([data-src-done])')) {
      const url = node.getAttribute('data-src');
      node.setAttribute('data-src-done', '1');
      if (url) decryptCover(url).then((d) => { if (d) node.src = d; });
    }
  };
  const mo = new MutationObserver((records) => {
    for (const rec of records) {
      for (const node of rec.addedNodes) scan(node);
    }
  });
  mo.observe(document.body, { childList: true, subtree: true });
  hydrateCovers(document.body);
}

// 仅管理员登录时在导航栏显示「快筛精选」与「账户管理」入口
async function bootAdminNav() {
  const nav = document.querySelector('.nf-nav');
  if (!nav || nav.dataset.adminNavLoaded) return;
  nav.dataset.adminNavLoaded = '1';
  try {
    const r = await fetch('/auth/status', { headers: { Accept: 'application/json' } });
    if (!r.ok) return;
    const d = await r.json();
    if (!d || !d.authenticated || d.role !== 'admin') return;
    window.__HG_IS_ADMIN = true;

    const curateLink = document.createElement('a');
    curateLink.href = 'curate.html';
    curateLink.textContent = '快筛精选';
    const isCuratePage = /\/curate(?:\.html)?$/i.test(location.pathname);
    curateLink.className = 'nav-admin-link' + (isCuratePage ? ' active' : '');
    nav.appendChild(curateLink);

    const a = document.createElement('a');
    a.href = 'admin.html';
    a.textContent = '账户管理';
    const isAdminPage = /\/admin(?:\.html)?$/i.test(location.pathname);
    a.className = 'nav-admin-link' + (isAdminPage ? ' active' : '');
    nav.appendChild(a);

    document.dispatchEvent(new CustomEvent('hg:admin-ready'));
  } catch (e) {}
}

// 动态加载已启用的自定义频道独立按钮（支持 navGroup: "more" 折叠进「更多来源 ▾」下拉）
async function bootCustomChannelNav() {
  const nav = document.querySelector('.nf-nav');
  if (!nav || nav.dataset.customNavLoaded) return;
  nav.dataset.customNavLoaded = '1';
  try {
    const r = await fetch('/api/custom/channels', { headers: { Accept: 'application/json' } });
    if (!r.ok) return;
    const d = await r.json();
    const list = (d && Array.isArray(d.channels)) ? d.channels : [];
    if (!list.length) return;
    const curCh = new URLSearchParams(location.search).get('ch') || '';
    const isChannelsPage = /\/channels\.html$/i.test(location.pathname);
    const anchor = nav.querySelector('#nav-fav') || nav.querySelector('a[href*="view=fav"]');

    const primaryList = list.filter((c) => c.navGroup !== 'more')
      .sort((a, b) => Number(b.adapter === 'curated') - Number(a.adapter === 'curated'));
    const moreList = list.filter((c) => c.navGroup === 'more');

    const insertBeforeAnchor = (node) => {
      if (anchor) nav.insertBefore(node, anchor);
      else nav.appendChild(node);
    };

    primaryList.forEach((ch) => {
      const a = document.createElement('a');
      a.href = ch.externalUrl || 'channels.html?ch=' + encodeURIComponent(ch.id);
      if (ch.externalUrl) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      a.textContent = ch.name;
      a.className = 'nav-custom-ch' + (isChannelsPage && (curCh === ch.id || (!curCh && ch === primaryList[0])) ? ' active' : '');
      insertBeforeAnchor(a);
    });

    if (moreList.length) {
      const wrap = document.createElement('div');
      wrap.className = 'nav-more-wrap';
      const anyActive = isChannelsPage && moreList.some((c) => c.id === curCh);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'nav-more-btn' + (anyActive ? ' active' : '');
      btn.textContent = '更多来源 ▾';
      const menu = document.createElement('div');
      menu.className = 'nav-more-menu';
      menu.hidden = true;
      moreList.forEach((ch) => {
        const a = document.createElement('a');
        a.href = ch.externalUrl || 'channels.html?ch=' + encodeURIComponent(ch.id);
        if (ch.externalUrl) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
        a.textContent = ch.name;
        if (isChannelsPage && curCh === ch.id) a.className = 'active';
        menu.appendChild(a);
      });
      btn.onclick = (ev) => {
        ev.stopPropagation();
        menu.hidden = !menu.hidden;
      };
      document.addEventListener('click', () => { menu.hidden = true; });
      wrap.appendChild(btn);
      wrap.appendChild(menu);
      insertBeforeAnchor(wrap);
    }
  } catch (e) {}
}

function chips(el, items, activeKey, onPick) {
  el.innerHTML = (items || []).map((i) => `<button type="button" class="${i.v === activeKey ? 'active' : ''}" data-v="${esc(i.v)}">${esc(i.n)}</button>`).join('');
  el.querySelectorAll('button').forEach((b) => {
    b.onclick = () => {
      el.querySelectorAll('button').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      onPick(b.dataset.v);
    };
  });
}

function setStatus(el, t) { if (el) el.textContent = t || ''; }

const CATS_FALLBACK = [
  { type_id: 'ai-duanju', type_name: 'AI短剧' },
  { type_id: 'ai-manju', type_name: 'AI漫剧' },
  { type_id: 'ai-huanlian', type_name: 'AI换脸' },
  { type_id: 'ai-mogai', type_name: 'AI魔改' }
];
const SORTS_FALLBACK = [
  { n: '最新更新', v: 'latest' },
  { n: '当前热播', v: 'hot' },
  { n: '独家原创', v: 'original' },
  { n: '随机推荐', v: 'random' }
];
const RANK_TABS = [
  { n: '热播榜', v: 'hot' },
  { n: '推荐榜', v: 'recommend' },
  { n: '潜力榜', v: 'potential' }
];

async function loadMeta() {
  return { cats: CATS_FALLBACK, sorts: SORTS_FALLBACK };
}

// ===== 播放地址解析 =====
async function getPlay(id, ep) {
  const path = '/play?url=' + encodeURIComponent(SITE + '/video/' + id + '/') + '&ep=' + ep;
  const sig = await signHeaders('/api' + path);
  const r = await fetch(WORKER + '/api' + path, { headers: Object.assign({ 'Accept': 'application/json, text/plain, */*' }, sig) });
  if (r.status === 401) { location.replace('/login'); throw Error('登录已过期'); }
  let d = null;
  try { d = await r.json(); } catch (e) {}
  if (!r.ok) {
    const detail = (d && d.error) ? d.error : ('HTTP ' + r.status);
    throw Error(detail);
  }
  if (!d || !d.url) throw Error((d && d.error) || '上游未返回有效播放地址');
  return {
    url: d.url,
    downloadToken: d.downloadToken, hevcToken: d.hevcToken,
    proxy: d.proxy || '',
    hevc: d.hevc || '',
    hevcProxy: d.hevcProxy || '',
    source: d.source || 'dx150',
    declaredDuration: d.declaredDuration || 0
  };
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootCoverObserver);
  else bootCoverObserver();
}
