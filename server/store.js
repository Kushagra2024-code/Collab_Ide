import crypto from 'crypto';
import pg from 'pg';
import { SCHEMA_SQL } from './pgSchema.js';
import { loadDb, saveDb, generateInviteCode, getDbStatus, createDefaultDb } from './db.js';
import logger from './logger.js';

const { Pool } = pg;

const DEFAULT_WORKSPACE_ID = 'ws_prod';
const MAX_ACTIVITY_ENTRIES = 500;
const MAX_VERSIONS_PER_FILE = 100;

function mapUserRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    authProvider: row.auth_provider,
    avatarColor: row.avatar_color,
    initials: row.initials,
    passwordHash: row.password_hash,
    tokenVersion: row.token_version
  };
}

function mapFileRow(row) {
  if (!row) return null;
  const base = {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    path: row.path,
    type: row.type,
    parentId: row.parent_id,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
  };
  if (row.type === 'file') {
    base.language = row.language || 'plaintext';
    base.content = row.content ?? '';
  }
  return base;
}

function mapVersionRow(row) {
  return {
    id: row.id,
    versionNumber: row.version_number,
    timestamp: row.timestamp instanceof Date ? row.timestamp.toISOString() : row.timestamp,
    authorName: row.author_name,
    commitMessage: row.commit_message,
    content: row.content
  };
}

function mapChatRow(row) {
  return {
    id: row.id,
    timestamp: row.timestamp instanceof Date ? row.timestamp.toISOString() : row.timestamp,
    userId: row.user_id,
    userName: row.user_name,
    userRole: row.user_role,
    userAvatarColor: row.user_avatar_color,
    text: row.text,
    codeSnippet: row.code_snippet
  };
}

function mapCommentRow(row) {
  return {
    id: row.id,
    line: row.line,
    authorId: row.author_id,
    author: row.author,
    authorRole: row.author_role,
    text: row.text,
    resolved: row.resolved,
    timestamp: row.timestamp instanceof Date ? row.timestamp.toISOString() : row.timestamp
  };
}

function mapActivityRow(row) {
  return {
    id: row.id,
    timestamp: row.timestamp instanceof Date ? row.timestamp.toISOString() : row.timestamp,
    userId: row.user_id,
    userName: row.user_name,
    userRole: row.user_role,
    action: row.action,
    details: row.details
  };
}

