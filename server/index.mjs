#!/usr/bin/env node
// 黄果解析站 · VPS Node.js 后端入口（零外部依赖，需 Node.js 18+）
// 直接复用 worker/index.js 的 Web Fetch API 处理逻辑，所有配置通过环境变量传入。

import http from 'node:http';
import { Readable } from 'node:stream';
import { webcrypto } from 'node:crypto';
import worker from '../worker/index.js';

// Node.js 18 默认未全局挂载 WebCrypto，显式注入以兼容 worker/index.js 中的 crypto.subtle
if (!globalThis.crypto) globalThis.crypto = webcrypto;

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);

function buildRequestUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'http').toString().split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.headers.host || `${HOST}:${PORT}`).toString().split(',')[0].trim();
  return `${proto}://${host}${req.url || '/'}`;
}

async function readBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = buildRequestUrl(req);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) headers.set(k, v.join(', '));
      else headers.set(k, v);
    }

    const body = await readBody(req);
    const webReq = new Request(url, {
      method: req.method || 'GET',
      headers,
      body
    });

    const webRes = await worker.fetch(webReq, process.env);
    res.statusCode = webRes.status;
    webRes.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });

    if (!webRes.body) {
      res.end();
      return;
    }

    Readable.fromWeb(webRes.body).pipe(res);
  } catch (err) {
    res.statusCode = 502;
    res.setHeader('content-type', 'application/json;charset=utf-8');
    res.end(JSON.stringify({ error: String((err && err.message) || err) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[huangguo-web] Node backend listening on http://${HOST}:${PORT}`);
  console.log(`[huangguo-web] SITE_URL=${process.env.SITE_URL || 'https://huangguoai.io'}`);
});
