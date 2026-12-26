import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { io } from 'socket.io-client';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
    server.on('error', reject);
  });
}

async function waitForReady(baseUrl, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/ready`);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Server at ${baseUrl} did not become ready within ${timeoutMs}ms`);
}

function startServer({ port, dataDir, extraEnv = {} }) {
  return spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      DATA_DIR: dataDir,
      JWT_SECRET: crypto.randomBytes(32).toString('hex'),
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      ALLOWED_ORIGINS: 'http://localhost:5173',
      SANDBOX_DOCKER: 'false',
      DATABASE_URL: '',
      REDIS_URL: '',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, 3000).unref();
  });
}

async function apiRequest(baseUrl, urlPath, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON response
  }
  return { status: res.status, json, text, headers: res.headers };
}

describe('Startup validation', () => {
  it('exits non-zero when JWT_SECRET is missing', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-ide-jwt-'));
    try {
      const code = await new Promise((resolve) => {
        const child = startServer({ port: 0, dataDir: tmpDir, extraEnv: { JWT_SECRET: '' } });
        child.once('exit', resolve);
      });
      assert.notEqual(code, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exits non-zero when JWT_SECRET is shorter than 32 bytes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-ide-jwt-short-'));
    try {
      const code = await new Promise((resolve) => {
        const child = startServer({ port: 0, dataDir: tmpDir, extraEnv: { JWT_SECRET: 'too-short-secret' } });
        child.once('exit', resolve);
      });
      assert.notEqual(code, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Collab IDE API, Auth, RBAC, WebSocket, and Sandbox', () => {
  let tmpDir;
  let port;
  let baseUrl;
  let srv;
  let ownerToken;
  let ownerId;
  let inviteCode;
  let outsiderToken;
  let editorToken;
  let editorId;
  let adminToken;
  let adminId;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-ide-test-'));
    port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    srv = startServer({ port, dataDir: tmpDir });
    await waitForReady(baseUrl);
  });

  after(async () => {
    await stopServer(srv);
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exposes /api/health and /api/ready probes with Monaco-compatible CSP', async () => {
    const health = await apiRequest(baseUrl, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');
    const csp = health.headers.get('content-security-policy');
    assert.ok(csp && csp.includes("worker-src 'self' blob:"));

    const ready = await apiRequest(baseUrl, '/api/ready');
    assert.equal(ready.status, 200);
    assert.equal(ready.json.status, 'ready');
    assert.equal(ready.json.db.ok, true);
  });

  it('blocks unauthenticated access to all workspace GET, AI, and WebSocket routes', async () => {
    for (const p of [
      '/api/users',
      '/api/workspace',
      '/api/files',
      '/api/files/f_readme/versions',
      '/api/chat',
      '/api/comments/f_readme',
      '/api/activity'
    ]) {
      const r = await apiRequest(baseUrl, p);
      assert.equal(r.status, 401, `expected 401 for ${p}`);
    }

    for (const p of ['/api/ai/explain', '/api/ai/generate', '/api/ai/refactor', '/api/ai/chat']) {
      const r = await apiRequest(baseUrl, p, {
        method: 'POST',
        body: { code: 'x', prompt: 'x', message: 'x' }
      });
      assert.equal(r.status, 401, `expected 401 for ${p}`);
    }

    await new Promise((resolve, reject) => {
      const badSocket = io(baseUrl, { transports: ['websocket'], reconnection: false });
      badSocket.on('connect', () => {
        badSocket.disconnect();
        reject(new Error('Unauthenticated socket should not connect'));
      });
      badSocket.on('connect_error', (err) => {
        badSocket.disconnect();
        assert.match(err.message, /Unauthorized/i);
        resolve();
      });
    });
  });

  it('disables fake OAuth endpoint (501) and rejects disallowed CORS origins (403)', async () => {
    const oauth = await apiRequest(baseUrl, '/api/auth/oauth', { method: 'POST', body: { provider: 'github' } });
    assert.equal(oauth.status, 501);

    const corsRes = await apiRequest(baseUrl, '/api/health', { headers: { Origin: 'https://evil.example' } });
    assert.equal(corsRes.status, 403);
  });

  it('enforces password policy and assigns owner only to first user regardless of requested role', async () => {
    const weak = await apiRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { name: 'Weak', email: 'weak@test.com', password: '123' }
    });
    assert.equal(weak.status, 400);

    const ownerReg = await apiRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { name: 'Alice Owner', email: 'alice@test.com', password: 'Password123!', role: 'viewer' }
    });
    assert.equal(ownerReg.status, 201);
    assert.equal(ownerReg.json.user.role, 'owner');
    assert.equal(ownerReg.json.user.isMember, true);
    ownerToken = ownerReg.json.token;
    ownerId = ownerReg.json.user.id;

    const dup = await apiRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { name: 'Dup', email: 'alice@test.com', password: 'Password123!' }
    });
    assert.equal(dup.status, 409);

    const ws = await apiRequest(baseUrl, '/api/workspace', { token: ownerToken });
    assert.equal(ws.status, 200);
    assert.ok(ws.json.inviteCode);
    inviteCode = ws.json.inviteCode;
  });

  it('gates non-first workspace membership behind inviteCode', async () => {
    const badInvite = await apiRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { name: 'Bad', email: 'bad@test.com', password: 'Password123!', inviteCode: 'INVALID' }
    });
    assert.equal(badInvite.status, 400);

    const outsider = await apiRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { name: 'Outsider', email: 'outsider@test.com', password: 'Password123!', role: 'owner' }
    });
    assert.equal(outsider.status, 201);
    assert.equal(outsider.json.user.role, 'viewer');
    assert.equal(outsider.json.user.isMember, false);
    outsiderToken = outsider.json.token;

    for (const p of ['/api/users', '/api/workspace', '/api/files', '/api/chat', '/api/comments/f_readme', '/api/activity']) {
      assert.equal((await apiRequest(baseUrl, p, { token: outsiderToken })).status, 403);
    }

    await new Promise((resolve, reject) => {
      const s = io(baseUrl, { auth: { token: outsiderToken }, transports: ['websocket'], reconnection: false });
      s.on('connect', () => {
        s.disconnect();
        reject(new Error('Non-member socket should not connect'));
      });
      s.on('connect_error', (err) => {
        s.disconnect();
        assert.match(err.message, /Forbidden/i);
        resolve();
      });
    });

    const joinRes = await apiRequest(baseUrl, '/api/workspace/join', {
      method: 'POST',
      token: outsiderToken,
      body: { inviteCode }
    });
    assert.equal(joinRes.status, 200);
    assert.equal(joinRes.json.isMember, true);
    assert.equal(joinRes.json.workspace.inviteCode, undefined);
  });

  it('enforces RBAC permissions and role hierarchy', async () => {
    // Viewer (outsider after joining) cannot write/execute/AI
    assert.equal((await apiRequest(baseUrl, '/api/files', { method: 'POST', token: outsiderToken, body: { name: 'x.js' } })).status, 403);
    assert.equal((await apiRequest(baseUrl, '/api/files/f_readme', { method: 'PUT', token: outsiderToken, body: { content: 'hack' } })).status, 403);
    assert.equal((await apiRequest(baseUrl, '/api/files/f_readme', { method: 'DELETE', token: outsiderToken })).status, 403);
    assert.equal((await apiRequest(baseUrl, '/api/execute', { method: 'POST', token: outsiderToken, body: { code: 'print(1)', language: 'python' } })).status, 403);
    assert.equal((await apiRequest(baseUrl, '/api/ai/explain', { method: 'POST', token: outsiderToken, body: { code: 'x' } })).status, 403);

    const adminReg = await apiRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { name: 'Bob Admin', email: 'bob@test.com', password: 'Password123!', inviteCode }
    });
    assert.equal(adminReg.status, 201);
    assert.equal(adminReg.json.user.role, 'viewer');
    assert.equal(adminReg.json.user.isMember, true);
    adminToken = adminReg.json.token;
    adminId = adminReg.json.user.id;

    const editorReg = await apiRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { name: 'Charlie Editor', email: 'charlie@test.com', password: 'Password123!', inviteCode }
    });
    editorToken = editorReg.json.token;
    editorId = editorReg.json.user.id;

    assert.equal((await apiRequest(baseUrl, `/api/workspace/members/${adminId}/role`, { method: 'PUT', token: ownerToken, body: { newRole: 'superadmin' } })).status, 400);
    assert.equal((await apiRequest(baseUrl, `/api/workspace/members/${adminId}/role`, { method: 'PUT', token: ownerToken, body: { newRole: 'admin' } })).status, 200);
    assert.equal((await apiRequest(baseUrl, `/api/workspace/members/${ownerId}/role`, { method: 'PUT', token: adminToken, body: { newRole: 'viewer' } })).status, 403);
    assert.equal((await apiRequest(baseUrl, `/api/workspace/members/${editorId}/role`, { method: 'PUT', token: adminToken, body: { newRole: 'admin' } })).status, 403);
    assert.equal((await apiRequest(baseUrl, `/api/workspace/members/${adminId}/role`, { method: 'PUT', token: adminToken, body: { newRole: 'editor' } })).status, 400);
    assert.equal((await apiRequest(baseUrl, `/api/workspace/members/${editorId}/role`, { method: 'PUT', token: adminToken, body: { newRole: 'editor' } })).status, 200);
  });

  it('validates filenames, prevents duplicates, backs up on restore, and cleans orphaned records on delete', async () => {
    assert.equal((await apiRequest(baseUrl, '/api/files', { method: 'POST', token: ownerToken, body: { name: '../evil.js' } })).status, 400);
    assert.equal((await apiRequest(baseUrl, '/api/files', { method: 'POST', token: ownerToken, body: { name: 'a/b.js' } })).status, 400);

    const folder = await apiRequest(baseUrl, '/api/files', { method: 'POST', token: ownerToken, body: { name: 'src', isFolder: true } });
    assert.equal(folder.status, 201);
    assert.equal((await apiRequest(baseUrl, '/api/files', { method: 'POST', token: ownerToken, body: { name: 'src', isFolder: true } })).status, 409);

    const file = await apiRequest(baseUrl, '/api/files', {
      method: 'POST',
      token: editorToken,
      body: { name: 'app.js', parentId: folder.json.id, content: 'v1' }
    });
    assert.equal(file.status, 201);
    assert.equal((await apiRequest(baseUrl, `/api/files/${file.json.id}`, { method: 'DELETE', token: editorToken })).status, 403);

    const v1Id = (await apiRequest(baseUrl, `/api/files/${file.json.id}/versions`, { token: ownerToken })).json[0].id;
    await apiRequest(baseUrl, `/api/files/${file.json.id}`, { method: 'PUT', token: editorToken, body: { content: 'v2-changed' } });
    const restore = await apiRequest(baseUrl, `/api/files/${file.json.id}/restore`, { method: 'POST', token: editorToken, body: { versionId: v1Id } });
    assert.equal(restore.status, 200);
    assert.equal(restore.json.file.content, 'v1');
    const versionsAfter = (await apiRequest(baseUrl, `/api/files/${file.json.id}/versions`, { token: ownerToken })).json;
    assert.ok(versionsAfter.some((v) => v.content === 'v2-changed' && /Backup before restoring/.test(v.commitMessage)));

    const cAdd = await apiRequest(baseUrl, `/api/comments/${file.json.id}`, { method: 'POST', token: editorToken, body: { line: 1, text: 'review note' } });
    assert.equal(cAdd.status, 201);
    const cPatch = await apiRequest(baseUrl, `/api/comments/${file.json.id}/${cAdd.json.id}`, { method: 'PATCH', token: ownerToken, body: { resolved: true } });
    assert.equal(cPatch.status, 200);
    assert.equal(cPatch.json.resolved, true);

    assert.equal((await apiRequest(baseUrl, `/api/files/${folder.json.id}`, { method: 'DELETE', token: ownerToken })).status, 200);
    assert.deepEqual((await apiRequest(baseUrl, `/api/files/${file.json.id}/versions`, { token: ownerToken })).json, []);
    assert.deepEqual((await apiRequest(baseUrl, `/api/comments/${file.json.id}`, { token: ownerToken })).json, []);
  });

  it('derives WebSocket identity server-side and blocks viewer code edits', async () => {
    const ownerSocket = io(baseUrl, { auth: { token: ownerToken }, transports: ['websocket'] });
    await new Promise((resolve, reject) => {
      ownerSocket.on('connect', () => {
        ownerSocket.emit('join_workspace');
        resolve();
      });
      ownerSocket.on('connect_error', reject);
    });

    const msg = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('chat_message timeout')), 3000);
      ownerSocket.once('chat_message', (data) => {
        clearTimeout(t);
        resolve(data);
      });
      ownerSocket.emit('chat_send', {
        text: 'hello spoof check',
        userId: 'forged_id',
        userName: 'Evil',
        userRole: 'viewer'
      });
    });
    assert.equal(msg.userId, ownerId);
    assert.equal(msg.userName, 'Alice Owner');
    assert.equal(msg.userRole, 'owner');
    ownerSocket.disconnect();

    const viewerSocket = io(baseUrl, { auth: { token: outsiderToken }, transports: ['websocket'] });
    await new Promise((resolve, reject) => {
      viewerSocket.on('connect', () => {
        viewerSocket.emit('join_workspace');
        resolve();
      });
      viewerSocket.on('connect_error', reject);
    });
    const wsErr = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('error_event timeout')), 3000);
      viewerSocket.once('error_event', (data) => {
        clearTimeout(t);
        resolve(data);
      });
      viewerSocket.emit('code_change', { fileId: 'f_readme', content: 'viewer-overwrite' });
    });
    assert.match(wsErr.error, /Permission denied/i);
    viewerSocket.disconnect();

    const files = (await apiRequest(baseUrl, '/api/files', { token: ownerToken })).json;
    const readme = files.find((f) => f.id === 'f_readme');
    assert.notEqual(readme.content, 'viewer-overwrite');
  });

  it('fails closed on unconfigured AI, disabled sandbox, and unsupported execution language', async () => {
    assert.equal((await apiRequest(baseUrl, '/api/ai/explain', { method: 'POST', token: editorToken, body: { code: 'x' } })).status, 503);
    assert.equal((await apiRequest(baseUrl, '/api/execute', { method: 'POST', token: editorToken, body: { code: 'fn main(){}', language: 'rust' } })).status, 400);
    assert.equal((await apiRequest(baseUrl, '/api/execute', { method: 'POST', token: editorToken, body: { code: 'print(1)', language: 'python' } })).status, 503);
  });

  it('resets removed member role to viewer, revokes JWT, rotates inviteCode, and forces viewer on re-join', async () => {
    const oldInvite = inviteCode;
    const del = await apiRequest(baseUrl, `/api/workspace/members/${adminId}`, { method: 'DELETE', token: ownerToken });
    assert.equal(del.status, 200);
    assert.ok(del.json.inviteCode && del.json.inviteCode !== oldInvite);
    assert.equal((await apiRequest(baseUrl, '/api/auth/me', { token: adminToken })).status, 401);

    const relogin = await apiRequest(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'bob@test.com', password: 'Password123!' }
    });
    assert.equal(relogin.status, 200);
    assert.equal(relogin.json.user.role, 'viewer');
    assert.equal(relogin.json.user.isMember, false);

    assert.equal((await apiRequest(baseUrl, '/api/workspace/join', { method: 'POST', token: relogin.json.token, body: { inviteCode: oldInvite } })).status, 400);
    const rejoin = await apiRequest(baseUrl, '/api/workspace/join', { method: 'POST', token: relogin.json.token, body: { inviteCode: del.json.inviteCode } });
    assert.equal(rejoin.status, 200);
    assert.equal(rejoin.json.user.role, 'viewer');
  });

  it('revokes JWT immediately on logout and returns JSON 404 for unknown API routes', async () => {
    assert.equal((await apiRequest(baseUrl, '/api/auth/logout', { method: 'POST', token: editorToken })).status, 200);
    assert.equal((await apiRequest(baseUrl, '/api/auth/me', { token: editorToken })).status, 401);

    const notFound = await apiRequest(baseUrl, '/api/does-not-exist');
    assert.equal(notFound.status, 404);
    assert.ok(notFound.json?.error);
  });
});