function createJsonStore() {
  let db = loadDb();
  if (!Array.isArray(db.refreshTokens)) db.refreshTokens = [];
  let persistTimer = null;

  const persist = () => {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    saveDb(db);
  };

  const schedulePersist = (delayMs = 500) => {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      saveDb(db);
    }, delayMs);
  };

  const getWsId = () => db.workspace.id;

  return {
    backend: 'json-atomic',
    async init() {},
    async close() {
      persist();
    },
    async status() {
      return getDbStatus();
    },
    getWorkspaceId() {
      return getWsId();
    },
    async getWorkspace() {
      return { ...db.workspace, members: [...db.workspace.members] };
    },
    async rotateInviteCode() {
      db.workspace.inviteCode = generateInviteCode();
      persist();
      return db.workspace.inviteCode;
    },
    async getUserCount() {
      return db.users.length;
    },
    async findUserById(userId) {
      return db.users.find((u) => u.id === userId) || null;
    },
    async findUserByEmail(email) {
      const lower = email.toLowerCase();
      return db.users.find((u) => u.email.toLowerCase() === lower) || null;
    },
    async createUser(user, { joinWorkspace }) {
      db.users.push(user);
      if (joinWorkspace) {
        db.workspace.members.push({ userId: user.id, role: user.role, joinedAt: new Date().toISOString() });
      }
      persist();
      return { user, joinedWorkspace: Boolean(joinWorkspace) };
    },
    async bumpTokenVersion(userId) {
      const user = db.users.find((u) => u.id === userId);
      if (!user) return null;
      user.tokenVersion = (user.tokenVersion || 0) + 1;
      persist();
      return user.tokenVersion;
    },
    async saveRefreshToken({ tokenHash, userId, familyId, expiresAt }) {
      // Prune only expired tokens; keep revoked tokens until expiry for reuse detection
      const now = Date.now();
      db.refreshTokens = db.refreshTokens.filter((t) => new Date(t.expiresAt).getTime() > now);
      db.refreshTokens.push({ tokenHash, userId, familyId, expiresAt: expiresAt.toISOString(), revokedAt: null });
      persist();
    },
    async findRefreshToken(tokenHash) {
      return db.refreshTokens.find((t) => t.tokenHash === tokenHash) || null;
    },
    async revokeRefreshToken(tokenHash) {
      const rec = db.refreshTokens.find((t) => t.tokenHash === tokenHash);
      if (rec) {
        rec.revokedAt = new Date().toISOString();
        persist();
      }
    },
    async revokeRefreshFamily(familyId) {
      const now = new Date().toISOString();
      let changed = false;
      for (const rec of db.refreshTokens) {
        if (rec.familyId === familyId && !rec.revokedAt) {
          rec.revokedAt = now;
          changed = true;
        }
      }
      if (changed) persist();
    },
    async revokeAllUserRefreshTokens(userId) {
      const now = new Date().toISOString();
      let changed = false;
      for (const rec of db.refreshTokens) {
        if (rec.userId === userId && !rec.revokedAt) {
          rec.revokedAt = now;
          changed = true;
        }
      }
      if (changed) persist();
    },
    async isWorkspaceMember(userId) {
      return db.workspace.members.some((m) => m.userId === userId);
    },
    async getWorkspaceMembers() {
      return db.workspace.members
        .map((m) => {
          const user = db.users.find((u) => u.id === m.userId);
          if (!user) return null;
          return { ...user, userId: m.userId, role: user.role, joinedAt: m.joinedAt };
        })
        .filter(Boolean);
    },
    async addWorkspaceMember(userId) {
      const user = db.users.find((u) => u.id === userId);
      if (!user) return null;
      if (!db.workspace.members.some((m) => m.userId === userId)) {
        if (user.role !== 'owner') user.role = 'viewer';
        db.workspace.members.push({ userId: user.id, role: user.role, joinedAt: new Date().toISOString() });
        persist();
      }
      return user;
    },
    async updateMemberRole(userId, newRole) {
      const member = db.workspace.members.find((m) => m.userId === userId);
      const user = db.users.find((u) => u.id === userId);
      if (!member || !user) return null;
      member.role = newRole;
      user.role = newRole;
      persist();
      return user;
    },
    async removeMemberAndRotateInvite(userId) {
      const idx = db.workspace.members.findIndex((m) => m.userId === userId);
      const user = db.users.find((u) => u.id === userId);
      if (idx === -1 || !user) return null;
      db.workspace.members.splice(idx, 1);
      user.role = 'viewer';
      user.tokenVersion = (user.tokenVersion || 0) + 1;
      const now = new Date().toISOString();
      for (const rec of db.refreshTokens) {
        if (rec.userId === userId && !rec.revokedAt) rec.revokedAt = now;
      }
      db.workspace.inviteCode = generateInviteCode();
      persist();
      return { user, inviteCode: db.workspace.inviteCode };
    },
    async listFiles() {
      return db.files;
    },
    async getFileById(fileId) {
      return db.files.find((f) => f.id === fileId) || null;
    },
    async createFileOrFolder(item, initialSnapshot = null) {
      db.files.push(item);
      if (initialSnapshot) {
        if (!db.versions[item.id]) db.versions[item.id] = [];
        db.versions[item.id].push(initialSnapshot);
      }
      persist();
      return item;
    },
    async renameItem(id, newName, newPath, language) {
      const item = db.files.find((f) => f.id === id);
      if (!item) return null;
      const oldPath = item.path;
      item.name = newName;
      item.path = newPath;
      item.updatedAt = new Date().toISOString();
      if (item.type === 'folder') {
        const oldPrefix = `${oldPath}/`;
        for (const child of db.files) {
          if (child.path.startsWith(oldPrefix)) {
            child.path = `${newPath}/${child.path.slice(oldPrefix.length)}`;
          }
        }
      } else if (language) {
        item.language = language;
      }
      persist();
      return { item, files: db.files };
    },
    async updateFileContentSilent(fileId, content) {
      const file = db.files.find((f) => f.id === fileId && f.type !== 'folder');
      if (!file) return null;
      file.content = content;
      file.updatedAt = new Date().toISOString();
      schedulePersist(500);
      return file;
    },
    async updateFileAndSnapshot(fileId, { content, language, authorName, commitMessage }) {
      const file = db.files.find((f) => f.id === fileId && f.type !== 'folder');
      if (!file) return null;
      file.content = content;
      if (language) file.language = language;
      file.updatedAt = new Date().toISOString();
      if (!db.versions[fileId]) db.versions[fileId] = [];
      const list = db.versions[fileId];
      const lastVer = list.length > 0 ? list[list.length - 1].versionNumber : 0;
      const snapshot = {
        id: `v_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        versionNumber: lastVer + 1,
        timestamp: new Date().toISOString(),
        authorName,
        commitMessage: commitMessage || `Updated version ${lastVer + 1}`,
        content
      };
      list.push(snapshot);
      if (list.length > MAX_VERSIONS_PER_FILE) list.splice(0, list.length - MAX_VERSIONS_PER_FILE);
      persist();
      return { file, snapshot };
    },
    async deleteItemCascade(id) {
      const target = db.files.find((f) => f.id === id);
      if (!target) return null;
      const deletedIds = [id];
      if (target.type === 'folder') {
        const prefix = `${target.path}/`;
        for (const item of db.files) {
          if (item.path.startsWith(prefix)) deletedIds.push(item.id);
        }
      }
      const deletedSet = new Set(deletedIds);
      db.files = db.files.filter((f) => !deletedSet.has(f.id));
      for (const delId of deletedIds) {
        delete db.versions[delId];
        delete db.comments[delId];
      }
      persist();
      return { target, deletedIds, files: db.files };
    },
    async listVersions(fileId) {
      return db.versions[fileId] || [];
    },
    async restoreVersion(fileId, versionId, authorName) {
      const list = db.versions[fileId] || [];
      const snapshot = list.find((s) => s.id === versionId);
      const file = db.files.find((f) => f.id === fileId && f.type !== 'folder');
      if (!snapshot || !file) return null;
      if (file.content !== snapshot.content) {
        const lastVer = list.length > 0 ? list[list.length - 1].versionNumber : 0;
        list.push({
          id: `v_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          versionNumber: lastVer + 1,
          timestamp: new Date().toISOString(),
          authorName,
          commitMessage: `Backup before restoring to v${snapshot.versionNumber}`,
          content: file.content
        });
        if (list.length > MAX_VERSIONS_PER_FILE) list.splice(0, list.length - MAX_VERSIONS_PER_FILE);
      }
      file.content = snapshot.content;
      file.updatedAt = new Date().toISOString();
      persist();
      return { file, snapshot, versions: list };
    },
    async listChat(limit = 200) {
      return db.chat.slice(-limit);
    },
    async addChatMessage(msg) {
      db.chat.push(msg);
      if (db.chat.length > 500) db.chat.splice(0, db.chat.length - 500);
      persist();
      return msg;
    },
    async listComments(fileId) {
      return db.comments[fileId] || [];
    },
    async addComment(fileId, comment) {
      if (!db.comments[fileId]) db.comments[fileId] = [];
      db.comments[fileId].push(comment);
      persist();
      return comment;
    },
    async updateComment(fileId, commentId, updates) {
      const list = db.comments[fileId] || [];
      const c = list.find((item) => item.id === commentId);
      if (!c) return null;
      if (updates.text !== undefined) c.text = updates.text;
      if (updates.resolved !== undefined) c.resolved = updates.resolved;
      persist();
      return c;
    },
    async findComment(fileId, commentId) {
      return (db.comments[fileId] || []).find((c) => c.id === commentId) || null;
    },
    async deleteComment(fileId, commentId) {
      const list = db.comments[fileId] || [];
      const idx = list.findIndex((c) => c.id === commentId);
      if (idx === -1) return false;
      list.splice(idx, 1);
      persist();
      return true;
    },
    async listActivity(limit = 100) {
      return db.activity.slice(0, limit);
    },
    async addActivity(entry, { immediate = true } = {}) {
      db.activity.unshift(entry);
      if (db.activity.length > MAX_ACTIVITY_ENTRIES) db.activity.length = MAX_ACTIVITY_ENTRIES;
      if (immediate) persist();
      else schedulePersist();
      return entry;
    },
    async prune() {
      const now = Date.now();
      const before = db.refreshTokens.length;
      db.refreshTokens = db.refreshTokens.filter((t) => new Date(t.expiresAt).getTime() > now);
      if (db.refreshTokens.length !== before) persist();
      return { refreshTokensRemoved: before - db.refreshTokens.length };
    }
  };
}

