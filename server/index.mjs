#!/usr/bin/env node
// 黄果解析站 · VPS Node.js 一体化网关（零外部依赖，需 Node.js 18+）
// 功能：
// 1. 单人私密账号密码鉴权（环境变量 AUTH_USER / AUTH_PASS），未登录拦截所有页面/静态文件/API；
// 2. 极简无信息泄露登录页（/login），零站点名/Logo/注册入口，防爬虫探测；
// 3. 登录按 IP 限流防爆破（连续失败 5 次锁定 15 分钟）+ 常量时间比对 + HttpOnly 签名 Cookie；
// 4. 鉴权通过后复用 worker/index.js 处理 /api/* /media /raw /hls.js，并安全托管前端静态文件。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import crypto, { webcrypto } from 'node:crypto';
import worker, { primaryMedia } from '../worker/index.js';
import { createQuality } from './channels/quality.mjs';
import { createCuratedStore } from './channels/curatedStore.mjs';
import { libraryRequest } from './auth/library.mjs';
import { createChannelManager } from './channels/manager.mjs';
import { createTrafficStore } from './auth/traffic.mjs';
import { createUserStore } from './auth/userStore.mjs';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const AUTH_USERS_FILE = (process.env.AUTH_USERS_FILE || '/var/lib/huangguo-web/users.json').trim();
const CURATED_FILE = (process.env.HG_CURATED_FILE || path.join(path.dirname(AUTH_USERS_FILE), 'curated.json')).trim();
const CURATED_FRAMES_DIR = (process.env.HG_CURATED_FRAMES_DIR || path.join(path.dirname(CURATED_FILE), 'curated-frames')).trim();
const CURATE_SYNC_TOKEN_FILE = path.join(path.dirname(CURATED_FILE), 'curate-sync-token.json');
const curatedStore = createCuratedStore({ filePath: CURATED_FILE, framesDir: CURATED_FRAMES_DIR });
const channelManager = createChannelManager(process.env, { curatedStore });
const mainChannel = {
  id:'main',name:'黄果',adapter:{play:(id,ep)=>primaryMedia(id,ep,process.env)},
  userAgent:'Mozilla/5.0',referer:(process.env.SITE_URL || 'https://huangguoai.io')+'/',
  allowedMediaHosts:(process.env.HG_PRIMARY_HOSTS||'bustvg.cn,bnghgs.cn').split(',')
};
import { createDownloads } from './download.mjs';
const downloads = createDownloads(id => id === 'main' ? mainChannel : channelManager.getChannel(id), channelManager.proxyMediaStream);
const hd = process.env.HG_QUALITY_CACHE && createQuality(channelManager,mainChannel,process.env.HG_QUALITY_CACHE);

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);

const AUTH_USER = (process.env.AUTH_USER || '').trim();
const AUTH_PASS = (process.env.AUTH_PASS || '').trim();
const AUTH_ENABLED = !!(AUTH_USER && AUTH_PASS);
const AUTH_SECRET = (process.env.AUTH_SECRET || '').trim()
  || crypto.createHash('sha256').update(`hg-session:${AUTH_USER}:${AUTH_PASS}`).digest('hex');
const SESSION_COOKIE = 'sid_auth';
// 浏览器 Cookie Max-Age 上限为 400 天（34560000 秒）；配合每次访问自动滑动续期，实现事实上的永久登录
const SESSION_TTL_SEC = Number(process.env.AUTH_TTL_SEC || 400 * 24 * 3600);
const traffic = createTrafficStore(process.env.AUTH_TRAFFIC_FILE || path.join(path.dirname(AUTH_USERS_FILE), 'traffic.json'));
setInterval(traffic.flush, 5000).unref();
process.on('exit', traffic.flush);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(0));

const userStore = createUserStore({
  filePath: AUTH_USERS_FILE,
  adminUser: AUTH_USER,
  adminPass: AUTH_PASS
});

// 登录防爆破：单 IP 连续失败 5 次锁定 15 分钟
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const loginAttempts = new Map();

