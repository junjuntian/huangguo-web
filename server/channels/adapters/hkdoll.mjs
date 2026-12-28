// 玩偶姐姐聚合站（hkdoll）独立适配器（零外部依赖，仅使用 Node 原生模块）
// 功能：厂牌分类、最新/分类/搜索分页、详情与标签、双层 XOR 播放地址解密、男同内容过滤、LRU 缓存与健康检查。
// 播放流默认走浏览器直连（preferProxy: false），封面走服务端代理补齐 Referer。

import crypto from 'node:crypto';
import { isBlockedContent } from '../contentFilter.mjs';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SAFE_ID_RE = /^[a-z0-9_-]+$/i;
const DETAIL_CACHE_TTL_MS = 90 * 1000;
const DETAIL_CACHE_MAX = 80;
const CAT_CACHE_TTL_MS = 10 * 60 * 1000;
const LIST_CACHE_MAX = 120;
const ISSUED_HOST_TTL_MS = 2 * 3600 * 1000;
const ISSUED_HOST_MAX = 200;

export function isPrivateOrUnsafeUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return true; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return true;
  if (u.username || u.password) return true;
  const host = u.hostname.toLowerCase();
  if (!host || host.includes(':')) return true;
  if (host === 'localhost' || /^127\.|^0\.|^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\./.test(host)) {
    return true;
  }
  return false;
}

export function xorHex(hex, key) {
  const src = String(hex || '');
  const k = String(key || '');
  if (!src || !k || src.length % 2 !== 0) return '';
  let out = '';
  for (let i = 0; i < src.length; i += 2) {
    const code = parseInt(src.slice(i, i + 2), 16);
    if (!Number.isFinite(code)) return '';
    out += String.fromCharCode(code ^ k.charCodeAt((i / 2) % k.length));
  }
  return out;
}

export function decodePageParams(param) {
  const s = String(param || '');
  if (s.length <= 32) return null;
  const key = s.slice(-32);
  const enc = s.slice(0, -32);
  try {
    return JSON.parse(xorHex(enc, key));
  } catch {
    return null;
  }
}

export function decodeEmbedToken(embedUrl) {
  const parts = String(embedUrl || '').split('?token=');
  const token = parts[1] ? parts[1].split('&')[0] : '';
  if (token.length <= 10) return '';
  const tail = token.slice(-10);
  const md5 = crypto.createHash('md5').update(tail).digest('hex');
  const xorKey = md5.slice(8, 24).split('').reverse().join('');
  try {
    const json = JSON.parse(xorHex(token.slice(0, -10), xorKey));
    return typeof json?.stream === 'string' ? json.stream.trim() : '';
  } catch {
    return '';
  }
}

function decodeHtml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'");
}