function createPostgresStore(connectionString) {
  const pool = new Pool({
    connectionString,
    max: Number(process.env.PG_POOL_MAX) || 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000
  });

  const workspaceId = DEFAULT_WORKSPACE_ID;

  return {
    backend: 'postgres',
    async init() {
      await pool.query(SCHEMA_SQL);
      const existing = await pool.query('SELECT id FROM workspaces WHERE id = $1', [workspaceId]);
      if (existing.rowCount === 0) {
        const seed = createDefaultDb();
        await pool.query(
          'INSERT INTO workspaces (id, name, description, invite_code, created_at) VALUES ($1, $2, $3, $4, $5)',
          [workspaceId, seed.workspace.name, seed.workspace.description, seed.workspace.inviteCode, seed.workspace.createdAt]
        );
        const f = seed.files[0];
        await pool.query(
          `INSERT INTO files (id, workspace_id, name, path, type, parent_id, language, content, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING`,
          [f.id, workspaceId, f.name, f.path, f.type, f.parentId, f.language, f.content, f.updatedAt]
        );
        const v = seed.versions.f_readme[0];
        await pool.query(
          `INSERT INTO file_versions (id, workspace_id, file_id, version_number, timestamp, author_name, commit_message, content)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
          [v.id, workspaceId, f.id, v.versionNumber, v.timestamp, v.authorName, v.commitMessage, v.content]
        );
        const act = seed.activity[0];
        await pool.query(
          `INSERT INTO activity_logs (id, workspace_id, timestamp, user_id, user_name, user_role, action, details)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
          [act.id, workspaceId, act.timestamp, act.userId, act.userName, act.userRole, act.action, act.details]
        );
      }
      logger.info({ workspaceId }, 'PostgreSQL store initialized');
    },
    async close() {
      await pool.end();
    },
    async status() {
      try {
        await pool.query('SELECT 1');
        return { ok: true, backend: 'postgres' };
      } catch (err) {
        logger.error({ err }, 'PostgreSQL readiness check failed');
        return { ok: false, backend: 'postgres', error: err.message };
      }
    },
    getWorkspaceId() {
      return workspaceId;
    },
    async getWorkspace() {
      const wsRes = await pool.query('SELECT * FROM workspaces WHERE id = $1', [workspaceId]);
      const ws = wsRes.rows[0];
      if (!ws) return null;
      return {
        id: ws.id,
        name: ws.name,
        description: ws.description,
        inviteCode: ws.invite_code,
        createdAt: ws.created_at instanceof Date ? ws.created_at.toISOString() : ws.created_at
      };
    },
    async rotateInviteCode() {
      const next = generateInviteCode();
      await pool.query('UPDATE workspaces SET invite_code = $1 WHERE id = $2', [next, workspaceId]);
      return next;
    },
    async getUserCount() {
      const res = await pool.query('SELECT COUNT(*)::int AS cnt FROM users');
      return res.rows[0].cnt;
    },
    async findUserById(userId) {
      const res = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
      return mapUserRow(res.rows[0]);
    },
    async findUserByEmail(email) {
      const res = await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email]);
      return mapUserRow(res.rows[0]);
    },
    async createUser(user, { joinWorkspace, inviteProvided = false }) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        let effectiveRole = user.role;
        let effectiveJoin = joinWorkspace;

        try {
          await client.query(
            `INSERT INTO users (id, name, email, role, auth_provider, avatar_color, initials, password_hash, token_version)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [user.id, user.name, user.email, effectiveRole, user.authProvider || 'local', user.avatarColor, user.initials, user.passwordHash, user.tokenVersion || 0]
          );
        } catch (insertErr) {
          if (insertErr.code === '23505' && insertErr.constraint === 'idx_users_single_owner') {
            // Concurrent first-user signup lost the race; demote to least-privilege viewer
            await client.query('ROLLBACK');
            await client.query('BEGIN');
            effectiveRole = 'viewer';
            effectiveJoin = Boolean(inviteProvided);
            await client.query(
              `INSERT INTO users (id, name, email, role, auth_provider, avatar_color, initials, password_hash, token_version)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
              [user.id, user.name, user.email, effectiveRole, user.authProvider || 'local', user.avatarColor, user.initials, user.passwordHash, user.tokenVersion || 0]
            );
          } else {
            throw insertErr;
          }
        }

        if (effectiveJoin) {
          await client.query(
            'INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)',
            [workspaceId, user.id, effectiveRole]
          );
        }
        await client.query('COMMIT');
        user.role = effectiveRole;
        return { user, joinedWorkspace: effectiveJoin };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async bumpTokenVersion(userId) {
      const res = await pool.query(
        'UPDATE users SET token_version = token_version + 1 WHERE id = $1 RETURNING token_version',
        [userId]
      );
      return res.rows[0]?.token_version ?? null;
    },
    async saveRefreshToken({ tokenHash, userId, familyId, expiresAt }) {
      await pool.query(
        'INSERT INTO refresh_tokens (token_hash, user_id, family_id, expires_at) VALUES ($1, $2, $3, $4)',
        [tokenHash, userId, familyId, expiresAt.toISOString()]
      );
    },
    async findRefreshToken(tokenHash) {
      const res = await pool.query('SELECT * FROM refresh_tokens WHERE token_hash = $1', [tokenHash]);
      const r = res.rows[0];
      if (!r) return null;
      return {
        tokenHash: r.token_hash,
        userId: r.user_id,
        familyId: r.family_id,
        expiresAt: r.expires_at instanceof Date ? r.expires_at.toISOString() : r.expires_at,
        revokedAt: r.revoked_at ? (r.revoked_at instanceof Date ? r.revoked_at.toISOString() : r.revoked_at) : null
      };
    },
    async revokeRefreshToken(tokenHash) {
      await pool.query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL', [tokenHash]);
    },
    async revokeRefreshFamily(familyId) {
      await pool.query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE family_id = $1 AND revoked_at IS NULL', [familyId]);
    },
    async revokeAllUserRefreshTokens(userId) {
      await pool.query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
    },
    async isWorkspaceMember(userId) {
      const res = await pool.query(
        'SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
        [workspaceId, userId]
      );
      return res.rowCount > 0;
    },
    async getWorkspaceMembers() {
      const res = await pool.query(
        `SELECT u.*, wm.joined_at
         FROM workspace_members wm
         JOIN users u ON u.id = wm.user_id
         WHERE wm.workspace_id = $1
         ORDER BY wm.joined_at ASC`,
        [workspaceId]
      );
      return res.rows.map((r) => ({
        ...mapUserRow(r),
        userId: r.id,
        joinedAt: r.joined_at instanceof Date ? r.joined_at.toISOString() : r.joined_at
      }));
    },
    async addWorkspaceMember(userId) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const userRes = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
        const user = mapUserRow(userRes.rows[0]);
        if (!user) {
          await client.query('ROLLBACK');
          return null;
        }
        const exists = await client.query(
          'SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
          [workspaceId, userId]
        );
        if (exists.rowCount === 0) {
          if (user.role !== 'owner') {
            user.role = 'viewer';
            await client.query('UPDATE users SET role = $1 WHERE id = $2', ['viewer', userId]);
          }
          await client.query(
            'INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)',
            [workspaceId, userId, user.role]
          );
        }
        await client.query('COMMIT');
        return user;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async updateMemberRole(userId, newRole) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const mRes = await client.query(
          'UPDATE workspace_members SET role = $1 WHERE workspace_id = $2 AND user_id = $3 RETURNING user_id',
          [newRole, workspaceId, userId]
        );
        if (mRes.rowCount === 0) {
          await client.query('ROLLBACK');
          return null;
        }
        const uRes = await client.query('UPDATE users SET role = $1 WHERE id = $2 RETURNING *', [newRole, userId]);
        await client.query('COMMIT');
        return mapUserRow(uRes.rows[0]);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async removeMemberAndRotateInvite(userId) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const del = await client.query(
          'DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
          [workspaceId, userId]
        );
        if (del.rowCount === 0) {
          await client.query('ROLLBACK');
          return null;
        }
        const uRes = await client.query(
          "UPDATE users SET role = 'viewer', token_version = token_version + 1 WHERE id = $1 RETURNING *",
          [userId]
        );
        await client.query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
        const nextInvite = generateInviteCode();
        await client.query('UPDATE workspaces SET invite_code = $1 WHERE id = $2', [nextInvite, workspaceId]);
        await client.query('COMMIT');
        return { user: mapUserRow(uRes.rows[0]), inviteCode: nextInvite };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async listFiles() {
      const res = await pool.query('SELECT * FROM files WHERE workspace_id = $1 ORDER BY path ASC', [workspaceId]);
      return res.rows.map(mapFileRow);
    },
    async getFileById(fileId) {
      const res = await pool.query('SELECT * FROM files WHERE id = $1 AND workspace_id = $2', [fileId, workspaceId]);
      return mapFileRow(res.rows[0]);
    },
    async createFileOrFolder(item, initialSnapshot = null) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO files (id, workspace_id, name, path, type, parent_id, language, content, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [item.id, workspaceId, item.name, item.path, item.type, item.parentId || null, item.language || null, item.content ?? '', item.updatedAt]
        );
        if (initialSnapshot) {
          await client.query(
            `INSERT INTO file_versions (id, workspace_id, file_id, version_number, timestamp, author_name, commit_message, content)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [initialSnapshot.id, workspaceId, item.id, initialSnapshot.versionNumber, initialSnapshot.timestamp, initialSnapshot.authorName, initialSnapshot.commitMessage, initialSnapshot.content]
          );
        }
        await client.query('COMMIT');
        return item;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async renameItem(id, newName, newPath, language) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const origRes = await client.query('SELECT * FROM files WHERE id = $1 AND workspace_id = $2 FOR UPDATE', [id, workspaceId]);
        const orig = origRes.rows[0];
        if (!orig) {
          await client.query('ROLLBACK');
          return null;
        }
        const now = new Date().toISOString();
        const updRes = await client.query(
          'UPDATE files SET name = $1, path = $2, language = COALESCE($3, language), updated_at = $4 WHERE id = $5 AND workspace_id = $6 RETURNING *',
          [newName, newPath, orig.type === 'file' ? (language || null) : null, now, id, workspaceId]
        );
        if (orig.type === 'folder') {
          const oldPrefix = `${orig.path}/`;
          const children = await client.query(
            'SELECT id, path FROM files WHERE workspace_id = $1 AND LEFT(path, LENGTH($2)) = $2',
            [workspaceId, oldPrefix]
          );
          for (const child of children.rows) {
            const childNewPath = `${newPath}/${child.path.slice(oldPrefix.length)}`;
            await client.query('UPDATE files SET path = $1 WHERE id = $2', [childNewPath, child.id]);
          }
        }
        const allRes = await client.query('SELECT * FROM files WHERE workspace_id = $1 ORDER BY path ASC', [workspaceId]);
        await client.query('COMMIT');
        return { item: mapFileRow(updRes.rows[0]), files: allRes.rows.map(mapFileRow) };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async updateFileContentSilent(fileId, content) {
      const res = await pool.query(
        "UPDATE files SET content = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3 AND type = 'file' RETURNING *",
        [content, fileId, workspaceId]
      );
      return mapFileRow(res.rows[0]);
    },
    async updateFileAndSnapshot(fileId, { content, language, authorName, commitMessage }) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const fRes = await client.query(
          "UPDATE files SET content = $1, language = COALESCE($2, language), updated_at = NOW() WHERE id = $3 AND workspace_id = $4 AND type = 'file' RETURNING *",
          [content, language || null, fileId, workspaceId]
        );
        if (fRes.rowCount === 0) {
          await client.query('ROLLBACK');
          return null;
        }
        const maxRes = await client.query(
          'SELECT COALESCE(MAX(version_number), 0)::int AS max_ver FROM file_versions WHERE workspace_id = $1 AND file_id = $2',
          [workspaceId, fileId]
        );
        const nextVer = maxRes.rows[0].max_ver + 1;
        const snapshot = {
          id: `v_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          versionNumber: nextVer,
          timestamp: new Date().toISOString(),
          authorName,
          commitMessage: commitMessage || `Updated version ${nextVer}`,
          content
        };
        await client.query(
          `INSERT INTO file_versions (id, workspace_id, file_id, version_number, timestamp, author_name, commit_message, content)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [snapshot.id, workspaceId, fileId, snapshot.versionNumber, snapshot.timestamp, snapshot.authorName, snapshot.commitMessage, snapshot.content]
        );
        await client.query('COMMIT');
        return { file: mapFileRow(fRes.rows[0]), snapshot };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async deleteItemCascade(id) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tRes = await client.query('SELECT * FROM files WHERE id = $1 AND workspace_id = $2 FOR UPDATE', [id, workspaceId]);
        const target = mapFileRow(tRes.rows[0]);
        if (!target) {
          await client.query('ROLLBACK');
          return null;
        }
        const deletedIds = [id];
        if (target.type === 'folder') {
          const children = await client.query(
            'SELECT id FROM files WHERE workspace_id = $1 AND LEFT(path, LENGTH($2)) = $2',
            [workspaceId, `${target.path}/`]
          );
          for (const row of children.rows) deletedIds.push(row.id);
        }
        await client.query('DELETE FROM files WHERE workspace_id = $1 AND id = ANY($2::text[])', [workspaceId, deletedIds]);
        const allRes = await client.query('SELECT * FROM files WHERE workspace_id = $1 ORDER BY path ASC', [workspaceId]);
        await client.query('COMMIT');
        return { target, deletedIds, files: allRes.rows.map(mapFileRow) };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async listVersions(fileId) {
      const res = await pool.query(
        'SELECT * FROM file_versions WHERE workspace_id = $1 AND file_id = $2 ORDER BY version_number ASC',
        [workspaceId, fileId]
      );
      return res.rows.map(mapVersionRow);
    },
    async restoreVersion(fileId, versionId, authorName) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const fRes = await client.query(
          "SELECT * FROM files WHERE id = $1 AND workspace_id = $2 AND type = 'file' FOR UPDATE",
          [fileId, workspaceId]
        );
        const sRes = await client.query(
          'SELECT * FROM file_versions WHERE id = $1 AND workspace_id = $2 AND file_id = $3',
          [versionId, workspaceId, fileId]
        );
        if (fRes.rowCount === 0 || sRes.rowCount === 0) {
          await client.query('ROLLBACK');
          return null;
        }
        const currentFile = fRes.rows[0];
        const snapshot = mapVersionRow(sRes.rows[0]);
        if (currentFile.content !== snapshot.content) {
          const maxRes = await client.query(
            'SELECT COALESCE(MAX(version_number), 0)::int AS max_ver FROM file_versions WHERE workspace_id = $1 AND file_id = $2',
            [workspaceId, fileId]
          );
          const nextVer = maxRes.rows[0].max_ver + 1;
          await client.query(
            `INSERT INTO file_versions (id, workspace_id, file_id, version_number, timestamp, author_name, commit_message, content)
             VALUES ($1, $2, $3, $4, NOW(), $5, $6, $7)`,
            [`v_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`, workspaceId, fileId, nextVer, authorName, `Backup before restoring to v${snapshot.versionNumber}`, currentFile.content]
          );
        }
        const upd = await client.query(
          'UPDATE files SET content = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3 RETURNING *',
          [snapshot.content, fileId, workspaceId]
        );
        const vAll = await client.query(
          'SELECT * FROM file_versions WHERE workspace_id = $1 AND file_id = $2 ORDER BY version_number ASC',
          [workspaceId, fileId]
        );
        await client.query('COMMIT');
        return { file: mapFileRow(upd.rows[0]), snapshot, versions: vAll.rows.map(mapVersionRow) };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async listChat(limit = 200) {
      const res = await pool.query(
        'SELECT * FROM (SELECT * FROM chat_messages WHERE workspace_id = $1 ORDER BY timestamp DESC LIMIT $2) sub ORDER BY timestamp ASC',
        [workspaceId, limit]
      );
      return res.rows.map(mapChatRow);
    },
    async addChatMessage(msg) {
      await pool.query(
        `INSERT INTO chat_messages (id, workspace_id, timestamp, user_id, user_name, user_role, user_avatar_color, text, code_snippet)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [msg.id, workspaceId, msg.timestamp, msg.userId, msg.userName, msg.userRole, msg.userAvatarColor, msg.text, msg.codeSnippet]
      );
      return msg;
    },
    async listComments(fileId) {
      const res = await pool.query(
        'SELECT * FROM comments WHERE workspace_id = $1 AND file_id = $2 ORDER BY timestamp ASC',
        [workspaceId, fileId]
      );
      return res.rows.map(mapCommentRow);
    },
    async addComment(fileId, comment) {
      await pool.query(
        `INSERT INTO comments (id, workspace_id, file_id, line, author_id, author, author_role, text, resolved, timestamp)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [comment.id, workspaceId, fileId, comment.line, comment.authorId, comment.author, comment.authorRole, comment.text, comment.resolved, comment.timestamp]
      );
      return comment;
    },
    async findComment(fileId, commentId) {
      const res = await pool.query(
        'SELECT * FROM comments WHERE id = $1 AND workspace_id = $2 AND file_id = $3',
        [commentId, workspaceId, fileId]
      );
      return res.rows[0] ? mapCommentRow(res.rows[0]) : null;
    },
    async updateComment(fileId, commentId, updates) {
      const res = await pool.query(
        `UPDATE comments
         SET text = COALESCE($1, text), resolved = COALESCE($2, resolved)
         WHERE id = $3 AND workspace_id = $4 AND file_id = $5
         RETURNING *`,
        [updates.text ?? null, updates.resolved ?? null, commentId, workspaceId, fileId]
      );
      return res.rows[0] ? mapCommentRow(res.rows[0]) : null;
    },
    async deleteComment(fileId, commentId) {
      const res = await pool.query(
        'DELETE FROM comments WHERE id = $1 AND workspace_id = $2 AND file_id = $3',
        [commentId, workspaceId, fileId]
      );
      return res.rowCount > 0;
    },
    async listActivity(limit = 100) {
      const res = await pool.query(
        'SELECT * FROM activity_logs WHERE workspace_id = $1 ORDER BY timestamp DESC LIMIT $2',
        [workspaceId, limit]
      );
      return res.rows.map(mapActivityRow);
    },
    async addActivity(entry) {
      await pool.query(
        `INSERT INTO activity_logs (id, workspace_id, timestamp, user_id, user_name, user_role, action, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [entry.id, workspaceId, entry.timestamp, entry.userId, entry.userName, entry.userRole, entry.action, entry.details]
      );
      return entry;
    },
    async prune() {
      const rt = await pool.query('DELETE FROM refresh_tokens WHERE expires_at < NOW()');
      const act = await pool.query(
        `DELETE FROM activity_logs
         WHERE workspace_id = $1 AND id NOT IN (
           SELECT id FROM activity_logs WHERE workspace_id = $1 ORDER BY timestamp DESC LIMIT $2
         )`,
        [workspaceId, MAX_ACTIVITY_ENTRIES]
      );
      const chat = await pool.query(
        `DELETE FROM chat_messages
         WHERE workspace_id = $1 AND id NOT IN (
           SELECT id FROM chat_messages WHERE workspace_id = $1 ORDER BY timestamp DESC LIMIT 500
         )`,
        [workspaceId]
      );
      const vers = await pool.query(
        `DELETE FROM file_versions
         WHERE workspace_id = $1 AND id IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (PARTITION BY file_id ORDER BY version_number DESC) AS rn
             FROM file_versions WHERE workspace_id = $1
           ) ranked WHERE rn > $2
         )`,
        [workspaceId, MAX_VERSIONS_PER_FILE]
      );
      return {
        refreshTokensRemoved: rt.rowCount || 0,
        activityRemoved: act.rowCount || 0,
        chatRemoved: chat.rowCount || 0,
        versionsRemoved: vers.rowCount || 0
      };
    }
  };
}

export function createStore() {
  if (process.env.DATABASE_URL) {
    return createPostgresStore(process.env.DATABASE_URL);
  }
  return createJsonStore();
}
