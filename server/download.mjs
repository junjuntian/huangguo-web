import { once } from 'node:events';
import { randomUUID, createHash, webcrypto } from 'node:crypto';
const crypto = webcrypto;
const origin = 'https://media.invalid';

async function sendEpisode(job, res, signal, proxy) {
  const unsupported = 'Unsupported media';
  function start(format) {
    if (res.headersSent) return;
    job.format = format;
    res.writeHead(200, {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(job.name + '.' + format)
    });
  }
  async function write(chunk) {
    signal.throwIfAborted();
    if (!res.write(chunk)) await once(res, 'drain', { signal });
    job.bytes += chunk.length;
  }
  async function read(source, first = false) {
    signal.throwIfAborted();
    const target = new URL(source, origin);
    const value = target.searchParams.get('url');
    if (target.origin !== origin || target.pathname !== job.path || !value) throw Error(unsupported);
    const result = await proxy(job.channel, value, origin);
    if (result.status !== 200) {
      await result.stream?.cancel();
      throw Error(unsupported);
    }
    if (result.body) return new Blob([result.body]);
    const chunks = [];
    let size = 0;
    let direct = false;
    for await (const chunk of result.stream) {
      signal.throwIfAborted();
      if (direct) {
        await write(chunk);
        continue;
      }
      chunks.push(chunk);
      size += chunk.length;
      if (first && size >= 564) {
        const prefix = Buffer.concat(chunks, 564);
        if (prefix.toString('ascii',4,8) === 'ftyp' || (prefix[0] === 71 && prefix[188] === 71)) {
          direct = true;
          start(prefix[0] === 71 ? 'ts' : 'mp4');
          for (const piece of chunks) await write(piece);
          chunks.length = 0;
        }
      }
      if (!direct && size > 32 * 1024 * 1024) throw Error(unsupported);
    }
    return direct ? null : new Blob(chunks);
  }
  async function kind(blob) {
    const bytes = new Uint8Array(await blob.slice(0, 564).arrayBuffer());
    const tag = new TextDecoder().decode(bytes.slice(4, 8));
    if (tag === 'ftyp') return 'mp4';
    if (['moof', 'styp', 'sidx', 'emsg'].includes(tag)) return 'fragment';
    if (bytes[0] === 71 && bytes[188] === 71 && blob.size % 188 === 0) return 'ts';
    if (new TextDecoder().decode(bytes).startsWith('#EXTM3U')) return 'playlist';
    throw Error('视频格式异常，请更换线路后重试');
  }

  function attributes(line) {
    const fields = Object.create(null);
    const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,"]+)(?:,|$)/y;
    const text = line.slice(line.indexOf(':') + 1);
    while (pattern.lastIndex < text.length) {
      const match = pattern.exec(text);
      if (!match || match[1] in fields) throw Error('播放列表属性无效');
      fields[match[1]] = match[2].replace(/^"|"$/g, '');
    }
    return fields;
  }

  function parseKey(line) {
    const fields = attributes(line);
    if (fields.METHOD === 'NONE') return null;
    if (fields.METHOD !== 'AES-128' || (fields.KEYFORMAT && fields.KEYFORMAT !== 'identity')) {
      throw Error('当前加密方式不支持下载');
    }
    if (!crypto.subtle) throw Error('请使用支持 Web Crypto 的 HTTPS 浏览器');
    if (!fields.URI || (fields.IV !== undefined && !/^0x[0-9a-f]{1,32}$/i.test(fields.IV))) {
      throw Error('分片密钥信息无效');
    }
    return { url: fields.URI, iv: fields.IV, key: null };
  }

  async function media(source, encryption, sequence) {
    if (!encryption) return read(source);
    if (!encryption.key) {
      const raw = await read(encryption.url);
      if (raw.size !== 16) throw Error('分片密钥长度异常');
      encryption.key = await crypto.subtle.importKey('raw', await raw.arrayBuffer(), 'AES-CBC', false, ['decrypt']);
    }
    // RFC 8216 section 5.2: unsigned sequence number in network byte order.
    const hex = (encryption.iv ? encryption.iv.slice(2) : sequence.toString(16)).padStart(32, '0');
    const iv = Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16));
    const ciphertext = await read(source);
    try {
      const bytes = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, encryption.key, await ciphertext.arrayBuffer());
      return new Blob([bytes]);
    } catch {
      throw Error('分片解密失败，请刷新播放页后重试');
    }
  }

  let file = await read(job.url, true);
  if (!file) return;
  let format = await kind(file);
  for (let level = 0; format === 'playlist'; level++) {
    if (level > 2 || file.size > 2097152) throw Error(unsupported);
    const lines = (await file.text()).split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    if (lines.some(x => /^#EXT-X-(BYTERANGE|DISCONTINUITY$|GAP|MEDIA:TYPE=AUDIO)/.test(x))) throw Error(unsupported);
    const sources = lines.filter(x => !x.startsWith('#'));
    if (!sources.length) throw Error(unsupported);
    if (lines.some(x => x.startsWith('#EXT-X-STREAM-INF:'))) {
      file = await read(sources[0], true);
      if (!file) return;
      format = await kind(file);
      continue;
    }
    if (!lines.includes('#EXT-X-ENDLIST')) throw Error('仅支持已完结的点播流');
    let duration = 0;
    let encryption = null;
    let sequence = 0n;
    let index = 0;
    let hasMap = false;
    for (const line of lines) {
      signal.throwIfAborted();
      if (line.startsWith('#EXTINF:')) {
        duration = parseFloat(line.slice(8));
      } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        const number = line.split(':')[1];
        if (index || !/^\d{1,20}$/.test(number)) throw Error(unsupported);
        sequence = BigInt(number);
      } else if (line.startsWith('#EXT-X-KEY:')) {
        encryption = parseKey(line);
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const init = attributes(line);
        if (hasMap || index || !init.URI || init.BYTERANGE || (encryption && !encryption.iv)) throw Error(unsupported);
        const header = await media(init.URI, encryption, sequence);
        if (await kind(header) !== 'mp4') throw Error(unsupported);
        start('mp4');
        await write(Buffer.from(await header.arrayBuffer()));
        hasMap = true;
      } else if (!line.startsWith('#')) {
        const part = await media(line, encryption, sequence++);
        if (await kind(part) !== (hasMap ? 'fragment' : 'ts')) throw Error(unsupported);
        start(hasMap ? 'mp4' : 'ts');
        await write(Buffer.from(await part.arrayBuffer()));
        if (!hasMap) job.segments.push([part.size, duration]);
        job.percent = Math.floor(100 * ++index / sources.length);
      }
    }
    return;
  }
  if (!['ts', 'mp4'].includes(format)) throw Error(unsupported);
  start(format);
  await write(Buffer.from(await file.arrayBuffer()));
}

