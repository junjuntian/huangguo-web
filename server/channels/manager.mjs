import { createYouziAdapter } from './adapters/youzi.mjs';
import { createYeguoAdapter } from './adapters/yeguo.mjs';
import { createHkdollAdapter } from './adapters/hkdoll.mjs';
import { createCuratedAdapter } from './adapters/curated.mjs';
// 自定义多数据源频道管理器
// 仅从环境变量 CUSTOM_CHANNELS_FILE 或 CUSTOM_CHANNELS_JSON 加载配置，代码库零硬编码第三方站点。

import fs from 'node:fs';
import { createChengguoAdapter } from './adapters/chengguo.mjs';
import { createMacCmsAdapter } from './adapters/maccms.mjs';
import { createStaticJsonAdapter } from './adapters/staticJson.mjs';
import { createPaginatedApiAdapter } from './adapters/paginatedApi.mjs';
import { createAggregateAdapter } from './adapters/aggregate.mjs';

function buildAdapter(cfg, resolveChannels, extraDeps = {}) {
  if (cfg.adapter === 'hkdoll') return createHkdollAdapter(cfg);
  if (cfg.adapter === 'curated') return createCuratedAdapter(cfg, resolveChannels, extraDeps.curatedStore);
  if (cfg.adapter === 'yeguo') return createYeguoAdapter(cfg);
  if (cfg.adapter === 'youzi') return createYouziAdapter(cfg);
  if (cfg.adapter === 'official-link') {
    const url = new URL(cfg.site);
    if (url.protocol !== 'https:') throw Error('仅允许 HTTPS');
    return { externalUrl:url.href, async health() {
      const res = await fetch(url, { signal:AbortSignal.timeout(9000) });
      await res.body?.cancel();
      return { ok:res.ok, detail:'原站入口' };
    }};
  }
  if (cfg.adapter === 'chengguo-api') return createChengguoAdapter(cfg);
  if (cfg.adapter === 'maccms-api') return createMacCmsAdapter(cfg);
  if (cfg.adapter === 'static-json') return createStaticJsonAdapter(cfg);
  if (cfg.adapter === 'paginated-api') return createPaginatedApiAdapter(cfg);
  if (cfg.adapter === 'aggregate') return createAggregateAdapter(cfg, resolveChannels);
  throw new Error(`不支持的适配器类型: ${cfg.adapter}`);
}

