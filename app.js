// 黄果解析站 · 共享脚本
//
// 架构为浏览器直连源站优先，Worker 仅承担播放解析与封面/流媒体兜底。
// 所有易变配置统一从 config.js（window.HG_CONFIG）读取，便于热切换上游域名与 Worker。

const HG_CFG = (typeof window !== 'undefined' && window.HG_CONFIG) ? window.HG_CONFIG : {};
const SITE = String(HG_CFG.site || 'https://huangguoai.io').replace(/\/+$/, '');
const WORKER = String(HG_CFG.worker || 'https://huangguo-parser.13681235735.workers.dev').replace(/\/+$/, '');
const PAGE_SIZE = Number(HG_CFG.pageSize) || 50;

// 封面解密参数，与 Worker 环境变量 IMG_KEY / IMG_IV 一致
const IMG_KEY = String(HG_CFG.imgKey || 'f5d965df75336270');
const IMG_IV = String(HG_CFG.imgIv || '97b60394abc2fbe1');

// 反爬签名密钥，与 Worker 环境变量 HG_SIG_SECRET 一致
const HG_SIG_SECRET = String(HG_CFG.sigSecret || '');

const UA_HEADERS = { 'Accept': 'application/json, text/plain, */*' };

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ===== 封面：源站是 AES-CBC 加密流，浏览器解密后转 dataURL =====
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

// 对 path+query 生成签名，必须与实际请求的 URL 完全一致
async function signHeaders(pathWithQuery) {
  if (!HG_SIG_SECRET) return {};
  const win = Math.floor(Date.now() / 1000 / 300);
  const sig = await hmacHex(win + '\n' + pathWithQuery);
  return { 'X-HG-Ts': String(win * 300), 'X-HG-Sig': sig };
}

function mediaUrl(p) {
  if (!p) return '';
  if (/^https?:\/\//i.test(p)) return p;
  if (p.charAt(0) === '/') return SITE + p;
  return p;
}

// 生成 img 标签。源站封面是密文，直接放 src 会裂图，
// 所以把地址放进 data-src，等解密完再替换 src。
function imgTag(url, alt, cls) {
  const real = mediaUrl(url);
  const ph = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="320"><rect width="240" height="320" fill="#1a1a1a"/><text x="120" y="165" fill="#555" font-size="15" text-anchor="middle">黄果</text></svg>'
  );
  const klass = cls ? ' class="' + cls + '"' : '';
  const attr = real ? ' data-src="' + esc(real) + '"' : '';
  return '<img src="' + ph + '"' + attr + klass + ' loading="lazy" alt="' + esc(alt || '') + '">';
}

// 按需加载 hls.js：优先公共 CDN，全部失败时回退 Worker /hls.js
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