// 仅允许托管根目录白名单静态文件，彻底杜绝服务端源码/隐藏目录泄露
const ALLOWED_STATIC = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/play.html', { file: 'play.html', type: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/ranks.html', { file: 'ranks.html', type: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/topics.html', { file: 'topics.html', type: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/channels.html', { file: 'channels.html', type: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/channel-play.html', { file: 'channel-play.html', type: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/api.html', { file: 'api.html', type: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/admin.html', { file: 'admin.html', type: 'text/html; charset=utf-8', cache: 'no-store', adminOnly: true }],
  ['/admin', { file: 'admin.html', type: 'text/html; charset=utf-8', cache: 'no-store', adminOnly: true }],
  ['/curate.html', { file: 'curate.html', type: 'text/html; charset=utf-8', cache: 'no-store', adminOnly: true }],
  ['/curate', { file: 'curate.html', type: 'text/html; charset=utf-8', cache: 'no-store', adminOnly: true }],
  ['/style.css', { file: 'style.css', type: 'text/css; charset=utf-8', cache: 'public, max-age=300' }],
  ['/play.css', { file: 'play.css', type: 'text/css; charset=utf-8', cache: 'public, max-age=300' }],
  ['/download.js', { file: 'download.js', type: 'application/javascript; charset=utf-8', cache: 'no-store' }],
  ['/app.js', { file: 'app.js', type: 'application/javascript; charset=utf-8', cache: 'public, max-age=300' }],
  ['/config.js', { file: 'config.js', type: 'application/javascript; charset=utf-8', cache: 'no-store' }],
  ['/favicon.svg', { file: 'favicon.svg', type: 'image/svg+xml', cache: 'public, max-age=86400' }],
  ['/favicon.ico', { file: 'favicon.svg', type: 'image/svg+xml', cache: 'public, max-age=86400' }]
]);

const BASE_SECURITY_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
};

