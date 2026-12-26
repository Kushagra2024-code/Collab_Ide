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