// ===== 路径翻译 =====
// 页面沿用旧 Worker 的接口风格，这里翻译成源站的真实路径。
function translatePath(path) {
  let p = path.split('?')[0];
  const qs = path.indexOf('?') >= 0 ? path.slice(path.indexOf('?')) : '';
  let m;
  // /category/{tid}  ->  /videos/category/{tid}
  if ((m = p.match(/^\/category\/([^\/]+)$/))) return '/videos/category/' + m[1] + qs;
  // /search/{kw}  ->  /search?q={kw}&...
  if ((m = p.match(/^\/search\/(.+)$/))) {
    const sep = qs ? '&' : '?';
    return '/search?q=' + m[1] + (qs ? sep + qs.slice(1) : '');
  }
  // /detail/{id}  ->  /videos/{id}
  if ((m = p.match(/^\/detail\/([^\/]+)$/))) return '/videos/' + m[1];
  // /chigua?...  ->  /posts?...  站点把吃瓜放在 posts 下
  if (p === '/chigua') return '/posts' + qs;
  // 其余路径源站同构，原样透传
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

// Worker 的返回格式与源站不同，这里把源站原始响应包成页面期望的形状。
// 页面读的是 {list:[...], total, page, pagecount}，源站给的是 {data:{items, pagination}}。
function shapeResponse(path, raw) {
  const p = path.split('?')[0];
  if (p === '/' || p === '/categories') return raw;
  const d = raw && raw.data;
  if (!d) return raw;
  // 详情：包成 list，并补齐剧集列表
  if (/^\/detail\//.test(p)) {
    const item = fromItem(d);
    item.episodes = buildEpisodes(d);
    return { list: [item], total: 1, page: 1, pagecount: 1, source: 'direct' };
  }
  // 分类 / 搜索 / 榜单 / 吃瓜：items -> list，并补齐 pagecount
  if (Array.isArray(d.items)) {
    const pg = d.pagination || {};
    const total = Number(pg.total || d.items.length || 0);
    const size = Number(pg.size || PAGE_SIZE) || PAGE_SIZE;
    const pagecount = Number(pg.pages) || Math.max(1, Math.ceil(total / size));
    return {
      list: d.items.map(fromItem),
      total,
      page: Number(pg.page || 1) || 1,
      pagecount,
      source: 'direct'
    };
  }
  if (d.id) {
    const item = fromItem(d);
    item.episodes = buildEpisodes(d);
    return { list: [item], total: 1, page: 1, pagecount: 1, source: 'direct' };
  }
  return raw;
}

// ===== 请求封装：直连源站优先，Worker 兜底 =====
async function api(path, options) {
  const target = translatePath(path);
  const url = SITE + '/api' + target;
  try {
    const r = await fetch(url, Object.assign({ headers: Object.assign({}, UA_HEADERS) }, options || {}));
    if (!r.ok) throw Error('HTTP ' + r.status);
    return shapeResponse(path, await r.json());
  } catch (e) {
    // 直连失败才回落 Worker，路径用原始的 Worker 风格
    const sig = await signHeaders('/api' + path);
    const r2 = await fetch(WORKER + '/api' + path, Object.assign({ headers: Object.assign({}, UA_HEADERS, sig) }, options || {}));
    if (!r2.ok) throw e;
    return await r2.json();
  }
}

// ===== 数据归一化 =====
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

function cardHtml(x) {
  const score = x.vod_score ? `<i class="score">${esc(String(x.vod_score))}</i>` : '';
  const pic = x.vod_pic ? imgTag(x.vod_pic, x.vod_name) : '<span>黄果</span>';
  return `<article class="card" data-id="${esc(x.vod_id)}">`
    + `<div class="cover">${pic}${score}</div>`
    + `<div class="card-body"><h3>${esc(x.vod_name)}</h3><p>${esc(x.vod_remarks || '黄果短剧')}</p></div></article>`;
}

function gridHtml(list) {
  return (list || []).map(cardHtml).join('');
}

// 解封面。支持两种形态：
// 1. 卡片带 data-cover，图在 .cover img 里
// 2. 任意 img 直接挂 data-src，播放页海报和推荐位属于这种
async function hydrateCovers(root) {
  const jobs = [];

  root.querySelectorAll('.card[data-cover]:not([data-cover-done])').forEach((card) => {
    card.setAttribute('data-cover-done', '1');
    const url = card.dataset.cover;
    const img = card.querySelector('.cover img');
    if (url && img) jobs.push({ url, img });
  });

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
  await Promise.all(Array.from({ length: 4 }, runner));
}

// 各页面直接用 insertAdjacentHTML 插卡片，不经过 fill，
// 所以用 MutationObserver 监听整篇文档，新卡片一出现就解封面。
function bootCoverObserver() {
  if (typeof MutationObserver === 'undefined' || !document.body) return;
  document.querySelectorAll('a[data-official-link]').forEach((a) => { a.href = SITE; });
  const scan = (node) => {
    if (!node || node.nodeType !== 1) return;
    hydrateCovers(node);
    if (node.matches && node.matches('img[data-src]:not([data-src-done])')) {
      const url = node.getAttribute('data-src');
      node.setAttribute('data-src-done', '1');
      if (url) decryptCover(url).then((d) => { if (d) node.src = d; });
    }
    if (node.classList && node.classList.contains('card') && node.dataset.cover && !node.dataset.coverDone) {
      node.setAttribute('data-cover-done', '1');
      const img = node.querySelector('.cover img');
      if (img) decryptCover(node.dataset.cover).then((d) => { if (d) img.src = d; });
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

function bindCards(el) {
  el.querySelectorAll('.card').forEach((c) => {
    c.onclick = () => {
      const id = c.dataset.id;
      if (/^topic_/.test(id)) location.href = 'topics.html?slug=' + encodeURIComponent(id.replace('topic_', ''));
      else location.href = 'play.html?id=' + encodeURIComponent(id) + '&ep=1';
    };
  });
}

function fill(el, list, empty) {
  el.innerHTML = list && list.length ? gridHtml(list) : `<div class="empty">${esc(empty || '暂无内容')}</div>`;
  bindCards(el);
  hydrateCovers(el);
}

function chips(el, items, activeKey, onPick) {
  el.innerHTML = (items || []).map((i) => `<button class="${i.v === activeKey ? 'active' : ''}" data-v="${esc(i.v)}">${esc(i.n)}</button>`).join('');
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
  { type_id: 'ai-duanju', type_name: 'AI成人短剧' },
  { type_id: 'ai-manju', type_name: 'AI成人漫剧' },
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
const CHIGUA_TABS = [
  { n: '全部', v: 'all' },
  { n: '热门吃瓜', v: 'remen' },
  { n: 'AI原创', v: 'yuanchuang' }
];

async function loadMeta() {
  return { cats: CATS_FALLBACK, sorts: SORTS_FALLBACK };
}

// ===== 浏览器端加密通道（保留供直连或调试使用）=====
const DX_PROTOCOL = String(HG_CFG.dxProtocol || 'dx150-edge-v1');
const DX_ENDPOINTS = Object.assign({
  user: '/api/user/request',
  playback: '/api/playback/request',
  public: '/api/public/request',
  dynamic: '/api/dynamic/request'
}, HG_CFG.dxEndpoints || {});

function dxB64u(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function dxUb64u(v) {
  const s = atob(v.replace(/-/g, '+').replace(/_/g, '/'));
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}
function dxUb64(v) {
  const s = atob(v);
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}
function dxB64(b) {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
  return btoa(s);
}
function dxNonce(seq) {
  const b = new Uint8Array(12);
  new DataView(b.buffer).setUint32(8, seq, false);
  return b;
}

const dxSessions = {};

async function dxOpen(scope) {
  const enc = new TextEncoder();
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' };
  const pair = await crypto.subtle.generateKey(ecdh, false, ['deriveBits']);
  const pub = await crypto.subtle.exportKey('raw', pair.publicKey);
  const hr = await fetch(SITE + DX_ENDPOINTS[scope], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ v: 1, type: 'hello', client_pub: dxB64u(new Uint8Array(pub)) })
  });
  if (!hr.ok) throw Error('dx hello ' + hr.status);
  const hello = await hr.json();
  if (!hello || hello.v !== 1 || hello.type !== 'hello') throw Error('dx bad hello');
  const sp = await crypto.subtle.importKey('raw', dxUb64u(hello.server_pub), ecdh, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: sp }, pair.privateKey, 256);
  const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const salt = dxUb64u(hello.salt);
  const info = [DX_PROTOCOL, scope, hello.site, hello.kid, hello.sid].join('\n');
  const mk = (dir, op) => crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info + '\n' + dir) },
    hkdf, { name: 'AES-GCM', length: 256 }, false, [op]
  );
  const keys = await Promise.all([mk('req', 'encrypt'), mk('res', 'decrypt')]);
  const lt = Math.floor(Date.now() / 1000);
  const s = {
    info, kid: hello.kid, sid: hello.sid,
    off: hello.server_time - lt,
    exp: lt + hello.expires_at - hello.server_time,
    seq: 0, rk: keys[0], sk: keys[1]
  };
  dxSessions[scope] = s;
  return s;
}

