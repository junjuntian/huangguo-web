#!/usr/bin/env node
// 多用户账户管理与鉴权端到端自动化测试（零外部依赖，使用临时目录与随机端口）

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createUserStore } from '../server/auth/userStore.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-auth-test-'));
const usersFile = path.join(tmpDir, 'users.json');
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'AdminTest#1234';
const AUTH_SECRET = crypto.createHash('sha256').update(`hg-session:${ADMIN_USER}:${ADMIN_PASS}`).digest('hex');

async function waitForServer(baseUrl) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/auth/status`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Test server did not start in time');
}

try {
  // ===== 1. 单元测试：userStore =====
  const store = createUserStore({ filePath: usersFile, adminUser: ADMIN_USER, adminPass: ADMIN_PASS });
  assert.equal(store.authenticate(ADMIN_USER, ADMIN_PASS).ok, true);
  assert.equal(store.authenticate(ADMIN_USER, 'wrong').ok, false);
  assert.throws(() => store.createUser({ username: 'Admin', password: 'Password1' }));
  assert.throws(() => store.updateUser('admin', { enabled: false }));
  assert.throws(() => store.deleteUser('admin'));

  const created = store.createUser({ username: 'unit_user', note: '测试备注' });
  assert.equal(created.password.length, 12);
  const rawDisk = fs.readFileSync(usersFile, 'utf8');
  assert.ok(!rawDisk.includes(created.password), '落盘文件绝不能包含明文密码');
  assert.ok(rawDisk.includes('scrypt$'), '落盘密码必须使用 scrypt 哈希');

  const authOk = store.authenticate('unit_user', created.password);
  assert.equal(authOk.ok, true);
  store.recordLogin('unit_user', '1.2.3.4');
  const ver1 = authOk.user.tokenVersion;
  assert.ok(store.verifyUserSession('unit_user', ver1));

  // 禁用后立即失效
  store.updateUser('unit_user', { enabled: false });
  assert.equal(store.verifyUserSession('unit_user', ver1), null);
  assert.equal(store.authenticate('unit_user', created.password).ok, false);

  // 重新启用后可登录，重置密码后旧会话失效且旧密失败
  store.updateUser('unit_user', { enabled: true });
  const authRe = store.authenticate('unit_user', created.password);
  assert.equal(authRe.ok, true);
  const ver2 = authRe.user.tokenVersion;
  const reset = store.updateUser('unit_user', { password: 'NewPassword#99' });
  assert.equal(reset.password, 'NewPassword#99');
  assert.equal(store.verifyUserSession('unit_user', ver2), null);
  assert.equal(store.authenticate('unit_user', created.password).ok, false);
  assert.equal(store.authenticate('unit_user', 'NewPassword#99').ok, true);

  store.deleteUser('unit_user');
  assert.equal(store.authenticate('unit_user', 'NewPassword#99').ok, false);

  // ===== 2. 端到端 HTTP 测试：server/index.mjs =====
  const port = 18000 + Math.floor(Math.random() * 5000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      AUTH_USER: ADMIN_USER,
      AUTH_PASS: ADMIN_PASS,
      AUTH_USERS_FILE: usersFile,
      AUTH_TTL_SEC: '34560000'
    },
    stdio: 'ignore'
  });

  try {
    await waitForServer(baseUrl);

    // 未登录访问
    const rUnauthAdminPage = await fetch(`${baseUrl}/admin.html`);
    const unauthHtml = await rUnauthAdminPage.text();
    assert.ok(unauthHtml.includes('Sign In'), '未登录访问 admin.html 仅返回隐蔽登录页');
    assert.equal((await fetch(`${baseUrl}/api/admin/users`)).status, 401);

    // admin 登录
    const rAdminLogin = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS })
    });
    assert.equal(rAdminLogin.status, 200);
    const adminCookie = (rAdminLogin.headers.get('set-cookie') || '').split(';')[0];
    const adminStatus = await (await fetch(`${baseUrl}/auth/status`, { headers: { Cookie: adminCookie } })).json();
    assert.equal(adminStatus.role, 'admin');
    assert.equal((await fetch(`${baseUrl}/admin.html`, { headers: { Cookie: adminCookie } })).status, 200);

    // 兼容旧版 perm.admin.* Cookie
    const permPayload = `perm.${ADMIN_USER}`;
    const permMac = crypto.createHmac('sha256', AUTH_SECRET).update(permPayload).digest('base64url');
    const legacyCookie = `sid_auth=${encodeURIComponent(`${permPayload}.${permMac}`)}`;
    const legacySt = await (await fetch(`${baseUrl}/auth/status`, { headers: { Cookie: legacyCookie } })).json();
    assert.equal(legacySt.authenticated, true);
    assert.equal(legacySt.role, 'admin');

    // admin 创建普通用户 friend1
    const rCreate = await fetch(`${baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'friend1', note: '好友测试' })
    });
    assert.equal(rCreate.status, 201);
    const createdFriend = await rCreate.json();
    assert.equal(createdFriend.user.username, 'friend1');
    assert.equal(createdFriend.password.length, 12);

    // friend1 登录：可访问首页和频道接口，但禁止访问管理后台页面与 API
    const rFriendLogin = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'friend1', password: createdFriend.password })
    });
    assert.equal(rFriendLogin.status, 200);
    const friendSc = rFriendLogin.headers.get('set-cookie') || '';
    assert.ok(friendSc.includes('Max-Age=34560000'), '朋友账号 Cookie 应为 400 天永久滑动续期');
    const friendCookie = friendSc.split(';')[0];

    const fStatus = await (await fetch(`${baseUrl}/auth/status`, { headers: { Cookie: friendCookie } })).json();
    assert.equal(fStatus.role, 'user');
    assert.equal((await fetch(`${baseUrl}/`, { headers: { Cookie: friendCookie } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/admin.html`, { headers: { Cookie: friendCookie } })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: friendCookie } })).status, 403);

    // 两次独立登录共享观影数据，换账号后的旧页面不能写入。
    const library = async (Cookie) => (await fetch(baseUrl + '/api/library', { headers: { Cookie } })).json();
    const { account } = await library(friendCookie);
    const change = (action, item, Cookie = friendCookie) => fetch(baseUrl + '/api/library', {
      method: 'POST', headers: { Cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account, action, item })
    });
    assert.equal((await fetch(baseUrl + '/api/library')).status, 401);
    const item = { vod_id: 'custom:test:1', ep: '1', time: 25, duration: 120 };
    assert.equal((await change('favorite', item)).status, 200);
    assert.equal((await change('progress', item)).status, 200);
    const secondLogin = await fetch(baseUrl + '/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'friend1', password: createdFriend.password })
    });
    const secondCookie = secondLogin.headers.get('set-cookie').split(';')[0];
    assert.equal((await change('progress', { ...item, ep: '2', time: 51 }, secondCookie)).status, 200);
    const synced = await library(friendCookie);
    assert.equal(synced.favorites[0].vod_id, item.vod_id);
    assert.equal(synced.history[0].time, 51);
    assert.equal(Object.keys(synced.episodes).length, 2);
    assert.equal((await change('clearHistory', null, adminCookie)).status, 409);
    const other = await library(adminCookie);
    assert.deepEqual([other.favorites, other.history, other.episodes], [[], [], {}]);
    await change('removeHistory', item);
    assert.deepEqual((await library(secondCookie)).episodes, {});
    await change('progress', item);
    await change('clearHistory');
    assert.equal((await library(secondCookie)).history.length, 0);
    assert.equal((await library(secondCookie)).favorites.length, 1);
    await change('unfavorite', item);
    assert.equal((await library(secondCookie)).favorites.length, 0);

    const stats = async () => {
      const r = await fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: adminCookie } });
      const data = await r.json();
      assert.ok(Date.parse(data.trafficSince));
      assert.equal(data.trafficError, false);
      assert.ok(data.users.find(u => u.role === 'admin').traffic.total > 0);
      return data.users.find(u => u.username === 'friend1')?.traffic;
    };
    const before = await stats();
    assert.ok(before.upload > 0 && before.download > 0);
    const page = await fetch(`${baseUrl}/`, { headers: { Cookie: friendCookie } });
    const size = (await page.arrayBuffer()).byteLength;
    const after = await stats();
    assert.equal(after.total, before.total + size);
    assert.equal(after.download, before.download + size);
    assert.equal(after.upload, before.upload);

    // admin 禁用 friend1 -> 原 Cookie 立即被踢下线
    const rDisable = await fetch(`${baseUrl}/api/admin/users/friend1`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(rDisable.status, 200);
    const kickedHtml = await (await fetch(`${baseUrl}/`, { headers: { Cookie: friendCookie } })).text();
    assert.ok(kickedHtml.includes('Sign In'), '禁用后持原 Cookie 访问首页应立即踢回登录页');
    assert.equal((await fetch(`${baseUrl}/api/custom/channels`, { headers: { Cookie: friendCookie } })).status, 401);

    // admin 删除 friend1
    const rDel = await fetch(`${baseUrl}/api/admin/users/friend1`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });
    assert.equal(rDel.status, 200);
    assert.equal(await stats(), undefined);

    console.log('[PASS] Auth & Admin: scrypt storage, admin CRUD, 403 isolation, instant kick on disable/reset/delete, 400-day Cookie, legacy perm token compat');
  } finally {
    proc.kill('SIGKILL');
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
