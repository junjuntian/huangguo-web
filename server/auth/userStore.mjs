// 多用户账户持久化存储（零外部依赖，使用 node:crypto scrypt 哈希 + 原子写入）
// 管理员账号仍由环境变量 AUTH_USER / AUTH_PASS 托管；普通账号存入独立 JSON 文件，绝不入 Git。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const USERNAME_RE = /^[a-zA-Z0-9._-]{2,32}$/;
const PASSWORD_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#%!';

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function generateStrongPassword(len = 12) {
  const size = Math.max(8, Math.min(32, Number(len) || 12));
  const bytes = crypto.randomBytes(size * 2);
  let out = '';
  for (let i = 0; i < size; i++) {
    out += PASSWORD_CHARS[bytes[i] % PASSWORD_CHARS.length];
  }
  return out;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPasswordHash(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function validateUsername(raw) {
  const name = String(raw || '').trim();
  if (!USERNAME_RE.test(name)) {
    throw new Error('用户名须为 2–32 位字母、数字、点、下划线或连字符');
  }
  return name;
}

function validatePassword(raw) {
  const pwd = String(raw ?? '');
  if (pwd.length < 6 || pwd.length > 64) {
    throw new Error('密码长度须为 6–64 位');
  }
  if (!pwd.trim()) {
    throw new Error('密码不能全为空白字符');
  }
  return pwd;
}

function sanitizeNote(raw) {
  return String(raw || '').trim().slice(0, 80);
}

export function createUserStore({ filePath, adminUser = '', adminPass = '' }) {
  const storePath = String(filePath || '/var/lib/huangguo-web/users.json').trim();
  const normalizedAdmin = String(adminUser || '').trim();
  const adminMeta = { lastLoginAt: '', lastLoginIp: '' };

  function readUsers() {
    try {
      if (!fs.existsSync(storePath)) return [];
      const raw = fs.readFileSync(storePath, 'utf8').trim();
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.users) ? parsed.users : []);
    } catch (err) {
      console.error('[auth] 读取用户数据失败:', err.message);
      return [];
    }
  }

  function writeUsers(users) {
    const dir = path.dirname(storePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${storePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify({ users }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, storePath);
    try { fs.chmodSync(storePath, 0o600); } catch {}
  }

  function findIndex(users, username) {
    const key = String(username || '').trim().toLowerCase();
    return users.findIndex((u) => String(u.username || '').toLowerCase() === key);
  }

  function toPublicUser(u) {
    return {
      username: u.username,
      role: 'user',
      managedByEnv: false,
      note: u.note || '',
      enabled: u.enabled !== false,
      createdAt: u.createdAt || '',
      updatedAt: u.updatedAt || '',
      lastLoginAt: u.lastLoginAt || '',
      lastLoginIp: u.lastLoginIp || ''
    };
  }

  function authenticate(username, password) {
    const u = String(username || '').trim();
    const p = String(password ?? '');
    if (!u || !p) return { ok: false };

    if (normalizedAdmin && adminPass) {
      const isAdminName = safeEqual(u.toLowerCase(), normalizedAdmin.toLowerCase());
      const isAdminPass = safeEqual(p, adminPass);
      if (isAdminName && isAdminPass) {
        return { ok: true, user: { username: normalizedAdmin, role: 'admin', tokenVersion: 0 } };
      }
      if (isAdminName) return { ok: false };
    }

    const users = readUsers();
    const idx = findIndex(users, u);
    if (idx < 0) return { ok: false };
    const found = users[idx];
    if (found.enabled === false) return { ok: false };
    if (!verifyPasswordHash(p, found.passwordHash)) return { ok: false };
    return {
      ok: true,
      user: {
        username: found.username,
        createdAt: found.createdAt || '',
        role: 'user',
        tokenVersion: Number(found.tokenVersion) || 1
      }
    };
  }

  function recordLogin(username, ip) {
    const now = new Date().toISOString();
    const cleanIp = String(ip || '').slice(0, 64);
    if (normalizedAdmin && String(username || '').toLowerCase() === normalizedAdmin.toLowerCase()) {
      adminMeta.lastLoginAt = now;
      adminMeta.lastLoginIp = cleanIp;
      return;
    }
    const users = readUsers();
    const idx = findIndex(users, username);
    if (idx < 0) return;
    users[idx].lastLoginAt = now;
    users[idx].lastLoginIp = cleanIp;
    writeUsers(users);
  }

  function verifyUserSession(username, tokenVersion) {
    const u = String(username || '').trim();
    if (!u) return null;
    if (normalizedAdmin && safeEqual(u.toLowerCase(), normalizedAdmin.toLowerCase())) {
      return { username: normalizedAdmin, role: 'admin', tokenVersion: 0 };
    }
    const users = readUsers();
    const idx = findIndex(users, u);
    if (idx < 0) return null;
    const found = users[idx];
    if (found.enabled === false) return null;
    if ((Number(found.tokenVersion) || 1) !== Number(tokenVersion)) return null;
    return {
      username: found.username,
      createdAt: found.createdAt || '',
      role: 'user',
      tokenVersion: Number(found.tokenVersion) || 1
    };
  }

  function listUsers() {
    const list = [];
    if (normalizedAdmin) {
      list.push({
        username: normalizedAdmin,
        role: 'admin',
        managedByEnv: true,
        note: '管理员（环境变量托管）',
        enabled: true,
        createdAt: '',
        updatedAt: '',
        lastLoginAt: adminMeta.lastLoginAt,
        lastLoginIp: adminMeta.lastLoginIp
      });
    }
    const users = readUsers().map(toPublicUser);
    return [...list, ...users];
  }

  function createUser({ username, password, note }) {
    const cleanName = validateUsername(username);
    if (normalizedAdmin && cleanName.toLowerCase() === normalizedAdmin.toLowerCase()) {
      throw new Error('不能创建与管理员重名的账号');
    }
    const users = readUsers();
    if (findIndex(users, cleanName) >= 0) {
      throw new Error('该用户名已存在');
    }
    const plainPassword = (password === undefined || password === null || String(password) === '')
      ? generateStrongPassword(12)
      : validatePassword(password);
    const now = new Date().toISOString();
    const record = {
      username: cleanName,
      passwordHash: hashPassword(plainPassword),
      note: sanitizeNote(note),
      enabled: true,
      tokenVersion: 1,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: '',
      lastLoginIp: ''
    };
    users.push(record);
    writeUsers(users);
    return { user: toPublicUser(record), password: plainPassword };
  }

  function updateUser(username, patch = {}) {
    const target = String(username || '').trim();
    if (normalizedAdmin && target.toLowerCase() === normalizedAdmin.toLowerCase()) {
      throw new Error('管理员账号由环境变量托管，请通过服务器配置修改');
    }
    const users = readUsers();
    const idx = findIndex(users, target);
    if (idx < 0) {
      const err = new Error('账号不存在');
      err.status = 404;
      throw err;
    }

    const user = users[idx];
    let outPassword = undefined;

    if (patch.note !== undefined) {
      user.note = sanitizeNote(patch.note);
    }
    if (patch.enabled !== undefined) {
      const nextEnabled = !!patch.enabled;
      if (nextEnabled === false && user.enabled !== false) {
        // 禁用账号立即递升 tokenVersion，踢下线所有旧设备
        user.tokenVersion = (Number(user.tokenVersion) || 1) + 1;
      }
      user.enabled = nextEnabled;
    }
    if (patch.password !== undefined) {
      const pwd = String(patch.password) === ''
        ? generateStrongPassword(12)
        : validatePassword(patch.password);
      user.passwordHash = hashPassword(pwd);
      // 重设密码立即递升 tokenVersion，踢下线所有旧设备
      user.tokenVersion = (Number(user.tokenVersion) || 1) + 1;
      outPassword = pwd;
    }
    user.updatedAt = new Date().toISOString();
    writeUsers(users);

    const out = { user: toPublicUser(user) };
    if (outPassword !== undefined) out.password = outPassword;
    return out;
  }

  function deleteUser(username) {
    const target = String(username || '').trim();
    if (normalizedAdmin && target.toLowerCase() === normalizedAdmin.toLowerCase()) {
      throw new Error('不能删除管理员账号');
    }
    const users = readUsers();
    const idx = findIndex(users, target);
    if (idx < 0) {
      const err = new Error('账号不存在');
      err.status = 404;
      throw err;
    }
    users.splice(idx, 1);
    writeUsers(users);
    return { ok: true };
  }

  return {
    authenticate,
    recordLogin,
    verifyUserSession,
    listUsers,
    createUser,
    updateUser,
    deleteUser
  };
}