async function dxCall(scope, packet) {
  const enc = new TextEncoder();
  let s = dxSessions[scope];
  if (!s || s.exp <= Math.floor(Date.now() / 1000) + 5) s = await dxOpen(scope);
  const seq = ++s.seq;
  const ts = Math.floor(Date.now() / 1000) + s.off;
  const iv = dxNonce(seq);
  const params = (dir) => ({
    name: 'AES-GCM', iv,
    additionalData: enc.encode([s.info, dir, seq, ts].join('\n'))
  });
  const cipher = await crypto.subtle.encrypt(params('req'), s.rk, enc.encode(JSON.stringify({ request: packet })));
  const r = await fetch(SITE + DX_ENDPOINTS[scope], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ v: 1, type: 'call', kid: s.kid, sid: s.sid, seq, ts, ciphertext: dxB64u(new Uint8Array(cipher)) })
  });
  if (!r.ok) { delete dxSessions[scope]; throw Error('dx call ' + r.status); }
  const j = await r.json();
  const plain = await crypto.subtle.decrypt(params('res'), s.sk, dxUb64u(j.ciphertext));
  const inner = JSON.parse(new TextDecoder().decode(plain));
  return { status: inner.status, body: new TextDecoder().decode(dxUb64(inner.body)) };
}

function dxPacket(method, path, obj) {
  const bytes = new TextEncoder().encode(obj === undefined ? '' : JSON.stringify(obj));
  return { method, path, body: dxB64(bytes), content_type: obj === undefined ? '' : 'application/json', visitor_id: '' };
}

// 取播放地址：源站加密端点对非源站 Origin 返回 403，因此经自有后端代理
async function getPlay(id, ep) {
  const path = '/play?url=' + encodeURIComponent(SITE + '/video/' + id + '/') + '&ep=' + ep;
  const sig = await signHeaders('/api' + path);
  const r = await fetch(WORKER + '/api' + path, { headers: Object.assign({ 'Accept': 'application/json, text/plain, */*' }, sig) });
  let d = null;
  try { d = await r.json(); } catch (e) {}
  if (!r.ok) {
    const detail = (d && d.error) ? d.error : ('HTTP ' + r.status);
    throw Error(detail);
  }
  if (!d || !d.url) throw Error((d && d.error) || '上游未返回有效播放地址');
  return {
    url: d.url,
    proxy: d.proxy || '',
    hevc: d.hevc || '',
    hevcProxy: d.hevcProxy || '',
    source: d.source || 'dx150',
    declaredDuration: d.declaredDuration || 0
  };
}

// 页面就绪即开始监听新卡片并解封面
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootCoverObserver);
  else bootCoverObserver();
}
