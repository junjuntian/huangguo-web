import fs from 'node:fs';
import path from 'node:path';

// Application body bytes, before reverse-proxy compression. Never store paths or session tokens.
const dayKey = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
const keyOf = u => JSON.stringify([u.role, u.username.toLowerCase(), u.createdAt || '']);
const bytes = (data, enc) => typeof data === 'string'
  ? Buffer.byteLength(data, typeof enc === 'string' ? enc : 'utf8')
  : data?.byteLength || 0;

export function createTrafficStore(file, now = Date.now) {
  let state = { since: new Date(now()).toISOString(), accounts: {} };
  let dirty = false;
  let error = false;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isFinite(Date.parse(saved?.since)) || !saved.accounts || typeof saved.accounts !== 'object'
        || Array.isArray(saved.accounts) || Object.values(saved.accounts).some(row =>
          typeof row?.day !== 'string' || ![row.download, row.upload, row.today, row.month].every(Number.isSafeInteger))) {
      throw Error('invalid store');
    }
    state = saved;
  } catch (e) {
    if (e.code === 'ENOENT') dirty = true;
    else {
      // Preserve unreadable data for recovery. Keep the site available and warn the admin.
      console.error('[traffic] read failed', e.code || 'invalid store');
      file = null;
      error = true;
    }
  }

  function flush() {
    if (!dirty || !file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive:true, mode:0o700 });
      fs.writeFileSync(file + '.new', JSON.stringify(state), { mode:0o600 });
      fs.renameSync(file + '.new', file);
      dirty = false;
      error = false;
    } catch (e) {
      if (!error) console.error('[traffic] write failed', e.code);
      error = true;
    }
  }
  flush();

  function summary(user) {
    const row = state.accounts[keyOf(user)];
    const day = dayKey(now());
    const download = row?.download || 0;
    const upload = row?.upload || 0;
    return {
      download, upload, total:download + upload,
      today:row?.day === day ? row.today : 0,
      month:row?.day.slice(0,7) === day.slice(0,7) ? row.month : 0
    };
  }

  function track(user, req, res, received = 0) {
    const key = keyOf(user);
    const row = state.accounts[key] ||= { download:0, upload:0, day:'', today:0, month:0 };
    function record(field, n) {
      if (!n || state.accounts[key] !== row) return;
      const day = dayKey(now());
      if (row.day !== day) {
        if (row.day.slice(0,7) !== day.slice(0,7)) row.month = 0;
        row.today = 0;
        row.day = day;
      }
      row[field] += n;
      row.today += n;
      row.month += n;
      dirty = true;
    }
    record('upload', received);
    if (!req.readableEnded) req.on('data', chunk => record('upload',chunk.length));
    for (const method of ['write','end']) {
      const send = res[method];
      res[method] = function(...args) {
        const sent = !this.writableEnded && !this.destroyed && req.method !== 'HEAD'
          && this.statusCode >= 200 && ![204,304].includes(this.statusCode);
        const result = send.apply(this,args);
        if (sent) record('download', bytes(args[0],args[1]));
        return result;
      };
    }
  }
  function remove(user) {
    delete state.accounts[keyOf(user)];
    dirty = true;
    flush();
  }
  return { track, summary, flush, remove, since:state.since, get error(){return error;} };
}
