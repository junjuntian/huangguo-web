#!/usr/bin/env node
// 本机离线视觉大模型打分同步脚本（支持 AMD RX 7900 XTX llama-server / Ollama / LM Studio）
// 用法示例：
//   node scripts/curate-vision.mjs \
//     --site https://hg.tiantianebmy.top \
//     --token-file .local-vision/token.txt \
//     --api http://127.0.0.1:11435/v1 \
//     --model qwen3-vl \
//     --all --concurrency 4 --batch 20 --skip-cover

import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = 'true';
    else { out[a.slice(2)] = next; i++; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const SITE = String(args.site || '').replace(/\/+$/, '');
const TOKEN = String(args.token || (args['token-file'] && fs.existsSync(args['token-file']) ? fs.readFileSync(args['token-file'], 'utf8') : '')).trim();
const COOKIE = String(args.cookie || '').trim();
const API = String(args.api || 'http://127.0.0.1:11435/v1').replace(/\/+$/, '');
const MODEL = String(args.model || 'qwen3-vl');
const FILTER = String(args.filter || 'pending');
const ALL = args.all === 'true';
const LIMIT = ALL ? Infinity : Math.max(1, Number(args.limit) || 15);
const CONCURRENCY = Math.max(1, Math.min(8, Number(args.concurrency) || 4));
const BATCH = Math.max(1, Math.min(100, Number(args.batch) || 20));
const SKIP_COVER = args['skip-cover'] === 'true';
const DRY_RUN = args['dry-run'] === 'true';
const CHECKPOINT = args.checkpoint || '';
const OUT_FILE = args.out || '';

if (!SITE || (!TOKEN && !COOKIE)) {
  console.error('缺少必需参数：--site 与 --token / --token-file / --cookie');
  process.exit(1);
}

const authHeaders = TOKEN ? { 'X-Curate-Token': TOKEN } : { Cookie: COOKIE };

const SYSTEM_PROMPT = [
  'You are an objective video thumbnail quality evaluator.',
  'Analyze the provided video frame screenshots strictly and return ONLY one JSON object with these keys:',
  '{"isRealPerson":boolean,"faceVisible":boolean,"faceScore":number,"bodyScore":number,"sharpnessScore":number}',
  'Rules:',
  '- isRealPerson: true ONLY for real camera-shot human actors; false for anime/cartoon/3D/CG/AI-illustration OR photorealistic AI-generated video/short-drama/deepfake (plastic smooth skin, AI-generated lighting/overlays/text-heavy drama posters).',
  '- faceVisible: true ONLY if a woman face is clearly visible (not wearing mask/sunglasses, not fully blurred/cropped/turned away).',
  '- faceScore (1-10 integer, calibrate strictly): 5=average, 6=pleasant, 7=pretty, 8=very attractive, 9=stunning model-level, 10=exceptional. If faceVisible is false, faceScore MUST be <= 4.',
  '- bodyScore (1-10 integer, calibrate strictly): 5=average, 6=good, 7=very good, 8=outstanding slim/curvy model figure, 9=exceptional. Do NOT give 8 to everyone. If body not clearly visible, use 5.',
  '- sharpnessScore (1-10 integer): image clarity, lighting, focus (<=3 means blurry/dark/grainy/low-quality).',
  '- Output raw JSON only. No markdown, no explanations.'
].join('\n');

function suggestTier(rec, pixels) {
  if (!rec.isRealPerson || rec.sharpnessScore <= 3 || (!rec.faceVisible && rec.bodyScore < 7)) return 'rejected';
  if (rec.faceVisible && rec.faceScore >= 8 && rec.sharpnessScore >= 6 && pixels >= 720) return 'S';
  if (rec.bodyScore >= 8 && rec.sharpnessScore >= 6 && pixels >= 720) return 'A';
  if ((rec.faceScore >= 6 || rec.bodyScore >= 6) && rec.sharpnessScore >= 5) return 'B';
  return 'pending';
}

async function fetchBase64(url) {
  const r = await fetch(url, { headers: authHeaders, signal: AbortSignal.timeout(15000) });
  if (!r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 200) return null;
  const ct = r.headers.get('content-type') || 'image/jpeg';
  return `data:${ct.split(';')[0]};base64,${buf.toString('base64')}`;
}

async function fetchAllItems() {
  const collected = [];
  let page = 1;
  while (collected.length < LIMIT) {
    const size = Math.min(100, LIMIT - collected.length);
    const url = `${SITE}/api/admin/curated/list?filter=${encodeURIComponent(FILTER)}&page=${page}&size=${size}`;
    const r = await fetch(url, { headers: authHeaders, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`拉取列表失败 HTTP ${r.status}`);
    const d = await r.json();
    const items = Array.isArray(d.items) ? d.items : [];
    if (!items.length) break;
    collected.push(...items);
    if (page >= (Number(d.pagecount) || 1)) break;
    page++;
  }
  return collected.slice(0, LIMIT);
}

function loadCheckpoint() {
  if (!CHECKPOINT || !fs.existsSync(CHECKPOINT)) return new Set();
  try {
    const arr = JSON.parse(fs.readFileSync(CHECKPOINT, 'utf8'));
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function saveCheckpoint(doneSet) {
  if (!CHECKPOINT) return;
  fs.mkdirSync(path.dirname(CHECKPOINT), { recursive: true });
  fs.writeFileSync(CHECKPOINT, JSON.stringify([...doneSet]));
}

async function scoreOne(item) {
  const images = [];
  for (const f of (item.frames || []).slice(0, 2)) {
    const b64 = await fetchBase64(`${SITE}/api/admin/curated/frame/${encodeURIComponent(f)}`);
    if (b64) images.push(b64);
  }
  if (!SKIP_COVER && item.cover && item.coverChannelId) {
    const cov = await fetchBase64(`${SITE}/api/custom/${encodeURIComponent(item.coverChannelId)}/proxy?url=${encodeURIComponent(item.cover)}`);
    if (cov) images.unshift(cov);
  }
  if (!images.length) return { refused: true, reason: 'no_images' };

  const content = [
    { type: 'text', text: 'Score these video frames according to the JSON rubric.' },
    ...images.map((url) => ({ type: 'image_url', image_url: { url } }))
  ];

  const r = await fetch(`${API}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content }
      ],
      temperature: 0,
      max_tokens: 120,
      response_format: { type: 'json_object' }
    }),
    signal: AbortSignal.timeout(90000)
  });
  if (!r.ok) return { refused: true, reason: `api_${r.status}` };
  const d = await r.json();
  const txt = String(d?.choices?.[0]?.message?.content || '').trim();
  const m = txt.match(/\{[\s\S]*\}/);
  if (!m) return { refused: true, reason: 'non_json', preview: txt.slice(0, 80) };
  try {
    const j = JSON.parse(m[0]);
    const faceScore = Math.max(0, Math.min(10, Number(j.faceScore)));
    if (!Number.isFinite(faceScore)) return { refused: true, reason: 'bad_faceScore' };
    const faceVisible = !!j.faceVisible;
    const clampedFace = !faceVisible ? Math.min(faceScore, 4) : faceScore;
    const bodyScore = Math.max(0, Math.min(10, Number(j.bodyScore) || 5));
    const sharpnessScore = Math.max(0, Math.min(10, Number(j.sharpnessScore) || 5));
    const isRealPerson = j.isRealPerson !== false;
    return {
      refused: false,
      record: {
        id: item.id,
        isRealPerson,
        faceVisible,
        faceScore: Math.round(clampedFace),
        bodyScore: Math.round(bodyScore),
        sharpnessScore: Math.round(sharpnessScore),
        model: MODEL
      }
    };
  } catch {
    return { refused: true, reason: 'json_parse' };
  }
}

async function flushBatch(records) {
  if (!records.length || DRY_RUN) return { updated: 0, skipped: 0 };
  const r = await fetch(`${SITE}/api/admin/curated/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    body: JSON.stringify({ records }),
    signal: AbortSignal.timeout(30000)
  });
  if (!r.ok) throw new Error(`批量导入失败 HTTP ${r.status}: ${await r.text()}`);
  return r.json();
}

const t0 = Date.now();
const doneSet = loadCheckpoint();
const items = (await fetchAllItems()).filter((x) => !doneSet.has(x.id));
console.log(`FETCHED=${items.length} CONCURRENCY=${CONCURRENCY} SKIP_COVER=${SKIP_COVER} DRY_RUN=${DRY_RUN}`);

const dist = { S: 0, A: 0, B: 0, rejected: 0, pending: 0, refused: 0, errors: 0 };
const allRecords = [];
let pendingBatch = [];
let processed = 0;
let idx = 0;
let flushChain = Promise.resolve();

function queueFlush(force = false) {
  if (!pendingBatch.length) return flushChain;
  if (!force && pendingBatch.length < BATCH) return flushChain;
  const toSend = pendingBatch;
  pendingBatch = [];
  flushChain = flushChain.then(async () => {
    await flushBatch(toSend);
    saveCheckpoint(doneSet);
  });
  return flushChain;
}

async function worker() {
  while (true) {
    const i = idx++;
    if (i >= items.length) break;
    const item = items[i];
    try {
      const res = await scoreOne(item);
      if (res.refused) {
        dist.refused++;
        if (DRY_RUN) console.log(`  [REFUSED] ${item.id} (${res.reason}) ${res.preview || ''}`);
      } else {
        const tier = suggestTier(res.record, item.pixels || 0);
        dist[tier]++;
        allRecords.push({ ...res.record, tier, pixels: item.pixels || 0, title: item.title.slice(0, 32) });
        pendingBatch.push(res.record);
        doneSet.add(item.id);
        if (DRY_RUN) {
          console.log(`  [${tier}] f=${res.record.faceScore} b=${res.record.bodyScore} s=${res.record.sharpnessScore} vis=${res.record.faceVisible ? 1 : 0} ${item.pixels}P | ${item.title.slice(0, 34)}`);
        }
      }
    } catch (e) {
      dist.errors++;
      if (DRY_RUN) console.log(`  [ERR] ${item.id} ${String(e.message || e)}`);
    } finally {
      processed++;
      if (pendingBatch.length >= BATCH) await queueFlush(true);
      if (processed % 20 === 0 || processed === items.length) {
        const elapsed = (Date.now() - t0) / 1000;
        const avg = elapsed / Math.max(1, processed);
        const eta = Math.round(avg * (items.length - processed));
        console.log(`PROGRESS ${processed}/${items.length} avg=${avg.toFixed(2)}s eta=${eta}s dist=${JSON.stringify(dist)}`);
      }
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));
await queueFlush(true);
if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify({ dist, records: allRecords }, null, 2));
const totalSec = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`DONE totalSec=${totalSec} processed=${processed} dist=${JSON.stringify(dist)}`);