// 极简纯黑隐蔽登录页：零品牌名、零业务词、零注册入口、零外部资源依赖
const STEALTH_LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Sign In</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect x='4' y='4' width='56' height='56' rx='14' fill='%23181818' stroke='%23333' stroke-width='3'/%3E%3Crect x='20' y='30' width='24' height='18' rx='4' fill='none' stroke='%23999' stroke-width='4'/%3E%3Cpath d='M25 30v-5a7 7 0 0 1 14 0v5' fill='none' stroke='%23999' stroke-width='4'/%3E%3C/svg%3E">
<style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%;background:#0d0d0d;color:#f3f3f3;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
body{display:grid;place-items:center;padding:24px;background:radial-gradient(circle at 50% 42%,#1c1c1c 0%,#0d0d0d 62%)}
.card{width:100%;max-width:368px;background:rgba(24,24,24,.94);border:1px solid #2a2a2a;border-radius:12px;padding:36px 30px 32px;box-shadow:0 24px 64px rgba(0,0,0,.65)}
.lock{width:34px;height:34px;margin:0 auto 14px;display:block;color:#8a8a8a}
h1{font-size:22px;font-weight:600;text-align:center;margin-bottom:24px;letter-spacing:.2px;color:#fff}
.field{margin-bottom:14px}
input{width:100%;height:44px;padding:0 14px;background:#222;border:1px solid #333;border-radius:6px;color:#fff;font-size:14px;outline:none;transition:border-color .15s,background .15s}
input::placeholder{color:#777}
input:focus{border-color:#555;background:#262626}
button{width:100%;height:44px;margin-top:8px;border:0;border-radius:6px;background:#e50914;color:#fff;font-size:15px;font-weight:600;cursor:pointer;transition:background .15s,opacity .15s}
button:hover{background:#f6121d}
button:disabled{opacity:.55;cursor:not-allowed}
.err{min-height:20px;margin-top:12px;font-size:12.5px;color:#ff6b6b;text-align:center}
</style>
</head>
<body>
<main class="card">
  <svg class="lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect x="4" y="11" width="16" height="10" rx="2"></rect>
    <path d="M8 11V7a4 4 0 0 1 8 0v4"></path>
  </svg>
  <h1>Sign In</h1>
  <form id="f" autocomplete="on">
    <div class="field"><input id="u" name="username" type="text" placeholder="Username" autocomplete="username" required autofocus></div>
    <div class="field"><input id="p" name="password" type="password" placeholder="Password" autocomplete="current-password" required></div>
    <button id="b" type="submit">Continue</button>
    <div class="err" id="e" role="alert"></div>
  </form>
</main>
<script>
const f=document.getElementById('f'),u=document.getElementById('u'),p=document.getElementById('p'),b=document.getElementById('b'),e=document.getElementById('e');
f.addEventListener('submit',async(ev)=>{
  ev.preventDefault();
  e.textContent='';
  b.disabled=true;
  try{
    const r=await fetch('/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:u.value.trim(),password:p.value})});
    if(r.ok){
      const next=new URLSearchParams(location.search).get('next')||'/';
      location.replace(next.startsWith('/')&&!next.startsWith('//')?next:'/');
      return;
    }
    const d=await r.json().catch(()=>({}));
    e.textContent=d.error||'Invalid credentials';
  }catch(_){
    e.textContent='Connection error';
  }finally{
    b.disabled=false;
  }
});
</script>
</body>
</html>`;

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function signSession(user, tokenVersion = 0) {
  const payload = `v2.${user}.${Number(tokenVersion) || 0}`;
  const mac = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  return `${payload}.${mac}`;
}

function getSession(req) {
  if (!AUTH_ENABLED) return { username: AUTH_USER || 'admin', role: 'admin', tokenVersion: 0 };
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const parts = String(token).split('.');

  // 新版多用户会话：v2.<username>.<tokenVersion>.<mac>
  if (parts.length === 4 && parts[0] === 'v2') {
    const [, user, verStr, mac] = parts;
    if (!/^\d+$/.test(verStr)) return null;
    const expected = crypto.createHmac('sha256', AUTH_SECRET).update(`v2.${user}.${verStr}`).digest('base64url');
    if (!safeEqual(mac, expected)) return null;
    return userStore.verifyUserSession(user, Number(verStr));
  }

  // 向下兼容旧版管理员永久签名（perm.<user>.<mac>）
  if (parts.length === 3 && parts[0] === 'perm') {
    const [, user, mac] = parts;
    if (!safeEqual(user, AUTH_USER)) return null;
    const expected = crypto.createHmac('sha256', AUTH_SECRET).update(`perm.${user}`).digest('base64url');
    return safeEqual(mac, expected) ? { username: AUTH_USER, role: 'admin', tokenVersion: 0 } : null;
  }

  // 向下兼容更早期的带过期时间管理员签名（<user>.<exp>.<mac>）
  if (parts.length === 3) {
    const [user, expStr, mac] = parts;
    if (!safeEqual(user, AUTH_USER)) return null;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return null;
    const expected = crypto.createHmac('sha256', AUTH_SECRET).update(`${user}.${expStr}`).digest('base64url');
    return safeEqual(mac, expected) ? { username: AUTH_USER, role: 'admin', tokenVersion: 0 } : null;
  }

  return null;
}

function buildSessionCookieHeader(req, session) {
  const user = session ? session.username : AUTH_USER;
  const ver = session ? session.tokenVersion : 0;
  const token = signSession(user, ver);
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SEC}`
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

function isAuthed(req) {
  return !!getSession(req);
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw || '')).digest('hex');
}

function verifyCurateSyncToken(req) {
  const token = String(req.headers['x-curate-token'] || '').trim();
  if (!token || token.length < 32) return false;
  try {
    if (!fs.existsSync(CURATE_SYNC_TOKEN_FILE)) return false;
    const rec = JSON.parse(fs.readFileSync(CURATE_SYNC_TOKEN_FILE, 'utf8'));
    if (!rec || !rec.tokenHash || Number(rec.expiresAt || 0) <= Date.now()) return false;
    return safeEqual(hashToken(token), String(rec.tokenHash));
  } catch {
    return false;
  }
}

function isSecureRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function writeJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(obj));
}

function writeLoginPage(res, status = 200) {
  res.writeHead(status, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(STEALTH_LOGIN_HTML);
}

async function readBody(req, limitBytes = 1024 * 64) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) throw new Error('Payload too large');
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

function buildRequestUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'http').toString().split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.headers.host || `${HOST}:${PORT}`).toString().split(',')[0].trim();
  return `${proto}://${host}${req.url || '/'}`;
}

function isBackendPath(pathname) {
  return pathname === '/hls.js' || pathname === '/media' || pathname === '/raw' || pathname === '/api' || pathname.startsWith('/api/');
}

function rewriteCustomCover(ch, item, origin) {
  if (!item || !item.cover) return item;
  const coverCh = item.coverChannelId ? (channelManager.getChannel(item.coverChannelId) || ch) : ch;
  if (!coverCh.proxyCover) return item;
  return { ...item, cover: `${origin}/api/custom/${encodeURIComponent(coverCh.id)}/proxy?url=${encodeURIComponent(item.cover)}` };
}

async function handleAdminApi(req, res, reqUrl, session, curateSyncOnly = false) {
  const extra = (!curateSyncOnly && AUTH_ENABLED) ? { 'Set-Cookie': buildSessionCookieHeader(req, session) } : {};
  const sub = reqUrl.pathname.slice('/api/admin'.length) || '/';
  if (curateSyncOnly) {
    if (!sub.startsWith('/curated/') || sub === '/curated/sync-token') {
      writeJson(res, 403, { error: '同步令牌仅允许访问精选打分接口' });
      return;
    }
  } else if (!session || session.role !== 'admin') {
    writeJson(res, 403, { error: '无权限访问账户管理接口' }, extra);
    return;
  }

  try {
    if (sub === '/users' && req.method === 'GET') {
      writeJson(res, 200, {
        users: userStore.listUsers().map(u => ({ ...u, traffic: traffic.summary(u) })),
        trafficSince: traffic.since,
        trafficError: traffic.error
      }, extra);
      return;
    }

    if (sub === '/users' && req.method === 'POST') {
      const raw = await readBody(req, 16384);
      let body = {};
      try { body = JSON.parse(raw ? raw.toString('utf8') : '{}'); } catch {}
      const created = userStore.createUser({
        username: body.username,
        password: body.password,
        note: body.note
      });
      writeJson(res, 201, created, extra);
      return;
    }

    const userMatch = sub.match(/^\/users\/([^/]+)$/);
    if (userMatch && req.method === 'PATCH') {
      const target = decodeURIComponent(userMatch[1]);
      const raw = await readBody(req, 16384);
      let body = {};
      try { body = JSON.parse(raw ? raw.toString('utf8') : '{}'); } catch {}
      const updated = userStore.updateUser(target, {
        note: body.note,
        enabled: body.enabled,
        password: body.password
      });
      writeJson(res, 200, updated, extra);
      return;
    }

    if (userMatch && req.method === 'DELETE') {
      const target = decodeURIComponent(userMatch[1]);
      const old = userStore.listUsers().find(u => u.username.toLowerCase() === target.toLowerCase());
      const deleted = userStore.deleteUser(target);
      if (old) traffic.remove(old);
      writeJson(res, 200, deleted, extra);
      return;
    }

    if (sub === '/curated/sync-token' && req.method === 'POST') {
      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = Date.now() + 2 * 3600 * 1000;
      fs.mkdirSync(path.dirname(CURATE_SYNC_TOKEN_FILE), { recursive: true });
      fs.writeFileSync(CURATE_SYNC_TOKEN_FILE, JSON.stringify({
        tokenHash: hashToken(token),
        createdAt: new Date().toISOString(),
        expiresAt
      }), { mode: 0o600 });
      writeJson(res, 200, { token, expiresAt }, extra);
      return;
    }

    if (sub === '/curated/sync-token' && req.method === 'DELETE') {
      try { if (fs.existsSync(CURATE_SYNC_TOKEN_FILE)) fs.unlinkSync(CURATE_SYNC_TOKEN_FILE); } catch {}
      writeJson(res, 200, { ok: true }, extra);
      return;
    }

    // 真人精选管理与快筛接口（仅 admin 或有效短期 X-Curate-Token）
    if (sub === '/curated/list' && req.method === 'GET') {
      const filter = reqUrl.searchParams.get('filter') || 'pending';
      const source = reqUrl.searchParams.get('source') || '';
      const minPixels = Number(reqUrl.searchParams.get('minPixels') || 0) || 0;
      const q = reqUrl.searchParams.get('q') || '';
      const page = Number(reqUrl.searchParams.get('page') || 1) || 1;
      const size = Number(reqUrl.searchParams.get('size') || 30) || 30;
      writeJson(res, 200, curatedStore.listAdmin({ filter, source, minPixels, q, page, size }), extra);
      return;
    }

    const curItemMatch = sub.match(/^\/curated\/items\/([^/]+)$/);
    if (curItemMatch && req.method === 'PATCH') {
      const id = decodeURIComponent(curItemMatch[1]);
      const raw = await readBody(req, 16384);
      let body = {};
      try { body = JSON.parse(raw ? raw.toString('utf8') : '{}'); } catch {}
      writeJson(res, 200, curatedStore.reviewItem(id, body), extra);
      return;
    }

    if (sub === '/curated/actors' && req.method === 'POST') {
      const raw = await readBody(req, 16384);
      let body = {};
      try { body = JSON.parse(raw ? raw.toString('utf8') : '{}'); } catch {}
      writeJson(res, 200, curatedStore.updateActorRule(body), extra);
      return;
    }

    if (sub === '/curated/scan/start' && req.method === 'POST') {
      const raw = await readBody(req, 16384);
      let body = {};
      try { body = JSON.parse(raw ? raw.toString('utf8') : '{}'); } catch {}
      writeJson(res, 200, curatedStore.startScan(channelManager, body), extra);
      return;
    }

    if (sub === '/curated/scan/stop' && req.method === 'POST') {
      writeJson(res, 200, { status: curatedStore.stopScan() }, extra);
      return;
    }

    if (sub === '/curated/scan/status' && req.method === 'GET') {
      writeJson(res, 200, curatedStore.getScanStatus(), extra);
      return;
    }

    if (sub === '/curated/import' && req.method === 'POST') {
      const raw = await readBody(req, 8 * 1024 * 1024);
      let body = {};
      try { body = JSON.parse(raw ? raw.toString('utf8') : '{}'); } catch {}
      const records = Array.isArray(body) ? body : (Array.isArray(body.records) ? body.records : []);
      writeJson(res, 200, curatedStore.importVisionScores(records, { overwriteManual: !!body.overwriteManual }), extra);
      return;
    }

    const curFrameMatch = sub.match(/^\/curated\/frame\/([^/]+)$/);
    if (curFrameMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const fname = decodeURIComponent(curFrameMatch[1]);
      const fullPath = curatedStore.getFramePath(fname);
      if (!fullPath) {
        writeJson(res, 404, { error: '帧图片不存在' }, extra);
        return;
      }
      const buf = await fs.promises.readFile(fullPath);
      res.writeHead(200, {
        ...BASE_SECURITY_HEADERS,
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'private, max-age=86400',
        'Content-Length': buf.length,
        ...extra
      });
      res.end(req.method === 'HEAD' ? undefined : buf);
      return;
    }

    writeJson(res, 404, { error: '未知的管理接口' }, extra);
  } catch (err) {
    writeJson(res, err.status || 400, { error: String(err?.message || err) }, extra);
  }
}

async function handleCustomApi(req, res, reqUrl, session) {
  const origin = reqUrl.origin;
  const sub = reqUrl.pathname.slice('/api/custom'.length) || '/';
  const extra = AUTH_ENABLED ? { 'Set-Cookie': buildSessionCookieHeader(req, session) } : {};

  if (sub === '/quality' && req.method === 'POST') {
    // Older tabs interpret null as "display the whole batch".
    writeJson(res,200,{results:null},extra);return;
  }
  if (sub === '/channels' || sub === '/') {
    writeJson(res, 200, { channels: channelManager.listChannels() }, extra);
    return;
  }
  if (sub === '/health') {
    const report = await channelManager.healthAll();
    const ok = report.every((x) => x.ok);
    writeJson(res, ok ? 200 : 502, { ok, channels: report }, extra);
    return;
  }

  const parts = sub.split('/').filter(Boolean);
  const channelId = decodeURIComponent(parts[0] || '');
  const action = parts[1] || '';
  const ch = channelId==='main' && action==='proxy' ? mainChannel : channelManager.getChannel(channelId);
  if (!ch) {
    writeJson(res, 404, { error: '频道不存在或未启用' }, extra);
    return;
  }

  if (action === 'categories') {
    const categories = await ch.adapter.getCategories();
    writeJson(res, 200, { channel: ch.id, name: ch.name, categories }, extra);
    return;
  }

  if (action === 'list') {
    const category = reqUrl.searchParams.get('category') || 'all';
    const q = reqUrl.searchParams.get('q') || '';
    const page = Number(reqUrl.searchParams.get('page') || 1) || 1;
    const size = Number(reqUrl.searchParams.get('size') || 36) || 36;
    const data = await ch.adapter.list({ category, q, page, size });
    data.items = (data.items || []).map(it => ({
      ...rewriteCustomCover(ch, it, origin), quality: hd?.cachedInfo?.(ch.id,String(it.id))
    }));
    writeJson(res, 200, { channel: ch.id, name: ch.name, ...data }, extra);
    return;
  }

  if (action === 'detail') {
    const itemId = decodeURIComponent(parts.slice(2).join('/') || reqUrl.searchParams.get('id') || '');
    const det = await ch.adapter.detail(itemId);
    if (!det) {
      writeJson(res, 404, { error: '未找到该条内容' }, extra);
      return;
    }
    const out = rewriteCustomCover(ch, det, origin);
    if (Array.isArray(out.related)) out.related = out.related.map((it) => rewriteCustomCover(ch, it, origin));
    writeJson(res, 200, { channel: ch.id, channelName: ch.name, data: out }, extra);
    return;
  }

  if (action === 'play') {
    const itemId = reqUrl.searchParams.get('id') || decodeURIComponent(parts[2] || '');
    const ep = reqUrl.searchParams.get('ep') || '1';
    const preferredSource = reqUrl.searchParams.get('source') || reqUrl.searchParams.get('prefer') || '';
    const info = hd ? await hd.play(ch.id,itemId,ep,preferredSource) : await ch.adapter.play(itemId, ep, preferredSource);
    const proxyChId = info.proxyChannelId || ch.id;
    const proxy = `${origin}/api/custom/${encodeURIComponent(proxyChId)}/proxy?url=${encodeURIComponent(info.url)}`;
    writeJson(res, 200, {
      channel: ch.id,
      id: itemId,
      ep,
      url: info.url,
      proxy,
      downloadToken: downloads.issue(session, proxyChId, info.url),
      preferProxy: !!info.preferProxy,
      duration: info.duration || 0,
      activeSource: info.activeSource || ch.id,
      activeSourceName: info.activeSourceName || ch.name,
      lines: Array.isArray(info.lines) ? info.lines : []
    }, extra);
    return;
  }

  if (action === 'proxy') {
    const target = reqUrl.searchParams.get('url') || '';
    const proxied = await channelManager.proxyMediaStream(ch, target, origin, String(req.headers.range || ''));
    if (proxied.stream) {
      const headers = {
        ...BASE_SECURITY_HEADERS,
        'Content-Type': proxied.contentType,
        'Cache-Control': proxied.cache || 'no-store',
        'X-Accel-Buffering': 'no'
      };
      if (proxied.contentLength) headers['Content-Length'] = proxied.contentLength;
      if (proxied.contentRange) headers['Content-Range'] = proxied.contentRange;
      if (proxied.acceptRanges) headers['Accept-Ranges'] = proxied.acceptRanges;
      res.writeHead(proxied.status, headers);
      const nodeStream = Readable.fromWeb(proxied.stream);
      req.on('close', () => { if (!res.writableEnded) nodeStream.destroy(); });
      nodeStream.on('error', () => { if (!res.writableEnded) res.end(); });
      nodeStream.pipe(res);
      return;
    }
    res.writeHead(proxied.status, {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': proxied.contentType,
      'Cache-Control': proxied.cache || 'no-store',
      'Content-Length': proxied.body.length
    });
    res.end(proxied.body);
    return;
  }

  writeJson(res, 404, { error: '未知的自定义频道接口' }, extra);
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(buildRequestUrl(req));
    const pathname = reqUrl.pathname;

    // 1. 认证端点
    if (pathname === '/login') {
      if (isAuthed(req)) {
        res.writeHead(302, { ...BASE_SECURITY_HEADERS, Location: '/' });
        res.end();
        return;
      }
      writeLoginPage(res, 200);
      return;
    }

    if (pathname === '/auth/login' && req.method === 'POST') {
      if (!AUTH_ENABLED) {
        writeJson(res, 200, { ok: true });
        return;
      }
      const ip = getClientIp(req);
      const now = Date.now();
      const rec = loginAttempts.get(ip) || { fails: 0, lockUntil: 0 };
      if (rec.lockUntil > now) {
        writeJson(res, 429, { error: 'Too many attempts. Try again later.' });
        return;
      }

      const raw = await readBody(req, 4096);
      let payload = {};
      try { payload = JSON.parse(raw ? raw.toString('utf8') : '{}'); } catch {}
      const u = String(payload.username || '').trim();
      const p = String(payload.password || '');

      const authRes = userStore.authenticate(u, p);
      if (!authRes.ok) {
        rec.fails += 1;
        if (rec.fails >= MAX_FAILS) {
          rec.lockUntil = now + LOCK_MS;
          rec.fails = 0;
        }
        loginAttempts.set(ip, rec);
        // 统一延迟 250ms 降低在线爆破速率
        await new Promise((r) => setTimeout(r, 250));
        writeJson(res, 401, { error: 'Invalid credentials' });
        return;
      }

      loginAttempts.delete(ip);
      userStore.recordLogin(authRes.user.username, ip);
      traffic.track(authRes.user, req, res, raw?.length || 0);
      writeJson(res, 200, { ok: true }, { 'Set-Cookie': buildSessionCookieHeader(req, authRes.user) });
      return;
    }

    if (pathname === '/auth/logout' && req.method === 'POST') {
      const user = getSession(req);
      if (user) traffic.track(user, req, res);
      const cookieParts = [
        `${SESSION_COOKIE}=`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        'Max-Age=0'
      ];
      if (isSecureRequest(req)) cookieParts.push('Secure');
      writeJson(res, 200, { ok: true }, { 'Set-Cookie': cookieParts.join('; ') });
      return;
    }

    if (pathname === '/auth/status' && req.method === 'GET') {
      const sess = getSession(req);
      if (!sess) {
        writeJson(res, 200, { authenticated: false, authEnabled: AUTH_ENABLED });
      } else {
        traffic.track(sess, req, res);
        writeJson(res, 200, { authenticated: true, authEnabled: AUTH_ENABLED, username: sess.username, role: sess.role });
      }
      return;
    }

    // 2. 全局鉴权拦截：未登录不暴露任何 HTML/JS/CSS/API 信息
    const session = getSession(req);
    const isCurateSyncPath = pathname.startsWith('/api/admin/curated/') && pathname !== '/api/admin/curated/sync-token';
    if (!session && isCurateSyncPath && verifyCurateSyncToken(req)) {
      await handleAdminApi(req, res, reqUrl, null, true);
      return;
    }
    if (!session) {
      if (pathname === '/favicon.ico' || pathname === '/favicon.svg') {
        res.writeHead(204, BASE_SECURITY_HEADERS);
        res.end();
        return;
      }
      if (isBackendPath(pathname) || pathname.endsWith('.js') || pathname.endsWith('.css') || pathname.endsWith('.json')) {
        writeJson(res, 401, {});
        return;
      }
      // 浏览器页面访问直接渲染极简无信息登录页（不跳转暴露路径）
      writeLoginPage(res, 200);
      return;
    }

    traffic.track(session, req, res);
    if (pathname === '/api/download' || pathname.startsWith('/api/download/')) {
      return await downloads.handle(req, res, reqUrl, session, writeJson, readBody);
    }

    if (pathname === '/api/library') {
      let change;
      if (req.method === 'POST' && req.headers['content-type']?.split(';')[0] === 'application/json') {
        try {
          change = JSON.parse((await readBody(req, 32768)).toString());
        } catch {
          return writeJson(res, 400, { error: '请求格式无效' });
        }
      } else if (req.method !== 'GET') {
        return writeJson(res, 405, {});
      }
      const directory = path.join(path.dirname(AUTH_USERS_FILE), 'library');
      const [status, result] = libraryRequest(directory, session, change);
      return writeJson(res, status, result);
    }

    // 2.5 账户管理后台接口（仅 admin 可访问）
    if (pathname === '/api/admin' || pathname.startsWith('/api/admin/')) {
      await handleAdminApi(req, res, reqUrl, session);
      return;
    }

    // 3. 自定义多源频道接口（/api/custom/*）
    if (pathname === '/api/custom' || pathname.startsWith('/api/custom/')) {
      await handleCustomApi(req, res, reqUrl, session);
      return;
    }

    // 4. 后端主业务接口（复用 worker/index.js）
    if (isBackendPath(pathname)) {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) headers.set(k, v.join(', '));
        else headers.set(k, v);
      }
      const body = await readBody(req, 1024 * 512);
      const webReq = new Request(reqUrl.href, {
        method: req.method || 'GET',
        headers,
        body
      });
      const webRes = await worker.fetch(webReq, process.env);
      if (pathname==='/api/play' && webRes.ok) {
        const data=await webRes.clone().json();
        if (data.id) {
          const selected=hd ? await hd.play('main',String(data.id),String(data.ep||1),'',data) : data;
          if (selected.url !== data.url) {
            data.url=selected.url;
            data.proxy=reqUrl.origin+'/api/custom/'+encodeURIComponent(selected.proxyChannelId)+'/proxy?url='+encodeURIComponent(data.url);
            data.hevc=''; data.hevcProxy='';
          }
          data.downloadToken = downloads.issue(session, selected.proxyChannelId || 'main', data.url);
          data.hevcToken = downloads.issue(session, 'main', data.hevc);
          writeJson(res,200,data,AUTH_ENABLED?{'Set-Cookie':buildSessionCookieHeader(req,session)}:{});
          return;
        }
      }
      res.statusCode = webRes.status;
      for (const [k, v] of Object.entries(BASE_SECURITY_HEADERS)) res.setHeader(k, v);
      webRes.headers.forEach((value, key) => res.setHeader(key, value));
      if (AUTH_ENABLED) res.setHeader('Set-Cookie', buildSessionCookieHeader(req, session));
      if (!webRes.body) {
        res.end();
        return;
      }
      Readable.fromWeb(webRes.body).pipe(res);
      return;
    }

    // 5. 白名单前端静态文件托管（页面访问顺手滑动续期 Cookie）
    const staticEntry = ALLOWED_STATIC.get(pathname);
    if (staticEntry && (req.method === 'GET' || req.method === 'HEAD')) {
      if (staticEntry.adminOnly && session.role !== 'admin') {
        res.writeHead(403, { ...BASE_SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      const fullPath = path.join(ROOT_DIR, staticEntry.file);
      const content = await fs.promises.readFile(fullPath);
      const extra = (AUTH_ENABLED && staticEntry.type.startsWith('text/html'))
        ? { 'Set-Cookie': buildSessionCookieHeader(req, session) }
        : {};
      res.writeHead(200, {
        ...BASE_SECURITY_HEADERS,
        'Content-Type': staticEntry.type,
        'Cache-Control': staticEntry.cache,
        'Content-Length': content.length,
        ...extra
      });
      res.end(req.method === 'HEAD' ? undefined : content);
      return;
    }

    res.writeHead(404, { ...BASE_SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (err) {
    writeJson(res, 502, { error: String((err && err.message) || err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[huangguo-web] Server listening on http://${HOST}:${PORT}`);
  console.log(`[huangguo-web] SITE_URL=${process.env.SITE_URL || 'https://huangguoai.io'} AUTH=${AUTH_ENABLED ? 'ON' : 'OFF'}`);
});
