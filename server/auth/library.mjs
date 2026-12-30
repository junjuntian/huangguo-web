import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

function accountKey(session) {
  const identity = [session.role, session.username.toLowerCase(), session.createdAt || ''];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function metadata(item, id) {
  return {
    vod_id: id,
    vod_name: String(item.vod_name || id).slice(0, 512),
    vod_pic: String(item.vod_pic || '').slice(0, 4096),
    vod_remarks: String(item.vod_remarks || '').slice(0, 256),
    vod_score: String(item.vod_score || '').slice(0, 32)
  };
}

function applyChange(state, { action, item }) {
  if (action === 'clearFavorites') {
    state.favorites = [];
    return true;
  }
  if (action === 'clearHistory') {
    state.history = [];
    state.episodes = {};
    return true;
  }
  const id = item?.vod_id;
  if (typeof id !== 'string' || !id || id.length > 1024) return false;
  if (action === 'favorite' || action === 'unfavorite') {
    state.favorites = state.favorites.filter(x => x.vod_id !== id);
    if (action === 'favorite') {
      state.favorites.unshift({ ...metadata(item, id), addedAt: Date.now() });
      state.favorites = state.favorites.slice(0, 300);
    }
    return true;
  }
  state.history = state.history.filter(x => x.vod_id !== id);
  if (action === 'removeHistory') {
    for (const [key, record] of Object.entries(state.episodes)) {
      if (record.vod_id === id) delete state.episodes[key];
    }
    return true;
  }
  const { ep, time, duration } = item;
  if (action !== 'progress' || typeof ep !== 'string' || !ep || ep.length > 128 ||
      !Number.isSafeInteger(time) || time < 0 || !Number.isSafeInteger(duration) || duration < 0) return false;
  const record = { vod_id: id, ep, time, duration, updatedAt: Date.now() };
  state.history.unshift({ ...metadata(item, id), ...record });
  state.history = state.history.slice(0, 200);
  const key = JSON.stringify([id, ep]);
  delete state.episodes[key];
  state.episodes[key] = record;
  const keys = Object.keys(state.episodes);
  if (keys.length > 600) delete state.episodes[keys[0]];
  return true;
}

// Single Node process: keep read/modify/rename synchronous after reading the body.
export function libraryRequest(directory, session, change) {
  const account = accountKey(session);
  const file = path.join(directory, account + '.json');
  let state = { favorites: [], history: [], episodes: {} };
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (change === undefined) return [200, { account, ...state }];
  if (change?.account !== account) return [409, { error: '登录账号已切换' }];
  if (!applyChange(state, change)) return [400, { error: '记录格式无效' }];
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  return [200, { ok: true }];
}