describe('Passwordless legacy account rejection', () => {
  it('blocks login for accounts missing passwordHash', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-ide-legacy-'));
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const dbFile = path.join(tmpDir, 'collab_ide.json');
    fs.writeFileSync(dbFile, JSON.stringify({
      users: [{ id: 'usr_legacy', name: 'Legacy Owner', email: 'legacy@test.com', role: 'owner' }],
      workspace: { id: 'ws_prod', name: 'Test', inviteCode: 'TEST-1234', members: [{ userId: 'usr_legacy', role: 'owner' }] },
      files: [],
      versions: {},
      chat: [],
      activity: [],
      comments: {}
    }));

    const srv = startServer({ port, dataDir: tmpDir });
    try {
      await waitForReady(baseUrl);
      const res = await apiRequest(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'legacy@test.com', password: 'any-password' }
      });
      assert.equal(res.status, 401);
    } finally {
      await stopServer(srv);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('HttpOnly cookies, refresh token rotation, and Yjs CRDT sync', () => {
  let tmpDir;
  let port;
  let baseUrl;
  let srv;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-ide-p3-'));
    port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    srv = startServer({ port, dataDir: tmpDir });
    await waitForReady(baseUrl);
  });

  after(async () => {
    await stopServer(srv);
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function extractCookies(headers) {
    const raw = headers.getSetCookie ? headers.getSetCookie() : [];
    const jar = {};
    for (const entry of raw) {
      const pair = entry.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
    return { jar, raw };
  }

  it('issues HttpOnly access & refresh cookies, rotates refresh tokens, and detects reuse', async () => {
    const reg = await apiRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { name: 'Cookie Owner', email: 'cookie@test.com', password: 'Password123!' }
    });
    assert.equal(reg.status, 201);
    const { jar: jar1, raw: raw1 } = extractCookies(reg.headers);
    assert.ok(jar1.collab_access, 'missing collab_access cookie');
    assert.ok(jar1.collab_refresh, 'missing collab_refresh cookie');
    assert.ok(raw1.every((c) => /HttpOnly/i.test(c)), 'cookies must be HttpOnly');
    const accessRaw = raw1.find((c) => c.startsWith('collab_access='));
    const refreshRaw = raw1.find((c) => c.startsWith('collab_refresh='));
    assert.match(accessRaw, /SameSite=Lax/i);
    assert.match(refreshRaw, /SameSite=Strict/i);

    // Mutating request with disallowed Origin is rejected (CSRF defense-in-depth)
    const csrfBad = await apiRequest(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        Cookie: `collab_refresh=${jar1.collab_refresh}`
      }
    });
    assert.equal(csrfBad.status, 403);

    // Cookie-only /api/auth/me succeeds without Authorization header
    const me = await apiRequest(baseUrl, '/api/auth/me', {
      headers: { Cookie: `collab_access=${jar1.collab_access}` }
    });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.email, 'cookie@test.com');

    // Rotate refresh token
    const refreshed = await apiRequest(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      headers: { Cookie: `collab_refresh=${jar1.collab_refresh}` }
    });
    assert.equal(refreshed.status, 200);
    const { jar: jar2 } = extractCookies(refreshed.headers);
    assert.ok(jar2.collab_refresh && jar2.collab_refresh !== jar1.collab_refresh, 'refresh token must rotate');

    // Reusing the old refresh token triggers reuse detection and revokes the whole family
    const reuse = await apiRequest(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      headers: { Cookie: `collab_refresh=${jar1.collab_refresh}` }
    });
    assert.equal(reuse.status, 401);

    const afterRevoke = await apiRequest(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      headers: { Cookie: `collab_refresh=${jar2.collab_refresh}` }
    });
    assert.equal(afterRevoke.status, 401, 'new token in compromised family must also be revoked');
  });

  it('merges concurrent Yjs CRDT edits from two editors without clobbering and blocks viewers', async () => {
    const Y = await import('yjs');

    const login = await apiRequest(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'cookie@test.com', password: 'Password123!' }
    });
    const { jar: ownerJar } = extractCookies(login.headers);
    const ws = await apiRequest(baseUrl, '/api/workspace', {
      headers: { Cookie: `collab_access=${ownerJar.collab_access}` }
    });
    const inviteCode = ws.json.inviteCode;

    const viewerReg = await apiRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { name: 'Viewer', email: 'v@test.com', password: 'Password123!', inviteCode }
    });
    const { jar: viewerJar } = extractCookies(viewerReg.headers);

    const file = await apiRequest(baseUrl, '/api/files', {
      method: 'POST',
      headers: { Cookie: `collab_access=${ownerJar.collab_access}` },
      body: { name: 'crdt.txt', content: 'HELLO WORLD' }
    });
    assert.equal(file.status, 201);
    const fileId = file.json.id;

    const makeCookieSocket = (accessCookie) => io(baseUrl, {
      transports: ['websocket'],
      extraHeaders: { Cookie: `collab_access=${accessCookie}` }
    });

    const s1 = makeCookieSocket(ownerJar.collab_access);
    const s2 = makeCookieSocket(ownerJar.collab_access);
    const sv = makeCookieSocket(viewerJar.collab_access);

    await Promise.all([s1, s2, sv].map((s) => new Promise((res, rej) => {
      s.on('connect', () => { s.emit('join_workspace'); res(); });
      s.on('connect_error', rej);
    })));

    const doc1 = new Y.Doc();
    const doc2 = new Y.Doc();
    const syncAndJoin = (sock, doc) => new Promise((resolve) => {
      sock.once('yjs_sync_state', ({ state }) => {
        Y.applyUpdate(doc, new Uint8Array(state), 'remote');
        resolve();
      });
      sock.emit('yjs_join', { fileId });
    });

    await Promise.all([syncAndJoin(s1, doc1), syncAndJoin(s2, doc2)]);

    const gotOn1 = new Promise((r) => s1.once('yjs_update', ({ update }) => { Y.applyUpdate(doc1, new Uint8Array(update), 'remote'); r(); }));
    const gotOn2 = new Promise((r) => s2.once('yjs_update', ({ update }) => { Y.applyUpdate(doc2, new Uint8Array(update), 'remote'); r(); }));

    let upd1;
    let upd2;
    doc1.once('update', (u) => { upd1 = u; });
    doc2.once('update', (u) => { upd2 = u; });
    doc1.getText('monaco').insert(0, 'A:');
    doc2.getText('monaco').insert(doc2.getText('monaco').length, ':B');

    s1.emit('yjs_update', { fileId, update: upd1 });
    s2.emit('yjs_update', { fileId, update: upd2 });
    await Promise.all([gotOn1, gotOn2]);

    assert.equal(doc1.getText('monaco').toString(), 'A:HELLO WORLD:B');
    assert.equal(doc2.getText('monaco').toString(), 'A:HELLO WORLD:B');

    // Malformed binary yjs_update & oversized yjs_awareness must not crash the server
    s1.emit('yjs_update', { fileId, update: Buffer.from([0xff, 0xff, 0xff, 0x01]) });
    s1.emit('yjs_awareness', { fileId, update: Buffer.alloc(20 * 1024) });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await apiRequest(baseUrl, '/api/ready')).status, 200);

    // Viewer cannot apply yjs_update
    const viewerErr = new Promise((resolve) => sv.once('error_event', resolve));
    const vDoc = new Y.Doc();
    await syncAndJoin(sv, vDoc);
    let vUpd;
    vDoc.once('update', (u) => { vUpd = u; });
    vDoc.getText('monaco').insert(0, 'HACKED-');
    sv.emit('yjs_update', { fileId, update: vUpd });
    const err = await viewerErr;
    assert.match(err.error, /Permission denied/i);

    s1.disconnect();
    s2.disconnect();
    sv.disconnect();
    doc1.destroy();
    doc2.destroy();
    vDoc.destroy();
  });
});
