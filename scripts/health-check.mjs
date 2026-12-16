#!/usr/bin/env node
// 黄果解析站 · 极简接口健康检查拨测脚本（零外部依赖，需 Node.js 18+）
// 用法：
//   node scripts/health-check.mjs
// 可选环境变量：
//   SITE_URL       源站地址（默认 https://huangguoai.io）
//   WORKER_URL     可选，你的 Cloudflare Worker 地址（设置后同步校验 Worker /api/ 与 /api/play）
//   HG_SIG_SECRET  可选，Worker 启用了签名校验时传入对应密钥
//   DX_PROTOCOL    加密通道协议名（默认 dx150-edge-v1）
//   DX_PLAYBACK_ENDPOINT  加密播放端点（默认 /api/playback/request）

import { appendFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';

const cryptoApi = globalThis.crypto || webcrypto;

const SITE = (process.env.SITE_URL || 'https://huangguoai.io').replace(/\/+$/, '');
const WORKER = (process.env.WORKER_URL || '').replace(/\/+$/, '');
const SIG_SECRET = (process.env.HG_SIG_SECRET || '').trim();
const DX_PROTOCOL = (process.env.DX_PROTOCOL || 'dx150-edge-v1').trim();
const DX_PLAYBACK_ENDPOINT = (process.env.DX_PLAYBACK_ENDPOINT || '/api/playback/request').trim();
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const TIMEOUT_MS = Number(process.env.HEALTH_TIMEOUT_MS || 15000);

const results = [];

function addResult(name, ok, category, detail) {
  results.push({ name, ok, category, detail });
  const icon = ok ? 'PASS' : 'FAIL';
  console.log(`[${icon}] ${name} | ${category} | ${detail}`);
}

async function fetchWithTimeout(url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function classifyHttpError(status, contentType, snippet) {
  if (status === 403 || status === 429 || status === 503) {
    if (/cloudflare|turnstile|just a moment|attention required/i.test(snippet)) {
      return 'WAF/人机验证拦截';
    }
    return `访问受限 (HTTP ${status})`;
  }
  if (status >= 500) return `源站服务异常 (HTTP ${status})`;
  if (status === 404) return '接口路径可能变更 (HTTP 404)';
  if (!/json/i.test(contentType || '') && /<html/i.test(snippet)) {
    return '返回 HTML 而非 JSON（疑似跳转/拦截）';
  }
  return `HTTP ${status}`;
}

function classifyNetworkError(err) {
  const msg = String(err?.cause?.code || err?.code || err?.name || err?.message || err);
  if (/AbortError|Timeout/i.test(msg)) return '请求超时（域名不可达或线路阻塞）';
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return 'DNS 解析失败（域名可能已更换或被污染）';
  if (/ECONNREFUSED|ECONNRESET|CERT|TLS|SSL/i.test(msg)) return `连接/证书异常 (${msg})`;
  return `网络错误 (${msg})`;
}

// ===== dx150-edge-v1 加密协议实现 =====
function dxB64u(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function dxUb64u(v) {
  const norm = v.replace(/-/g, '+').replace(/_/g, '/');
  return new Uint8Array(Buffer.from(norm, 'base64'));
}
function dxNonce(seq) {
  const b = new Uint8Array(12);
  new DataView(b.buffer).setUint32(8, seq, false);
  return b;
}

async function probeDxPlayback(videoId) {
  const subtle = cryptoApi.subtle;
  const enc = new TextEncoder();
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' };
  const pair = await subtle.generateKey(ecdh, false, ['deriveBits']);
  const pub = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));

  const endpoint = SITE + DX_PLAYBACK_ENDPOINT;
  const hr = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA, 'Referer': SITE + '/' },
    body: JSON.stringify({ v: 1, type: 'hello', client_pub: dxB64u(pub) })
  });
  const hText = await hr.text();
  if (!hr.ok) {
    return { ok: false, category: classifyHttpError(hr.status, hr.headers.get('content-type'), hText), detail: `hello HTTP ${hr.status}` };
  }

  let hello;
  try {
    hello = JSON.parse(hText);
  } catch {
    return { ok: false, category: '加密协议变更', detail: 'hello 响应非合法 JSON' };
  }
  if (!hello || hello.v !== 1 || hello.type !== 'hello' || !hello.server_pub || !hello.salt) {
    return { ok: false, category: '加密协议变更', detail: 'hello 响应缺少必需字段' };
  }

  let rk, sk;
  const info = [DX_PROTOCOL, 'playback', hello.site, hello.kid, hello.sid].join('\n');
  try {
    const sp = await subtle.importKey('raw', dxUb64u(hello.server_pub), ecdh, false, []);
    const shared = await subtle.deriveBits({ name: 'ECDH', public: sp }, pair.privateKey, 256);
    const hkdf = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    const salt = dxUb64u(hello.salt);
    const mk = (dir, op) => subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info + '\n' + dir) },
      hkdf,
      { name: 'AES-GCM', length: 256 },
      false,
      [op]
    );
    [rk, sk] = await Promise.all([mk('req', 'encrypt'), mk('res', 'decrypt')]);
  } catch (e) {
    return { ok: false, category: '加密协议变更', detail: `密钥派生失败: ${e.message}` };
  }

  const lt = Math.floor(Date.now() / 1000);
  const off = (hello.server_time || lt) - lt;
  const seq = 1;
  const ts = Math.floor(Date.now() / 1000) + off;
  const iv = dxNonce(seq);
  const aad = (dir) => ({ name: 'AES-GCM', iv, additionalData: enc.encode([info, dir, seq, ts].join('\n')) });
  const packet = {
    method: 'POST',
    path: `/api/videos/${videoId}/episodes/1/playback`,
    body: Buffer.from('{}').toString('base64'),
    content_type: 'application/json',
    visitor_id: ''
  };
  const cipher = await subtle.encrypt(aad('req'), rk, enc.encode(JSON.stringify({ request: packet })));

  const rr = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA, 'Referer': SITE + '/' },
    body: JSON.stringify({ v: 1, type: 'call', kid: hello.kid, sid: hello.sid, seq, ts, ciphertext: dxB64u(new Uint8Array(cipher)) })
  });
  const rText = await rr.text();
  if (!rr.ok) {
    return { ok: false, category: classifyHttpError(rr.status, rr.headers.get('content-type'), rText), detail: `call HTTP ${rr.status}` };
  }

  let callJson;
  try {
    callJson = JSON.parse(rText);
  } catch {
    return { ok: false, category: '加密协议变更', detail: 'call 响应非合法 JSON' };
  }

  let inner;
  try {
    const plain = await subtle.decrypt(aad('res'), sk, dxUb64u(callJson.ciphertext));
    inner = JSON.parse(new TextDecoder().decode(plain));
  } catch (e) {
    return { ok: false, category: '加密协议变更', detail: `响应解密失败: ${e.message}` };
  }

  if (inner.status !== 200) {
    return { ok: false, category: '业务接口异常', detail: `内层 status=${inner.status}` };
  }

  const body = JSON.parse(Buffer.from(inner.body, 'base64').toString('utf8'));
  const streams = body?.data?.streams || {};
  const playUrl = streams.main || streams.preview || '';
  if (!playUrl) {
    return { ok: false, category: 'JSON 字段变更', detail: '解密成功但缺少 data.streams.main / preview' };
  }
  return { ok: true, category: '正常', detail: `已解出播放流 (${streams.main ? 'main' : 'preview'})` };
}