export function createChannelManager(env = process.env, extraDeps = {}) {
  let lastMtimeMs = -1;
  let lastJsonStr = '';
  let channels = new Map();

  function loadConfigs() {
    const filePath = (env.CUSTOM_CHANNELS_FILE || '').trim();
    const rawJson = (env.CUSTOM_CHANNELS_JSON || '').trim();

    if (filePath) {
      try {
        const stat = fs.statSync(filePath);
        if (stat.mtimeMs === lastMtimeMs) return channels;
        const content = fs.readFileSync(filePath, 'utf8');
        rebuild(content);
        lastMtimeMs = stat.mtimeMs;
        return channels;
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          channels = new Map();
          lastMtimeMs = -1;
          return channels;
        }
        console.error('[channels] 读取 CUSTOM_CHANNELS_FILE 失败:', err.message);
        return channels;
      }
    }

    if (rawJson !== lastJsonStr) {
      rebuild(rawJson);
      lastJsonStr = rawJson;
    }
    return channels;
  }

  function rebuild(jsonText) {
    const next = new Map();
    if (!jsonText) {
      channels = next;
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (err) {
      console.error('[channels] 频道配置 JSON 解析失败:', err.message);
      return;
    }
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.channels) ? parsed.channels : []);
    // 两阶段构建：先初始化基础数据源，再初始化 aggregate / curated 复合频道
    const isComposite = (raw) => raw && (raw.adapter === 'aggregate' || raw.adapter === 'curated');
    const baseEntries = list.filter((raw) => raw && raw.enabled !== false && !isComposite(raw));
    const aggEntries = list.filter((raw) => raw && raw.enabled !== false && isComposite(raw));
    for (const raw of [...baseEntries, ...aggEntries]) {
      const id = String(raw.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
      if (!id) continue;
      try {
        const adapter = buildAdapter(raw, () => next, extraDeps);
        next.set(id, {
          id,
          name: String(raw.name || id),
          description: String(raw.description || ''),
          adapterType: raw.adapter,
          navGroup: raw.navGroup === 'more' ? 'more' : 'primary',
          allowPublicProbe: !!raw.allowPublicProbe || raw.adapter === 'hkdoll',
          referer: String(raw.referer || ''),
          proxyMedia: !!raw.proxyMedia,
          proxyCover: !!raw.proxyCover,
          allowedMediaHosts: Array.isArray(raw.allowedMediaHosts) ? raw.allowedMediaHosts.map((h) => String(h).toLowerCase()) : [],
          userAgent: String(raw.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36'),
          adapter
        });
      } catch (err) {
        console.error(`[channels] 初始化频道 ${id} 失败:`, err.message);
      }
    }
    // 按配置中的原始顺序重排，确保导航栏与接口顺序严格一致
    const ordered = new Map();
    for (const raw of list) {
      if (!raw || raw.enabled === false) continue;
      const id = String(raw.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
      if (id && next.has(id)) ordered.set(id, next.get(id));
    }
    channels = ordered;
  }

  function listChannels() {
    loadConfigs();
    return Array.from(channels.values()).map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description,
      adapter: c.adapterType, externalUrl:c.adapter.externalUrl,
      navGroup: c.navGroup || 'primary',
      proxyMedia: c.proxyMedia,
      proxyCover: c.proxyCover
    }));
  }

  function getChannel(id) {
    loadConfigs();
    return channels.get(String(id || '')) || null;
  }

  function isAllowedProxyTarget(ch, targetUrl, raw = false) {
    if (ch.adapterType === 'curated' || ch.adapterType === 'aggregate') return false;
    let u;
    try { u = new URL(targetUrl); } catch { return false; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    // 禁止 SSRF 指向本机或内网地址
    const host = u.hostname.toLowerCase();
    if (ch.adapter.externalUrl || u.username || u.password || host.includes(':') || /^127\.|^0\./.test(host)) return false;
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\./.test(host)) {
      return false;
    }
    // 内部只读探测（raw=true）在显式开启 allowPublicProbe 时允许任意公网 HTTPS 媒体域名，绝不放宽对外 /proxy 端点
    if (raw && ch.allowPublicProbe && u.protocol === 'https:') {
      return true;
    }
    if (ch.allowedMediaHosts.length > 0) {
      if (ch.allowedMediaHosts.some((h) => host === h || host.endsWith('.' + h))) return true;
      if (u.protocol === 'https:' && typeof ch.adapter.isIssuedMediaHost === 'function' && ch.adapter.isIssuedMediaHost(host)) {
        return true;
      }
      return false;
    }
    return true;
  }

  function rewriteM3u8Body(ch, text, targetUrl, origin) {
    const base = new URL(targetUrl);
    const rw = (href) => {
      const abs = new URL(href, base).href;
      ch.adapter.rememberMediaHost?.(abs);
      return `${origin}/api/custom/${encodeURIComponent(ch.id)}/proxy?url=${encodeURIComponent(abs)}`;
    };
    return text.split('\n').map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/gi, (_, p1) => `URI="${rw(p1)}"`);
      return rw(t);
    }).join('\n');
  }

  async function proxyMedia(ch, targetUrl, origin, raw = false) {
    const originalUrl = targetUrl;
    if (!isAllowedProxyTarget(ch, targetUrl, raw)) {
      return { status: 403, contentType: 'application/json', body: Buffer.from(JSON.stringify({ error: 'Proxy host not allowed' })) };
    }
    const headers = { 'User-Agent': ch.userAgent };
    if (ch.referer) headers.Referer = ch.referer;
    let r;
    for (let redirects = 0; redirects <= 4; redirects++) {
      r = await fetch(targetUrl, { headers:{...headers,...ch.adapter.mediaHeaders?.(targetUrl)}, redirect: 'manual', signal: AbortSignal.timeout(raw ? 8500 : 30000) });
      if (![301, 302, 303, 307, 308].includes(r.status)) break;
      await r.body?.cancel();
      const location = r.headers.get('location');
      if (!location || redirects === 4) throw new Error('媒体重定向异常');
      targetUrl = new URL(location, targetUrl).href;
      if (!isAllowedProxyTarget(ch, targetUrl, raw)) {
        return { status: 403, contentType: 'text/plain', body: Buffer.from('Proxy redirect not allowed') };
      }
    }
    const ct = r.headers.get('content-type') || 'application/octet-stream';
    const chunks = [];
    let length = 0;
    for await (const chunk of r.body || []) {
      length += chunk.length;
      if (length > (raw ? 12 : 32)*1024*1024) throw Error('媒体分片过大');
      chunks.push(chunk);
    }
    const buf = Buffer.concat(chunks);
    if (raw || !r.ok) return { status: r.status, contentType: ct, body: buf, url:targetUrl };
    const image = ch.adapter.transformImage?.(originalUrl, buf);
    if (image) return image;

    // m3u8 自动重写分片与密钥 URI 走同频道代理，确保 Referer 透传
    if (buf.subarray(0, 7).toString('utf8') === '#EXTM3U') {
      const rewritten = rewriteM3u8Body(ch, buf.toString('utf8'), targetUrl, origin);
      return { status: 200, contentType: 'application/vnd.apple.mpegurl', cache: 'no-store', body: Buffer.from(rewritten, 'utf8') };
    }

    return { status: 200, contentType: ct, cache: 'public, max-age=3600', body: buf };
  }

  async function proxyMediaStream(ch, targetUrl, origin, rangeHeader = '') {
    const originalUrl = targetUrl;
    if (!isAllowedProxyTarget(ch, targetUrl, false)) {
      return { status: 403, contentType: 'application/json', body: Buffer.from(JSON.stringify({ error: 'Proxy host not allowed' })) };
    }
    const headers = { 'User-Agent': ch.userAgent };
    if (ch.referer) headers.Referer = ch.referer;
    const isLikelyM3u8 = /\.m3u8(\?|$)/i.test(targetUrl);
    if (!isLikelyM3u8 && /^bytes=\d*-\d*$/i.test(String(rangeHeader || '').trim())) {
      headers.Range = String(rangeHeader).trim();
    }

    let r;
    for (let redirects = 0; redirects <= 4; redirects++) {
      r = await fetch(targetUrl, {
        headers: { ...headers, ...ch.adapter.mediaHeaders?.(targetUrl) },
        redirect: 'manual',
        signal: AbortSignal.timeout(30000)
      });
      if (![301, 302, 303, 307, 308].includes(r.status)) break;
      await r.body?.cancel();
      const location = r.headers.get('location');
      if (!location || redirects === 4) throw new Error('媒体重定向异常');
      targetUrl = new URL(location, targetUrl).href;
      if (!isAllowedProxyTarget(ch, targetUrl, false)) {
        return { status: 403, contentType: 'text/plain', body: Buffer.from('Proxy redirect not allowed') };
      }
    }

    const ct = r.headers.get('content-type') || 'application/octet-stream';
    const isM3u8 = /\.m3u8(\?|$)/i.test(targetUrl) || /mpegurl/i.test(ct);
    const needsImageTransform = typeof ch.adapter.transformImage === 'function'
      && (/image\/|octet-stream/i.test(ct) || /\.(jpg|jpeg|png|webp|enc)(\?|$)/i.test(originalUrl));

    if (!r.ok || isM3u8 || needsImageTransform) {
      const chunks = [];
      let length = 0;
      for await (const chunk of r.body || []) {
        length += chunk.length;
        if (length > 32 * 1024 * 1024) throw Error('媒体分片过大');
        chunks.push(chunk);
      }
      const buf = Buffer.concat(chunks);
      if (!r.ok) return { status: r.status, contentType: ct, body: buf, url: targetUrl };
      if (needsImageTransform) {
        const image = ch.adapter.transformImage?.(originalUrl, buf);
        if (image) return image;
      }
      if (buf.subarray(0, 7).toString('utf8') === '#EXTM3U') {
        const rewritten = rewriteM3u8Body(ch, buf.toString('utf8'), targetUrl, origin);
        return { status: 200, contentType: 'application/vnd.apple.mpegurl', cache: 'no-store', body: Buffer.from(rewritten, 'utf8') };
      }
      return { status: 200, contentType: ct, cache: 'public, max-age=3600', body: buf };
    }

    return {
      status: r.status,
      contentType: ct,
      contentLength: r.headers.get('content-length') || '',
      contentRange: r.headers.get('content-range') || '',
      acceptRanges: r.headers.get('accept-ranges') || '',
      cache: 'public, max-age=3600',
      stream: r.body
    };
  }

  async function healthAll() {
    loadConfigs();
    const out = [];
    for (const ch of channels.values()) {
      try {
        const res = await ch.adapter.health();
        out.push({ id: ch.id, name: ch.name, adapter: ch.adapterType, ...res });
      } catch (err) {
        out.push({ id: ch.id, name: ch.name, adapter: ch.adapterType, ok: false, latencyMs: 0, count: 0, detail: String(err?.message || err) });
      }
    }
    return out;
  }

  return { listChannels, getChannel, proxyMedia, proxyMediaStream, healthAll };
}
