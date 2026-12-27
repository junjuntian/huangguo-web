import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { createTrafficStore } from '../server/auth/traffic.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-traffic-'));
const file = path.join(dir, 'traffic.json');
let now = Date.parse('2026-01-30T15:59:59Z');
const user = { username:'Alice', role:'user', createdAt:'2026-01-01' };
const db = createTrafficStore(file, () => now);
const server = createServer(async (req, res) => {
  db.track(user, req, res);
  for await (const _ of req) { /* drain */ }
  if (req.method === 'HEAD') return res.end('ignored');
  if (req.url === '/cached') { res.statusCode = 304; return res.end('ignored'); }
  if (req.url === '/stream') {
    res.statusCode = 206;
    return Readable.from([Buffer.alloc(1024), Buffer.alloc(128)]).pipe(res);
  }
  res.write('测试');
  res.end(Buffer.alloc(4));
});

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  async function send(route, init) {
    const r = await fetch(base + route, init);
    return (await r.arrayBuffer()).byteLength;
  }
  assert.equal(await send('/', {method:'POST', body:'中文'}), 10);
  await send('/', {method:'HEAD'});
  await send('/cached');
  assert.deepEqual(db.summary(user), {upload:6, download:10, total:16, today:16, month:16});
  now += 2000;
  assert.equal(db.summary(user).today, 0);
  assert.equal(await send('/stream'), 1152);
  assert.equal(db.summary(user).month, 1168);
  assert.equal(db.summary(user).today, 1152);
  db.flush();
  now += 86400000;
  const restored = createTrafficStore(file, () => now);
  assert.equal(restored.since, db.since);
  assert.deepEqual(restored.summary(user), {upload:6, download:1162, total:1168, today:0, month:0});
  assert.equal(restored.summary({...user, createdAt:'2026-02-01'}).total, 0);
  restored.remove(user);
  assert.equal(createTrafficStore(file).summary(user).total, 0);
  console.log('[PASS] Account traffic: UTF-8, streamed 206, HEAD/304, Shanghai calendar, persistence and deletion');
} finally {
  server.close();
  fs.rmSync(dir, { recursive:true, force:true });
}