function stripTags(s) {
  return decodeHtml(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function absUrl(href, base) {
  const raw = decodeHtml(String(href || '').trim());
  if (!raw || /^data:/i.test(raw)) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  try { return new URL(raw, base).href; } catch { return ''; }
}

function parseDurationSec(text) {
  const parts = String(text || '').trim().split(':').map(Number);
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

export function parseCards(html, base) {
  const src = String(html || '');
  const items = [];
  const seen = new Set();
  const blocks = src.split(/<div[^>]+class=["'][^"']*\bvideo-item\b[^"']*["'][^>]*>/i).slice(1);
  for (const rawBlock of blocks) {
    const block = rawBlock.slice(0, 2600);
    const linkMatch = block.match(/<a[^>]+href=["']([^"']*\/video\/([a-z0-9_-]+)\.html)["'][^>]*>/i);
    if (!linkMatch) continue;
    const id = linkMatch[2];
    if (!SAFE_ID_RE.test(id) || seen.has(id)) continue;

    const titleAttr = block.match(/class=["'][^"']*video-title[^"']*["'][^>]*title=["']([^"']+)["']/i)?.[1]
      || block.match(/<a[^>]+class=["'][^"']*video-title[^"']*["'][^>]*>([\s\S]*?)<\/a>/i)?.[1]
      || block.match(/title=["']([^"']+)["']/i)?.[1]
      || block.match(/alt=["']([^"']+)["']/i)?.[1]
      || '';
    const title = stripTags(titleAttr);
    if (!title) continue;

    const imgTag = block.match(/<img[^>]*>/i)?.[0] || '';
    const dataSrc = imgTag.match(/\bdata-src=["']([^"']+)["']/i)?.[1] || '';
    const plainSrc = imgTag.match(/\bsrc=["']([^"']+)["']/i)?.[1] || '';
    const coverRaw = (dataSrc && !/^data:/i.test(dataSrc)) ? dataSrc : (plainSrc && !/^data:/i.test(plainSrc) ? plainSrc : '');
    const cover = coverRaw ? absUrl(coverRaw, base) : '';

    const durRaw = block.match(/class=["'][^"']*\bduratio(?:n)?\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || '';
    const duration = stripTags(durRaw);
    const durationSec = parseDurationSec(duration);

    const item = { id, title, cover, duration, durationSec, tags: [] };
    if (isBlockedContent(item)) continue;
    seen.add(id);
    items.push(item);
  }
  return items;
}

export function parseCategories(html, base) {
  const src = String(html || '');
  const baseOrigin = new URL(base).origin;
  const scrollMatch = src.match(/class=["'][^"']*\bscrollbar\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const scope = scrollMatch ? scrollMatch[1] : src;
  const out = [{ id: 'all', name: '最新' }];
  const seen = new Set(['all', 'latest']);

  for (const m of scope.matchAll(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = stripTags(m[2]);
    if (!label || label.length > 20 || /亚洲成人视频|老湿鸡|chrome|下载/i.test(label)) continue;
    const full = absUrl(m[1], base);
    if (!full) continue;
    let u;
    try { u = new URL(full); } catch { continue; }
    if (u.origin !== baseOrigin) continue;
    const slug = decodeURIComponent(u.pathname).replace(/^\/+|\/+$/g, '');
    if (!slug || slug.includes('/') || /^video$|^tag$|^stars$|^search$/i.test(slug)) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    out.push({ id: slug, name: label });
  }
  return out;
}

export function parsePageCount(html, currentPage, itemCount) {
  const src = String(html || '');
  let maxPage = currentPage;
  for (const m of src.matchAll(/\/(\d+)\.html["'\s>]/gi)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > maxPage && n <= 2000) maxPage = n;
  }
  if (maxPage === currentPage && itemCount >= 20) return currentPage + 1;
  return maxPage;
}

export function createHkdollAdapter(cfg) {
  const siteRaw = String(cfg.site || cfg.siteUrl || '').trim();
  const baseUrl = new URL(siteRaw);
  if (baseUrl.protocol !== 'https:') throw new Error('hkdoll 仅允许 HTTPS 站点地址');
  const base = baseUrl.origin;
  const userAgent = String(cfg.userAgent || DEFAULT_UA);
  const ttlMs = Math.max(30, Number(cfg.cacheTtlSec || 300)) * 1000;
  const timeoutMs = Math.max(3000, Number(cfg.timeoutMs || 15000));

  const listCache = new Map();
  const detailHtmlCache = new Map();
  const issuedHosts = new Map();
  let catCache = null;

  function rememberMediaHost(rawUrl) {
    if (!rawUrl || isPrivateOrUnsafeUrl(rawUrl)) return;
    let u;
    try { u = new URL(rawUrl); } catch { return; }
    if (u.protocol !== 'https:') return;
    const host = u.hostname.toLowerCase();
    issuedHosts.set(host, Date.now() + ISSUED_HOST_TTL_MS);
    if (issuedHosts.size > ISSUED_HOST_MAX) {
      issuedHosts.delete(issuedHosts.keys().next().value);
    }
  }

  function isIssuedMediaHost(hostname) {
    const host = String(hostname || '').toLowerCase();
    if (!host) return false;
    const now = Date.now();
    for (const [k, until] of issuedHosts) {
      if (until <= now) issuedHosts.delete(k);
    }
    if (issuedHosts.has(host)) return true;
    for (const k of issuedHosts.keys()) {
      if (host.endsWith('.' + k)) return true;
    }
    return false;
  }

  async function fetchHtml(pathOrUrl) {
    const target = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : new URL(pathOrUrl, base).href;
    const u = new URL(target);
    if (u.origin !== base) throw new Error('hkdoll 拒绝跨站请求');
    const res = await fetch(u.href, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'User-Agent': userAgent,
        Accept: 'text/html,application/xhtml+xml',
        Referer: base + '/'
      }
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location') || '';
      await res.body?.cancel();
      const next = new URL(loc, u.href);
      if (next.origin !== base) throw new Error('hkdoll 拒绝跨站重定向');
      const r2 = await fetch(next.href, {
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'User-Agent': userAgent,
          Accept: 'text/html,application/xhtml+xml',
          Referer: base + '/'
        }
      });
      if (!r2.ok) throw new Error(`hkdoll HTTP ${r2.status}`);
      return r2.text();
    }
    if (!res.ok) throw new Error(`hkdoll HTTP ${res.status}`);
    return res.text();
  }

  function rememberDetailHtml(id, html) {
    detailHtmlCache.set(id, { at: Date.now(), html });
    if (detailHtmlCache.size > DETAIL_CACHE_MAX) {
      detailHtmlCache.delete(detailHtmlCache.keys().next().value);
    }
  }

  async function getDetailHtml(id) {
    if (!SAFE_ID_RE.test(String(id || ''))) throw new Error('视频编号无效');
    const key = String(id);
    const hit = detailHtmlCache.get(key);
    if (hit && (Date.now() - hit.at) < DETAIL_CACHE_TTL_MS) return hit.html;
    const html = await fetchHtml(`/video/${key}.html`);
    rememberDetailHtml(key, html);
    return html;
  }

  async function getCategories() {
    if (catCache && (Date.now() - catCache.at) < CAT_CACHE_TTL_MS) return catCache.items;
    const html = await fetchHtml('/');
    const items = parseCategories(html, base);
    catCache = { at: Date.now(), items };
    return items;
  }

  async function list({ category = 'all', q = '', page = 1, size = 36 } = {}) {
    const safePage = Math.max(1, Number(page) || 1);
    const safeSize = Math.min(100, Math.max(1, Number(size) || 36));
    const query = String(q || '').trim();
    const cat = String(category || 'all').trim() || 'all';
    const cacheKey = `${cat}|${query}|${safePage}`;
    const hit = listCache.get(cacheKey);
    if (hit && (Date.now() - hit.at) < ttlMs) return hit.data;

    let path;
    if (query) {
      path = `/search/${encodeURIComponent(query)}/${safePage > 1 ? `${safePage}.html` : ''}`;
    } else if (cat === 'all' || cat === 'latest') {
      path = `/latest/${safePage > 1 ? `${safePage}.html` : ''}`;
    } else {
      path = `/${encodeURIComponent(cat)}/${safePage > 1 ? `${safePage}.html` : ''}`;
    }

    const html = await fetchHtml(path);
    const items = parseCards(html, base);
    const pagecount = parsePageCount(html, safePage, items.length);
    const data = { items, total: items.length, page: safePage, pagecount, size: safeSize };

    listCache.set(cacheKey, { at: Date.now(), data });
    if (listCache.size > LIST_CACHE_MAX) {
      listCache.delete(listCache.keys().next().value);
    }
    return data;
  }

  async function detail(id) {
    const key = String(id || '').trim();
    if (!SAFE_ID_RE.test(key)) return null;
    const html = await getDetailHtml(key);
    const titleRaw = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]
      || html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1]
      || '';
    const title = stripTags(titleRaw) || key;
    const ogImg = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';
    const cover = ogImg ? absUrl(ogImg, base) : '';

    const tags = [];
    const seenTag = new Set();
    for (const m of html.matchAll(/<a[^>]+href=["'][^"']*\/tag\/[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const t = stripTags(m[1]);
      if (t && t.length <= 16 && !seenTag.has(t)) {
        seenTag.add(t);
        tags.push(t);
        if (tags.length >= 20) break;
      }
    }

    const out = {
      id: key,
      title,
      cover,
      tags,
      episodes: [{ ep: '1', title: '正片' }],
      related: parseCards(html, base).filter((x) => x.id !== key).slice(0, 12)
    };
    if (isBlockedContent(out)) return null;
    return out;
  }

  async function play(id) {
    const key = String(id || '').trim();
    const html = await getDetailHtml(key);
    const m = html.match(/var\s+__PAGE__PARAMS__\s*=\s*"([^"]+)"/);
    if (!m) throw new Error('hkdoll 未找到播放参数');
    const loader = decodePageParams(m[1]);
    const embedUrl = loader?.player?.embedUrl || '';
    if (!embedUrl) throw new Error('hkdoll 未找到嵌入播放地址');
    const stream = decodeEmbedToken(embedUrl);
    if (!stream || isPrivateOrUnsafeUrl(stream)) throw new Error('hkdoll 解密后的播放地址无效或被拦截');
    if (!stream.startsWith('https://')) throw new Error('hkdoll 仅允许 HTTPS 播放流');
    rememberMediaHost(stream);
    return { url: stream, preferProxy: false };
  }

  async function health() {
    const t0 = Date.now();
    try {
      const res = await list({ category: 'all', page: 1 });
      return {
        ok: res.items.length > 0,
        latencyMs: Date.now() - t0,
        count: res.items.length,
        detail: res.items.length ? '玩偶聚合列表正常' : '返回空列表'
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        count: 0,
        detail: String(err?.message || err)
      };
    }
  }

  return { getCategories, list, detail, play, health, rememberMediaHost, isIssuedMediaHost };
}