async function signWorkerHeaders(pathWithQuery) {
  if (!SIG_SECRET) return {};
  const subtle = cryptoApi.subtle;
  const win = Math.floor(Date.now() / 1000 / 300);
  const key = await subtle.importKey('raw', new TextEncoder().encode(SIG_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await subtle.sign('HMAC', key, new TextEncoder().encode(`${win}\n${pathWithQuery}`)));
  const hex = Array.from(sig).map((b) => b.toString(16).padStart(2, '0')).join('');
  return { 'X-HG-Ts': String(win * 300), 'X-HG-Sig': hex };
}

async function main() {
  console.log(`=== Huangguo Health Check ===`);
  console.log(`SITE_URL   : ${SITE}`);
  console.log(`WORKER_URL : ${WORKER || '(未配置，跳过 Worker 检查)'}`);
  console.log('');

  let sampleId = '';

  // 1. 源站列表接口检查
  try {
    const r = await fetchWithTimeout(`${SITE}/api/videos/category/ai-duanju?page=1&size=3&sort=latest`, {
      headers: { 'User-Agent': UA, 'Referer': SITE + '/', 'Accept': 'application/json' }
    });
    const text = await r.text();
    if (!r.ok) {
      addResult('源站分类列表', false, classifyHttpError(r.status, r.headers.get('content-type'), text), `HTTP ${r.status}`);
    } else {
      const data = JSON.parse(text);
      const items = data?.data?.items;
      if (Array.isArray(items) && items.length > 0 && items[0]?.id) {
        sampleId = String(items[0].id);
        addResult('源站分类列表', true, '正常', `返回 ${items.length} 条，样本 id=${sampleId}`);
      } else {
        addResult('源站分类列表', false, 'JSON 字段变更', '响应缺少 data.items 或列表为空');
      }
    }
  } catch (e) {
    addResult('源站分类列表', false, classifyNetworkError(e), String(e.message || e));
  }

  // 2. 源站详情接口检查
  if (sampleId) {
    try {
      const r = await fetchWithTimeout(`${SITE}/api/videos/${encodeURIComponent(sampleId)}`, {
        headers: { 'User-Agent': UA, 'Referer': SITE + '/', 'Accept': 'application/json' }
      });
      const text = await r.text();
      if (!r.ok) {
        addResult('源站剧集详情', false, classifyHttpError(r.status, r.headers.get('content-type'), text), `HTTP ${r.status}`);
      } else {
        const data = JSON.parse(text);
        if (data?.data?.id) {
          addResult('源站剧集详情', true, '正常', `title="${data.data.title || ''}"`);
        } else {
          addResult('源站剧集详情', false, 'JSON 字段变更', '响应缺少 data.id');
        }
      }
    } catch (e) {
      addResult('源站剧集详情', false, classifyNetworkError(e), String(e.message || e));
    }

    // 3. 源站 dx150 加密播放通道检查
    try {
      const dx = await probeDxPlayback(sampleId);
      addResult('源站加密播放 (dx150)', dx.ok, dx.category, dx.detail);
    } catch (e) {
      addResult('源站加密播放 (dx150)', false, classifyNetworkError(e), String(e.message || e));
    }
  }

  // 4. 可选：自有 Worker 端到端检查
  if (WORKER) {
    try {
      const r = await fetchWithTimeout(`${WORKER}/api/`, { headers: { 'Accept': 'application/json' } });
      const text = await r.text();
      if (r.ok) {
        const d = JSON.parse(text);
        addResult('Worker 探活', d?.status === 'ok', d?.status === 'ok' ? '正常' : '响应异常', `site=${d?.site || '-'}`);
      } else {
        addResult('Worker 探活', false, classifyHttpError(r.status, r.headers.get('content-type'), text), `HTTP ${r.status}`);
      }
    } catch (e) {
      addResult('Worker 探活', false, classifyNetworkError(e), String(e.message || e));
    }

    if (sampleId) {
      try {
        const pathWithQuery = `/api/play?url=${encodeURIComponent(`${SITE}/video/${sampleId}/`)}&ep=1`;
        const sig = await signWorkerHeaders(pathWithQuery);
        const r = await fetchWithTimeout(`${WORKER}${pathWithQuery}`, {
          headers: { 'Accept': 'application/json', 'User-Agent': UA, 'Origin': 'https://junjuntian.github.io', ...sig }
        });
        const text = await r.text();
        if (!r.ok) {
          addResult('Worker 播放解析', false, classifyHttpError(r.status, r.headers.get('content-type'), text), `HTTP ${r.status} ${text.slice(0, 80)}`);
        } else {
          const d = JSON.parse(text);
          if (d?.url) {
            addResult('Worker 播放解析', true, '正常', `source=${d.source || '-'}`);
          } else {
            addResult('Worker 播放解析', false, '播放解析失败', '返回缺少 url 字段');
          }
        }
      } catch (e) {
        addResult('Worker 播放解析', false, classifyNetworkError(e), String(e.message || e));
      }
    }
  }

  const failed = results.filter((r) => !r.ok);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `## 黄果接口健康检查 (${new Date().toISOString()})`,
      '',
      `- 源站: \`${SITE}\``,
      `- Worker: \`${WORKER || '未配置'}\``,
      '',
      '| 检查项 | 结果 | 归因 | 详情 |',
      '|---|---|---|---|',
      ...results.map((r) => `| ${r.name} | ${r.ok ? '✅ 通过' : '❌ 失败'} | ${r.category} | ${r.detail} |`)
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  }

  if (failed.length > 0) {
    console.error(`\n检查完成：${failed.length}/${results.length} 项失败。`);
    process.exit(1);
  }
  console.log(`\n检查完成：全部 ${results.length} 项通过。`);
}

main();