const pending = [];
let active = 0;
function pump() {
  while (active < 2 && pending.length) {
    const next = pending.shift();
    active++;
    next().finally(() => {
      active--;
      pump();
    });
  }
}

export function createDownloads(resolveChannel, proxy) {
  const tickets = new Map();
  const owner = s => JSON.stringify([s.username, s.role, s.createdAt, s.tokenVersion]);
  function issue(session, channel, url) {
    if (tickets.size >= 10000) tickets.delete(tickets.keys().next().value);
    if (!channel || !url) return '';
    const token = randomUUID();
    tickets.set(token, { owner: owner(session), channel, url, expires: Date.now() + 3600000 });
    return token;
  }
  const jobs = new Map();
  setInterval(() => {
    for (const [id, entry] of tickets) if (entry.expires < Date.now()) tickets.delete(id);
    for (const [id, job] of jobs) if (job.expires < Date.now()) jobs.delete(id);
  }, 60000).unref();

  async function handle(req, res, url, session, json, readBody) {
    if (req.method === 'POST' && url.pathname === '/api/download') {
      if (jobs.size >= 2000) return json(res, 429, {});
      if (req.headers['content-type'] !== 'application/json') return json(res, 415, {});
      const { token, name, id } = JSON.parse((await readBody(req, 8192)).toString());
      const entry = tickets.get(token);
      if (!entry || entry.owner !== owner(session) || entry.expires < Date.now()) return json(res, 403, {});
      const channel = resolveChannel(entry.channel);
      if (!channel || typeof name !== 'string' || typeof id !== 'string') return json(res, 400, {});
      const key = randomUUID();
      const suffix = createHash('sha256').update(owner(session) + id).digest('hex').slice(0,16);
      const filename = name.replace(/[<>:"/\|?*\x00-\x1f]/g, '_').slice(0,70) + '-' + suffix;
      const path = '/api/custom/' + encodeURIComponent(channel.id) + '/proxy';
      const source = origin + path + '?url=' + encodeURIComponent(entry.url);
      jobs.set(key, { owner: entry.owner, channel, path, url:source, name:filename, state:'ready',
        bytes:0, segments:[], expires:Date.now()+120000 });
      return json(res, 200, { key, filename });
    }
    const [, , , key, action] = url.pathname.split('/');
    const job = jobs.get(key);
    if (!job || job.owner !== owner(session) || req.method !== 'GET') return json(res, 404, {});
    if (action === 'status') {
      const { state, bytes, percent, format, segments } = job;
      return json(res, 200, { state, bytes, percent, format, segments: state === 'done' ? segments : undefined });
    }
    if (job.state !== 'ready' || pending.length >= 100) return json(res, 409, {});
    job.state = 'queued';
    res.setTimeout(0);
    job.expires = Infinity;
    const controller = new AbortController();
    res.on('close', () => {
      if (res.writableEnded) return;
      controller.abort();
      const index = pending.indexOf(run);
      if (index >= 0) {
        pending.splice(index,1);
        jobs.delete(key);
      }
    });
    async function run() {
      job.state = 'running';
      try {
        await sendEpisode(job, res, controller.signal, proxy);
        job.state = 'done';
        res.end();
      } catch {
        job.state = 'failed';
        if (res.headersSent) res.destroy();
        else if (!res.destroyed) json(res, 502, { error:'Download failed' });
      } finally {
        job.expires = Date.now() + 3600000;
      }
    }
    pending.push(run);
    pump();
  }
  return { issue, handle };
}
