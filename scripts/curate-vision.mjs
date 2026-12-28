#!/usr/bin/env node
// 可选本机离线视觉打分同步脚本（供 Windows RX 7900 XTX 后续接入 Ollama / LM Studio 使用）
// 用法示例：
//   node scripts/curate-vision.mjs \
//     --site https://hg.tiantianebmy.top \
//     --cookie "sid_auth=..." \
//     --api http://127.0.0.1:11434/v1 \
//     --model llava-llama3 \
//     --limit 100

import fs from 'node:fs';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) out[a.slice(2)] = argv[++i] ?? 'true';
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const SITE = String(args.site || '').replace(/\/+$/, '');
const COOKIE = String(args.cookie || '');
const API = String(args.api || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
const MODEL = String(args.model || '');
const LIMIT = Math.max(1, Number(args.limit) || 100);
const OUT_FILE = args.out || '';

if (!SITE || !COOKIE || !MODEL) {
  console.error('用法：node scripts/curate-vision.mjs --site https://... --cookie "sid_auth=..." --api http://127.0.0.1:11434/v1 --model <model> [--limit 100]');
  process.exit(1);
}

async function fetchBase64(url, headers = {}) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (!r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  const ct = r.headers.get('content-type') || 'image/jpeg';
  return `data:${ct.split(';')[0]};base64,${buf.toString('base64')}`;
}

async function scoreOne(item) {
  const images = [];
  if (item.cover && item.coverChannelId) {
    const cov = await fetchBase64(`${SITE}/api/custom/${encodeURIComponent(item.coverChannelId)}/proxy?url=${encodeURIComponent(item.cover)}`, { Cookie: COOKIE });
    if (cov) images.push(cov);
  }
  for (const f of (item.frames || []).slice(0, 2)) {
    const b64 = await fetchBase64(`${SITE}/api/admin/curated/frame/${encodeURIComponent(f)}`, { Cookie: COOKIE });
    if (b64) images.push(b64);
  }
  if (!images.length) return null;

  const content = [
    {
      type: 'text',
      text: 'Evaluate these video preview images strictly as JSON: {"faceVisible":boolean,"faceScore":0-10,"bodyScore":0-10,"sharpnessScore":0-10}. No extra text.'
    },
    ...images.map((url) => ({ type: 'image_url', image_url: { url } }))
  ];

  const r = await fetch(`${API}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content }], temperature: 0 }),
    signal: AbortSignal.timeout(60000)
  });
  if (!r.ok) return null;
  const d = await r.json();
  const txt = String(d?.choices?.[0]?.message?.content || '');
  const m = txt.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (typeof j.faceScore !== 'number') return null;
    return {
      id: item.id,
      faceVisible: !!j.faceVisible,
      faceScore: j.faceScore,
      bodyScore: Number(j.bodyScore) || 0,
      sharpnessScore: Number(j.sharpnessScore) || 0,
      model: MODEL
    };
  } catch {
    return null;
  }
}

const listRes = await fetch(`${SITE}/api/admin/curated/list?filter=pending&page=1&size=${Math.min(100, LIMIT)}`, {
  headers: { Cookie: COOKIE }
});
if (!listRes.ok) throw new Error(`拉取待审列表失败: HTTP ${listRes.status}`);
const listData = await listRes.json();
const records = [];
let skipped = 0;

for (const it of (listData.items || []).slice(0, LIMIT)) {
  try {
    const rec = await scoreOne(it);
    if (rec) records.push(rec);
    else skipped++;
  } catch {
    skipped++;
  }
}

if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify({ records }, null, 2));
if (records.length) {
  const imp = await fetch(`${SITE}/api/admin/curated/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: COOKIE },
    body: JSON.stringify({ records })
  });
  console.log('IMPORT_RESULT', imp.status, await imp.text());
}
console.log(JSON.stringify({ scored: records.length, skipped }));
