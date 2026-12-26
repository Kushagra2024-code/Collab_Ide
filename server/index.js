import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import pinoHttp from 'pino-http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import logger from './logger.js';
import { loadDb, saveDb, generateInviteCode, getDbStatus } from './db.js';
import { runInSandbox, getSupportedLanguages, getActiveExecutions } from './sandbox.js';
import { generateCompletion, getAiProvider } from './ai.js';
import {
  PERMISSIONS,
  hasPermission,
  validate,
  loginSchema,
  registerSchema,
  joinWorkspaceSchema,
  changeRoleSchema,
  createItemSchema,
  renameItemSchema,
  updateFileSchema,
  restoreVersionSchema,
  executeSchema,
  chatSchema,
  commentSchema,
  updateCommentSchema,
  aiExplainSchema,
  aiGenerateSchema,
  aiRefactorSchema,
  aiChatSchema
} from './validation.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIST_DIR = path.resolve(__dirname, '..', 'dist');

// Fail fast if JWT_SECRET is missing or weak
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || Buffer.byteLength(JWT_SECRET, 'utf8') < 32) {
  logger.fatal('JWT_SECRET environment variable must be set and at least 32 bytes long.');
  process.exit(1);
}

const IS_PROD = process.env.NODE_ENV === 'production';
const MAX_ACTIVITY_ENTRIES = 500;
const MAX_VERSIONS_PER_FILE = 100;
let isShuttingDown = false;

// Strict CORS allowlist
const rawOrigins = process.env.ALLOWED_ORIGINS || process.env.CORS_ORIGINS || '';
const ALLOWED_ORIGINS = rawOrigins
  ? rawOrigins.split(',').map((o) => o.trim()).filter(Boolean)
  : (IS_PROD ? [] : ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:5000', 'http://127.0.0.1:5173', 'http://127.0.0.1:3000']);

function corsOriginCheck(origin, callback) {
  // Allow same-origin / non-browser requests with no Origin header
  if (!origin) return callback(null, true);
  if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
  return callback(new Error('Origin not allowed by CORS policy'));
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(pinoHttp({
  logger,
  autoLogging: {
    ignore: (req) => req.url === '/api/health' || req.url === '/api/ready'
  },
  customLogLevel: (req, res, err) => {
    if (res.statusCode >= 500 || err) return 'error';
    if (res.statusCode >= 400) return 'warn';
    return 'info';
  }
}));
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://cdn.jsdelivr.net'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://cdn.jsdelivr.net', 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'blob:'],
      workerSrc: ["'self'", 'blob:'],
      connectSrc: ["'self'", 'ws:', 'wss:', ...ALLOWED_ORIGINS, 'https://cdn.jsdelivr.net']
    }
  },
  crossOriginEmbedderPolicy: false
}));
app.use(cors({
  origin: corsOriginCheck,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true
}));
app.use(express.json({ limit: '1mb' }));

// Rate limiters
const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please slow down.' }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please try again later.' }
});

const userOrIpKey = (req) => (req.authUser?.id ? `user:${req.authUser.id}` : ipKeyGenerator(req.ip));

const executeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  keyGenerator: userOrIpKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Execution rate limit exceeded. Please wait before running again.' }
});

const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  keyGenerator: userOrIpKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'AI request rate limit exceeded. Please wait a moment.' }
});

app.use('/api', generalLimiter);

// Password hashing & timing-safe verification
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(32).toString('hex'));

function verifyPassword(pw, stored) {
  if (!pw || !stored || !stored.includes(':')) return false;
  const [salt, key] = stored.split(':');
  if (!salt || !key) return false;
  try {
    const derived = crypto.scryptSync(pw, salt, 64);
    const keyBuf = Buffer.from(key, 'hex');
    if (keyBuf.length !== derived.length) return false;
    return crypto.timingSafeEqual(keyBuf, derived);
  } catch {
    return false;
  }
}

function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sanitizeUser(user) {
  if (!user) return null;
  const { passwordHash, tokenVersion, ...safeUser } = user;
  return safeUser;
}

function getWorkspaceMembersWithDetails() {
  return db.workspace.members
    .map((m) => {
      const user = db.users.find((u) => u.id === m.userId);
      if (!user) return null;
      return { ...sanitizeUser(user), userId: m.userId, role: user.role, joinedAt: m.joinedAt };
    })
    .filter(Boolean);
}

function serializeWorkspace({ includeInviteCode = false } = {}) {
  const base = {
    id: db.workspace.id,
    name: db.workspace.name,
    description: db.workspace.description,
    createdAt: db.workspace.createdAt,
    members: getWorkspaceMembersWithDetails()
  };
  if (includeInviteCode) {
    base.inviteCode = db.workspace.inviteCode;
  }
  return base;
}

function detectLanguage(filename) {
  if (!filename) return 'javascript';
  const ext = filename.split('.').pop().toLowerCase();
  switch (ext) {
    case 'py': return 'python';
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs': return 'javascript';
    case 'ts':
    case 'tsx': return 'typescript';
    case 'html':
    case 'htm': return 'html';
    case 'css': return 'css';
    case 'json': return 'json';
    case 'md': return 'markdown';
    case 'go': return 'go';
    case 'cpp':
    case 'cc':
    case 'c':
    case 'h': return 'cpp';
    case 'sh':
    case 'bash': return 'bash';
    default: return 'plaintext';
  }
}

function signAccessToken(user) {
  return jwt.sign(
    {
      userId: user.id,
      role: user.role,
      tv: user.tokenVersion || 0
    },
    JWT_SECRET,
    { expiresIn: '24h' }
  );
}

const server = createServer(app);
const io = new Server(server, {
  cors: {
    origin: corsOriginCheck,
    methods: ['GET', 'POST'],
    credentials: true
  },
  maxHttpBufferSize: 1e6
});

// Load DB from persistent storage
let db = loadDb();

let persistTimer = null;
function persist() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  saveDb(db);
}

function schedulePersist(delayMs = 500) {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    saveDb(db);
  }, delayMs);
}

// Active Socket presence map
const activeSockets = new Map();

function broadcastPresence(roomId = db.workspace.id) {
  io.to(roomId).emit('presence_update', Array.from(activeSockets.values()));
}

function broadcastWorkspaceUpdate() {
  io.to(db.workspace.id).emit('workspace_updated', serializeWorkspace({ includeInviteCode: false }));
}

function logActivity(userId, userName, userRole, action, details, { immediate = true } = {}) {
  const newLog = {
    id: `act_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    userId,
    userName,
    userRole,
    action,
    details
  };
  db.activity.unshift(newLog);
  if (db.activity.length > MAX_ACTIVITY_ENTRIES) {
    db.activity.length = MAX_ACTIVITY_ENTRIES;
  }
  if (immediate) {
    persist();
  } else {
    schedulePersist();
  }
  io.to(db.workspace.id).emit('activity_logged', newLog);
  return newLog;
}

function resolveAuthenticatedUser(token) {
  if (!token || typeof token !== 'string') return null;
  const decoded = jwt.verify(token, JWT_SECRET);
  const user = db.users.find((u) => u.id === decoded.userId);
  if (!user) return null;
  if ((decoded.tv || 0) !== (user.tokenVersion || 0)) return null;
  return user;
}

function isWorkspaceMember(userId) {
  return db.workspace.members.some((m) => m.userId === userId);
}

// Auth Verification Middleware (always verifies live user in DB)
function verifyJwt(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing or invalid JWT token' });
  }

  const token = authHeader.slice(7).trim();
  try {
    const user = resolveAuthenticatedUser(token);
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized: Session expired or account no longer exists' });
    }
    req.authUser = user;
    req.user = { userId: user.id, role: user.role, email: user.email };
    next();
  } catch {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired JWT token' });
  }
}

function requireWorkspaceMember(req, res, next) {
  if (!req.authUser) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!isWorkspaceMember(req.authUser.id)) {
    return res.status(403).json({ error: 'Forbidden: Not a member of this workspace' });
  }
  next();
}

function requirePermission(permission, errorMessage) {
  return (req, res, next) => {
    if (!req.authUser) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (!hasPermission(req.authUser.role, permission)) {
      return res.status(403).json({ error: errorMessage || 'Permission denied for your role.' });
    }
    next();
  };
}

function disconnectUserSockets(userId, reason = 'removed') {
  for (const [socketId, socket] of io.sockets.sockets.entries()) {
    if (socket.data?.userId === userId) {
      socket.emit('member_removed', { userId, reason });
      socket.disconnect(true);
      activeSockets.delete(socketId);
    }
  }
}

function addVersionSnapshot(fileId, authorName, commitMessage, content) {
  if (!db.versions[fileId]) db.versions[fileId] = [];
  const list = db.versions[fileId];
  const lastVersion = list.length > 0 ? list[list.length - 1].versionNumber : 0;
  const snapshot = {
    id: `v_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
    versionNumber: lastVersion + 1,
    timestamp: new Date().toISOString(),
    authorName,
    commitMessage,
    content
  };
  list.push(snapshot);
  if (list.length > MAX_VERSIONS_PER_FILE) {
    list.splice(0, list.length - MAX_VERSIONS_PER_FILE);
  }
  return snapshot;
}

// ---------------- HEALTH & CAPABILITIES ---------------- //

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    sandboxLanguages: getSupportedLanguages(),
    aiConfigured: Boolean(getAiProvider())
  });
});

app.get('/api/ready', (req, res) => {
  if (isShuttingDown) {
    return res.status(503).json({
      status: 'shutting_down',
      timestamp: new Date().toISOString()
    });
  }

  const dbStatus = getDbStatus();
  const ready = dbStatus.ok;
  return res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    uptimeSec: Math.floor(process.uptime()),
    db: dbStatus,
    activeExecutions: getActiveExecutions(),
    sandboxLanguages: getSupportedLanguages(),
    aiConfigured: Boolean(getAiProvider()),
    timestamp: new Date().toISOString()
  });
});

// ---------------- AUTHENTICATION ENDPOINTS ---------------- //

app.post('/api/auth/login', authLimiter, validate(loginSchema), (req, res) => {
  const { email, password } = req.validatedBody;
  const user = db.users.find((u) => u.email.toLowerCase() === email.toLowerCase());

  if (!user) {
    verifyPassword(password, DUMMY_PASSWORD_HASH);
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  // Explicitly block OAuth-only or passwordless accounts from password login
  if ((user.authProvider && user.authProvider !== 'local') || !user.passwordHash) {
    verifyPassword(password, DUMMY_PASSWORD_HASH);
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  if (!verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  const token = signAccessToken(user);
  const member = isWorkspaceMember(user.id);
  if (member) {
    logActivity(user.id, user.name, user.role, 'USER_LOGIN', `${user.name} logged in`);
  }

  res.json({ token, user: { ...sanitizeUser(user), isMember: member } });
});

app.post('/api/auth/register', authLimiter, validate(registerSchema), (req, res) => {
  const { name, email, password, inviteCode } = req.validatedBody;

  if (db.users.some((u) => u.email.toLowerCase() === email.toLowerCase())) {
    return res.status(409).json({ error: 'An account with this email already exists' });
  }

  // Never trust client-supplied roles. First user becomes owner; all subsequent users start as least-privilege viewer.
  const isFirstUser = db.users.length === 0;
  const assignedRole = isFirstUser ? 'owner' : 'viewer';

  let shouldJoinWorkspace = isFirstUser;
  if (!isFirstUser && inviteCode) {
    const validInvite = timingSafeStringEqual(
      inviteCode.toUpperCase(),
      String(db.workspace.inviteCode || '').toUpperCase()
    );
    if (!validInvite) {
      return res.status(400).json({ error: 'Invalid workspace invite code' });
    }
    shouldJoinWorkspace = true;
  }

  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .map((n) => n[0])
    .join('')
    .toUpperCase()
    .slice(0, 2) || 'US';
  const colors = ['#EC4899', '#8B5CF6', '#10B981', '#3B82F6', '#F59E0B', '#06B6D4'];
  const avatarColor = colors[crypto.randomInt(0, colors.length)];

  const newUser = {
    id: `usr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    name,
    email: email.toLowerCase(),
    role: assignedRole,
    authProvider: 'local',
    avatarColor,
    initials,
    tokenVersion: 0,
    passwordHash: hashPassword(password)
  };

  db.users.push(newUser);
  if (shouldJoinWorkspace) {
    db.workspace.members.push({ userId: newUser.id, role: newUser.role, joinedAt: new Date().toISOString() });
  }
  persist();

  const token = signAccessToken(newUser);
  if (shouldJoinWorkspace) {
    logActivity(newUser.id, newUser.name, newUser.role, 'USER_REGISTERED', `Created account "${newUser.name}" (${assignedRole.toUpperCase()})`);
    broadcastWorkspaceUpdate();
  }

  res.status(201).json({ token, user: { ...sanitizeUser(newUser), isMember: shouldJoinWorkspace } });
});

app.post('/api/auth/logout', verifyJwt, (req, res) => {
  const user = req.authUser;
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  persist();
  disconnectUserSockets(user.id, 'logout');
  res.json({ success: true });
});

// Fake OAuth endpoint removed — return 501 until real OAuth 2.0/OIDC provider credentials are configured
app.post('/api/auth/oauth', authLimiter, (req, res) => {
  res.status(501).json({
    error: 'OAuth authentication is not configured on this server. Please sign in with email and password.'
  });
});

app.get('/api/auth/me', verifyJwt, (req, res) => {
  res.json({ user: { ...sanitizeUser(req.authUser), isMember: isWorkspaceMember(req.authUser.id) } });
});

// ---------------- WORKSPACE & MEMBER MANAGEMENT ENDPOINTS ---------------- //

app.get('/api/users', verifyJwt, requireWorkspaceMember, (req, res) => {
  res.json(getWorkspaceMembersWithDetails());
});

app.get('/api/workspace', verifyJwt, requireWorkspaceMember, (req, res) => {
  const canSeeInvite = hasPermission(req.authUser.role, PERMISSIONS.MANAGE_MEMBERS);
  res.json(serializeWorkspace({ includeInviteCode: canSeeInvite }));
});

app.post('/api/workspace/join', verifyJwt, validate(joinWorkspaceSchema), (req, res) => {
  const { inviteCode } = req.validatedBody;
  const user = req.authUser;

  if (!timingSafeStringEqual(inviteCode.toUpperCase(), String(db.workspace.inviteCode || '').toUpperCase())) {
    return res.status(400).json({ error: 'Invalid workspace invite code' });
  }

  if (!isWorkspaceMember(user.id)) {
    if (user.role !== 'owner') {
      user.role = 'viewer';
    }
    db.workspace.members.push({ userId: user.id, role: user.role, joinedAt: new Date().toISOString() });
    persist();
    logActivity(user.id, user.name, user.role, 'INVITE_JOIN', `${user.name} joined workspace via invite code`);
    broadcastWorkspaceUpdate();
  }

  const canSeeInvite = hasPermission(user.role, PERMISSIONS.MANAGE_MEMBERS);
  return res.json({
    success: true,
    isMember: true,
    user: { ...sanitizeUser(user), isMember: true },
    workspace: serializeWorkspace({ includeInviteCode: canSeeInvite })
  });
});

app.post(
  '/api/workspace/invite/rotate',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.MANAGE_MEMBERS, 'Only Owners and Admins can rotate invite codes.'),
  (req, res) => {
    db.workspace.inviteCode = generateInviteCode();
    persist();
    logActivity(req.authUser.id, req.authUser.name, req.authUser.role, 'INVITE_ROTATED', `${req.authUser.name} rotated the workspace invite code`);
    res.json({ success: true, inviteCode: db.workspace.inviteCode });
  }
);

app.put(
  '/api/workspace/members/:userId/role',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.CHANGE_ROLES, 'Permission denied: Only Owners and Admins can update roles.'),
  validate(changeRoleSchema),
  (req, res) => {
    const { userId } = req.params;
    const { newRole } = req.validatedBody;
    const requester = req.authUser;

    const member = db.workspace.members.find((m) => m.userId === userId);
    const targetUser = db.users.find((u) => u.id === userId);
    if (!member || !targetUser) {
      return res.status(404).json({ error: 'Member not found' });
    }

    if (requester.id === targetUser.id) {
      return res.status(400).json({ error: 'You cannot change your own role.' });
    }

    if (targetUser.role === 'owner') {
      return res.status(403).json({ error: 'The workspace owner role cannot be modified.' });
    }

    // Only Owner can assign or modify Admin roles
    if (requester.role === 'admin' && (targetUser.role === 'admin' || newRole === 'admin')) {
      return res.status(403).json({ error: 'Only the workspace owner can assign or modify Admin roles.' });
    }

    member.role = newRole;
    targetUser.role = newRole;
    persist();

    // Update presence cache for active sockets of this user
    for (const active of activeSockets.values()) {
      if (active.userId === targetUser.id) {
        active.userRole = newRole;
      }
    }

    logActivity(requester.id, requester.name, requester.role, 'ROLE_UPDATED', `Updated ${targetUser.name}'s role to ${newRole.toUpperCase()}`);
    broadcastPresence();
    broadcastWorkspaceUpdate();
    io.to(db.workspace.id).emit('role_updated', { userId: targetUser.id, newRole });
    return res.json({ success: true, member: { ...sanitizeUser(targetUser), userId: targetUser.id, role: newRole } });
  }
);

app.delete(
  '/api/workspace/members/:userId',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.MANAGE_MEMBERS, 'Permission denied: Only Owners and Admins can remove members.'),
  (req, res) => {
    const { userId } = req.params;
    const requester = req.authUser;

    const memberIndex = db.workspace.members.findIndex((m) => m.userId === userId);
    const targetUser = db.users.find((u) => u.id === userId);
    if (memberIndex === -1 || !targetUser) {
      return res.status(404).json({ error: 'Member not found' });
    }

    if (requester.id === targetUser.id) {
      return res.status(400).json({ error: 'You cannot remove yourself from the workspace.' });
    }

    if (targetUser.role === 'owner') {
      return res.status(403).json({ error: 'The workspace owner cannot be removed.' });
    }

    if (requester.role === 'admin' && targetUser.role === 'admin') {
      return res.status(403).json({ error: 'Only the workspace owner can remove an Admin.' });
    }

    db.workspace.members.splice(memberIndex, 1);
    targetUser.role = 'viewer';
    targetUser.tokenVersion = (targetUser.tokenVersion || 0) + 1;
    // Rotate invite code on removal so the removed user cannot immediately re-join with a cached link
    db.workspace.inviteCode = generateInviteCode();
    persist();

    disconnectUserSockets(targetUser.id, 'removed');
    logActivity(requester.id, requester.name, requester.role, 'MEMBER_REMOVED', `Removed ${targetUser.name} from workspace and rotated invite code`);
    broadcastPresence();
    broadcastWorkspaceUpdate();
    return res.json({ success: true, removedUserId: targetUser.id, inviteCode: db.workspace.inviteCode });
  }
);

// ---------------- NESTED FILE & FOLDER ENDPOINTS ---------------- //

app.get('/api/files', verifyJwt, requireWorkspaceMember, (req, res) => {
  res.json(db.files);
});

app.post(
  '/api/files',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.CREATE_FILE, 'Permission denied: Viewers cannot create files or folders.'),
  validate(createItemSchema),
  (req, res) => {
    const { name, isFolder, parentId, language, content } = req.validatedBody;
    const creator = req.authUser;

    let parentItem = null;
    if (parentId) {
      parentItem = db.files.find((f) => f.id === parentId && f.type === 'folder');
      if (!parentItem) {
        return res.status(400).json({ error: 'Target parent folder does not exist.' });
      }
    }

    const normalizedParentId = parentItem ? parentItem.id : null;
    const duplicate = db.files.some(
      (f) => (f.parentId || null) === normalizedParentId && f.name.toLowerCase() === name.toLowerCase()
    );
    if (duplicate) {
      return res.status(409).json({ error: `An item named "${name}" already exists in this folder.` });
    }

    const parentPath = parentItem ? parentItem.path : '';
    const itemPath = `${parentPath}/${name}`;

    if (isFolder) {
      const newFolder = {
        id: `folder_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        name,
        path: itemPath,
        type: 'folder',
        parentId: normalizedParentId,
        updatedAt: new Date().toISOString()
      };

      db.files.push(newFolder);
      persist();
      logActivity(creator.id, creator.name, creator.role, 'FOLDER_CREATED', `Created folder ${name} in ${parentPath || 'root'}`);
      io.to(db.workspace.id).emit('file_created', newFolder);
      return res.status(201).json(newFolder);
    }

    const detectedLang = language || detectLanguage(name);

    let initialContent = content;
    if (initialContent === undefined) {
      if (detectedLang === 'python') {
        initialContent = `# ${name}\nprint("Hello from Python 3!")\n`;
      } else if (detectedLang === 'javascript') {
        initialContent = `// ${name}\nconsole.log("Hello from JavaScript!");\n`;
      } else if (detectedLang === 'html') {
        initialContent = `<!DOCTYPE html>\n<html>\n<body>\n  <h1>Collab IDE HTML Page</h1>\n</body>\n</html>\n`;
      } else if (detectedLang === 'json') {
        initialContent = `{\n  "name": ${JSON.stringify(name)},\n  "status": "active"\n}\n`;
      } else {
        initialContent = `// ${name}\n`;
      }
    }

    const newFile = {
      id: `f_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      name,
      path: itemPath,
      type: 'file',
      parentId: normalizedParentId,
      language: detectedLang,
      content: initialContent,
      updatedAt: new Date().toISOString()
    };

    db.files.push(newFile);
    addVersionSnapshot(newFile.id, creator.name, `Initial creation of ${name}`, newFile.content);
    persist();

    logActivity(creator.id, creator.name, creator.role, 'FILE_CREATED', `Created file ${name} in ${parentPath || 'root'}`);
    io.to(db.workspace.id).emit('file_created', newFile);
    res.status(201).json(newFile);
  }
);

app.put(
  '/api/files/:id/rename',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.CREATE_FILE, 'Permission denied: Viewers cannot rename items.'),
  validate(renameItemSchema),
  (req, res) => {
    const { id } = req.params;
    const { newName } = req.validatedBody;
    const user = req.authUser;

    const item = db.files.find((f) => f.id === id);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    const siblingConflict = db.files.some(
      (f) => f.id !== id && (f.parentId || null) === (item.parentId || null) && f.name.toLowerCase() === newName.toLowerCase()
    );
    if (siblingConflict) {
      return res.status(409).json({ error: `An item named "${newName}" already exists in this folder.` });
    }

    const oldPath = item.path;
    const lastSlash = oldPath.lastIndexOf('/');
    const parentPrefix = lastSlash >= 0 ? oldPath.slice(0, lastSlash) : '';
    const newPath = `${parentPrefix}/${newName}`;

    item.name = newName;
    item.path = newPath;
    item.updatedAt = new Date().toISOString();

    if (item.type === 'folder') {
      const oldPrefix = `${oldPath}/`;
      db.files.forEach((child) => {
        if (child.path.startsWith(oldPrefix)) {
          child.path = `${newPath}/${child.path.slice(oldPrefix.length)}`;
        }
      });
    } else {
      item.language = detectLanguage(newName);
    }

    persist();
    logActivity(user.id, user.name, user.role, 'ITEM_RENAMED', `Renamed to ${newName}`);
    io.to(db.workspace.id).emit('files_reordered', db.files);
    res.json({ success: true, item, files: db.files });
  }
);

app.put(
  '/api/files/:id',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.EDIT_CODE, 'Permission denied: Viewers are read-only.'),
  validate(updateFileSchema),
  (req, res) => {
    const { id } = req.params;
    const { content, language, commitMessage } = req.validatedBody;
    const user = req.authUser;

    const fileIndex = db.files.findIndex((f) => f.id === id && f.type !== 'folder');
    if (fileIndex === -1) {
      return res.status(404).json({ error: 'File not found' });
    }

    db.files[fileIndex].content = content;
    if (language) db.files[fileIndex].language = language;
    db.files[fileIndex].updatedAt = new Date().toISOString();

    const nextVersionNum = (db.versions[id]?.length > 0 ? db.versions[id][db.versions[id].length - 1].versionNumber : 0) + 1;
    const snapshot = addVersionSnapshot(
      id,
      user.name,
      commitMessage || `Updated version ${nextVersionNum}`,
      content
    );
    persist();

    logActivity(user.id, user.name, user.role, 'FILE_SAVED', `Saved ${db.files[fileIndex].name} (v${snapshot.versionNumber})`);
    io.to(db.workspace.id).emit('file_updated', db.files[fileIndex]);
    return res.json({ file: db.files[fileIndex], snapshot });
  }
);

app.delete(
  '/api/files/:id',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.DELETE_FILE, 'Permission denied: Only Owners and Admins can delete items.'),
  (req, res) => {
    const { id } = req.params;
    const user = req.authUser;

    const targetItem = db.files.find((f) => f.id === id);
    if (!targetItem) return res.status(404).json({ error: 'Item not found' });

    const deletedIds = [id];
    if (targetItem.type === 'folder') {
      const folderPrefix = `${targetItem.path}/`;
      db.files.forEach((item) => {
        if (item.path.startsWith(folderPrefix)) {
          deletedIds.push(item.id);
        }
      });
    }

    const deletedSet = new Set(deletedIds);
    db.files = db.files.filter((f) => !deletedSet.has(f.id));

    // Clean up orphaned versions & comments
    for (const delId of deletedIds) {
      delete db.versions[delId];
      delete db.comments[delId];
    }

    persist();
    logActivity(user.id, user.name, user.role, 'ITEM_DELETED', `Deleted ${targetItem.name} (${deletedIds.length} items)`);
    io.to(db.workspace.id).emit('files_reordered', db.files);
    res.json({ success: true, deletedIds, files: db.files });
  }
);

app.get('/api/files/:id/versions', verifyJwt, requireWorkspaceMember, (req, res) => {
  const { id } = req.params;
  res.json(db.versions[id] || []);
});

app.post(
  '/api/files/:id/restore',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.RESTORE_VERSION, 'Permission denied: Viewers cannot restore versions.'),
  validate(restoreVersionSchema),
  (req, res) => {
    const { id } = req.params;
    const { versionId } = req.validatedBody;
    const user = req.authUser;

    const snapshots = db.versions[id] || [];
    const snapshot = snapshots.find((s) => s.id === versionId);
    const fileIndex = db.files.findIndex((f) => f.id === id && f.type !== 'folder');

    if (!snapshot || fileIndex === -1) {
      return res.status(404).json({ error: 'File or version snapshot not found' });
    }

    // Create a non-destructive backup snapshot of current content before restoring
    if (db.files[fileIndex].content !== snapshot.content) {
      addVersionSnapshot(
        id,
        user.name,
        `Backup before restoring to v${snapshot.versionNumber}`,
        db.files[fileIndex].content
      );
    }

    db.files[fileIndex].content = snapshot.content;
    db.files[fileIndex].updatedAt = new Date().toISOString();
    persist();

    logActivity(user.id, user.name, user.role, 'VERSION_RESTORED', `Restored ${db.files[fileIndex].name} to version ${snapshot.versionNumber}`);
    io.to(db.workspace.id).emit('file_updated', db.files[fileIndex]);
    return res.json({ success: true, file: db.files[fileIndex], versions: db.versions[id] });
  }
);

// ---------------- SANDBOXED CODE EXECUTION ENGINE ---------------- //

app.post(
  '/api/execute',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.EDIT_CODE, 'Permission denied: Viewers cannot execute code.'),
  executeLimiter,
  validate(executeSchema),
  async (req, res) => {
    const { code, language, filename } = req.validatedBody;
    const user = req.authUser;
    const lang = (language || detectLanguage(filename)).toLowerCase();

    const result = await runInSandbox({ code, language: lang });
    if (result.status === 200) {
      logActivity(user.id, user.name, user.role, 'CODE_EXECUTED', `Executed ${lang} script in sandbox (${result.durationMs}ms)`);
    }

    return res.status(result.status).json({
      logs: result.logs,
      error: result.error,
      durationMs: result.durationMs
    });
  }
);

// ---------------- CHAT & COMMENTS ENDPOINTS ---------------- //

app.get('/api/chat', verifyJwt, requireWorkspaceMember, (req, res) => {
  res.json(db.chat.slice(-200));
});

app.post(
  '/api/chat',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.SEND_CHAT, 'Permission denied: Chat disabled for your role.'),
  validate(chatSchema),
  (req, res) => {
    const { text, codeSnippet } = req.validatedBody;
    const user = req.authUser;

    const msg = {
      id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      timestamp: new Date().toISOString(),
      userId: user.id,
      userName: user.name,
      userRole: user.role,
      userAvatarColor: user.avatarColor || '#8B5CF6',
      text,
      codeSnippet: codeSnippet || null
    };

    db.chat.push(msg);
    if (db.chat.length > 500) {
      db.chat.splice(0, db.chat.length - 500);
    }
    persist();
    io.to(db.workspace.id).emit('chat_message', msg);
    res.status(201).json(msg);
  }
);

app.get('/api/comments/:fileId', verifyJwt, requireWorkspaceMember, (req, res) => {
  res.json(db.comments[req.params.fileId] || []);
});

app.post(
  '/api/comments/:fileId',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.ADD_COMMENTS, 'Permission denied: You cannot add comments.'),
  validate(commentSchema),
  (req, res) => {
    const { fileId } = req.params;
    const { line, text } = req.validatedBody;
    const user = req.authUser;

    if (!db.files.some((f) => f.id === fileId && f.type !== 'folder')) {
      return res.status(404).json({ error: 'File not found' });
    }

    if (!db.comments[fileId]) db.comments[fileId] = [];
    const newComment = {
      id: `c_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      line,
      authorId: user.id,
      author: user.name,
      authorRole: user.role,
      text,
      resolved: false,
      timestamp: new Date().toISOString()
    };

    db.comments[fileId].push(newComment);
    persist();
    io.to(db.workspace.id).emit('comment_added', { fileId, comment: newComment });
    res.status(201).json(newComment);
  }
);

app.patch(
  '/api/comments/:fileId/:commentId',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.ADD_COMMENTS, 'Permission denied: You cannot update comments.'),
  validate(updateCommentSchema),
  (req, res) => {
    const { fileId, commentId } = req.params;
    const { resolved, text } = req.validatedBody;
    const user = req.authUser;

    const list = db.comments[fileId] || [];
    const comment = list.find((c) => c.id === commentId);
    if (!comment) return res.status(404).json({ error: 'Comment not found' });

    if (text !== undefined) {
      const isAuthor = comment.authorId && comment.authorId === user.id;
      const isPrivileged = user.role === 'owner' || user.role === 'admin';
      if (!isAuthor && !isPrivileged) {
        return res.status(403).json({ error: 'Only the author or an Admin/Owner can edit this comment.' });
      }
      comment.text = text;
    }

    if (resolved !== undefined) {
      comment.resolved = resolved;
    }

    persist();
    io.to(db.workspace.id).emit('comment_updated', { fileId, comment });
    res.json(comment);
  }
);

app.delete(
  '/api/comments/:fileId/:commentId',
  verifyJwt,
  requireWorkspaceMember,
  (req, res) => {
    const { fileId, commentId } = req.params;
    const user = req.authUser;

    const list = db.comments[fileId] || [];
    const idx = list.findIndex((c) => c.id === commentId);
    if (idx === -1) return res.status(404).json({ error: 'Comment not found' });

    const comment = list[idx];
    const isAuthor = comment.authorId && comment.authorId === user.id;
    const isPrivileged = user.role === 'owner' || user.role === 'admin';
    if (!isAuthor && !isPrivileged) {
      return res.status(403).json({ error: 'Only the author or an Admin/Owner can delete this comment.' });
    }

    list.splice(idx, 1);
    persist();
    io.to(db.workspace.id).emit('comment_deleted', { fileId, commentId });
    res.json({ success: true, commentId });
  }
);

app.get('/api/activity', verifyJwt, requireWorkspaceMember, (req, res) => {
  const requested = Number(req.query.limit);
  const limit = Number.isFinite(requested) && requested > 0
    ? Math.min(Math.floor(requested), MAX_ACTIVITY_ENTRIES)
    : 100;
  res.json(db.activity.slice(0, limit));
});

// ---------------- AI ASSISTANT ENDPOINTS ---------------- //

app.post(
  '/api/ai/explain',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.USE_AI, 'Permission denied: Viewers cannot use the AI assistant.'),
  aiLimiter,
  validate(aiExplainSchema),
  async (req, res) => {
    const { code, language } = req.validatedBody;
    try {
      const explanation = await generateCompletion({
        systemPrompt: 'You are a concise, accurate senior software engineer. Explain the provided code clearly in Markdown.',
        userPrompt: `Language: ${language || 'unknown'}\n\nCode:\n\`\`\`${language || ''}\n${code}\n\`\`\``
      });
      res.json({ explanation });
    } catch (err) {
      res.status(err.status || 502).json({ error: err.message });
    }
  }
);

app.post(
  '/api/ai/generate',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.USE_AI, 'Permission denied: Viewers cannot use the AI assistant.'),
  aiLimiter,
  validate(aiGenerateSchema),
  async (req, res) => {
    const { prompt, language } = req.validatedBody;
    try {
      const generatedCode = await generateCompletion({
        systemPrompt: `You generate clean, production-ready ${language || 'JavaScript'} code. Output only the code without surrounding markdown fences.`,
        userPrompt: prompt
      });
      res.json({ generatedCode });
    } catch (err) {
      res.status(err.status || 502).json({ error: err.message });
    }
  }
);

app.post(
  '/api/ai/refactor',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.USE_AI, 'Permission denied: Viewers cannot use the AI assistant.'),
  aiLimiter,
  validate(aiRefactorSchema),
  async (req, res) => {
    const { code, language } = req.validatedBody;
    try {
      const raw = await generateCompletion({
        systemPrompt: 'Return ONLY valid JSON with shape: {"analysis":[{"type":"optimization"|"bug"|"security","text":"..."}],"refactoredCode":"..."}',
        userPrompt: `Language: ${language || 'unknown'}\n\nCode:\n${code}`
      });
      const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      let parsed;
      try {
        parsed = JSON.parse(cleaned);
      } catch {
        parsed = {
          analysis: [{ type: 'suggestion', text: raw.slice(0, 600) }],
          refactoredCode: code
        };
      }
      res.json({
        analysis: Array.isArray(parsed.analysis) ? parsed.analysis : [],
        refactoredCode: typeof parsed.refactoredCode === 'string' ? parsed.refactoredCode : code
      });
    } catch (err) {
      res.status(err.status || 502).json({ error: err.message });
    }
  }
);

app.post(
  '/api/ai/chat',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.USE_AI, 'Permission denied: Viewers cannot use the AI assistant.'),
  aiLimiter,
  validate(aiChatSchema),
  async (req, res) => {
    const { message, activeFile, code } = req.validatedBody;
    try {
      const contextBlock = code ? `\n\nActive file (${activeFile || 'untitled'}):\n\`\`\`\n${code.slice(0, 12000)}\n\`\`\`` : '';
      const reply = await generateCompletion({
        systemPrompt: 'You are a helpful coding assistant embedded in a collaborative IDE. Be concise and accurate.',
        userPrompt: `${message}${contextBlock}`
      });
      res.json({ reply });
    } catch (err) {
      res.status(err.status || 502).json({ error: err.message });
    }
  }
);

// API 404 handler
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// Serve built frontend in production if dist/ exists
if (fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
  app.use(express.static(DIST_DIR));
  app.get('*', (req, res) => {
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
}

// Global error handler
app.use((err, req, res, next) => {
  if (err && err.message === 'Origin not allowed by CORS policy') {
    return res.status(403).json({ error: 'CORS origin denied' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON payload' });
  }
  logger.error({ err, method: req.method, path: req.path }, 'Unhandled server error');
  res.status(500).json({ error: IS_PROD ? 'Internal server error' : (err?.message || 'Internal server error') });
});

// ---------------- AUTHENTICATED WEBSOCKET HANDLING ---------------- //

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) {
    return next(new Error('Unauthorized: Missing authentication token'));
  }

  try {
    const user = resolveAuthenticatedUser(token);
    if (!user) {
      return next(new Error('Unauthorized: Invalid or expired session'));
    }
    if (!isWorkspaceMember(user.id)) {
      return next(new Error('Forbidden: Not a member of this workspace'));
    }
    socket.data.userId = user.id;
    socket.data.workspaceId = db.workspace.id;
    next();
  } catch {
    return next(new Error('Unauthorized: Invalid authentication token'));
  }
});

io.on('connection', (socket) => {
  const roomId = socket.data.workspaceId;
  const getSocketUser = () => db.users.find((u) => u.id === socket.data.userId);

  socket.on('join_workspace', () => {
    const user = getSocketUser();
    if (!user || !isWorkspaceMember(user.id)) {
      socket.disconnect(true);
      return;
    }

    socket.join(roomId);
    activeSockets.set(socket.id, {
      socketId: socket.id,
      userId: user.id,
      userName: user.name,
      userRole: user.role,
      userAvatarColor: user.avatarColor || '#8B5CF6',
      fileId: null,
      cursor: { line: 1, column: 1 }
    });

    logActivity(user.id, user.name, user.role, 'USER_JOINED', `${user.name} joined workspace`, { immediate: false });
    broadcastPresence(roomId);
  });

  socket.on('code_change', (payload) => {
    const user = getSocketUser();
    if (!user || !hasPermission(user.role, PERMISSIONS.EDIT_CODE)) {
      socket.emit('error_event', { error: 'Permission denied: Read-only role cannot edit code.' });
      return;
    }

    const { fileId, content } = payload || {};
    if (typeof fileId !== 'string' || typeof content !== 'string' || content.length > 500_000) {
      return;
    }

    const file = db.files.find((f) => f.id === fileId && f.type !== 'folder');
    if (!file) return;

    file.content = content;
    file.updatedAt = new Date().toISOString();
    schedulePersist(500);

    socket.broadcast.to(roomId).emit('code_sync', {
      fileId,
      content,
      userId: user.id,
      userName: user.name
    });
  });

  socket.on('cursor_move', (payload) => {
    const user = getSocketUser();
    const active = activeSockets.get(socket.id);
    if (!user || !active) return;

    const { fileId, cursor } = payload || {};
    if (typeof fileId !== 'string' || !cursor || typeof cursor.line !== 'number' || typeof cursor.column !== 'number') {
      return;
    }

    active.fileId = fileId;
    active.cursor = { line: Math.max(1, Math.floor(cursor.line)), column: Math.max(1, Math.floor(cursor.column)) };
    socket.broadcast.to(roomId).emit('cursor_sync', {
      userId: user.id,
      fileId,
      cursor: active.cursor,
      userName: user.name,
      userAvatarColor: user.avatarColor || '#8B5CF6',
      userRole: user.role
    });
  });

  socket.on('chat_send', (payload) => {
    const user = getSocketUser();
    if (!user || !hasPermission(user.role, PERMISSIONS.SEND_CHAT)) {
      socket.emit('error_event', { error: 'Permission denied: Chat disabled for your role.' });
      return;
    }

    const parsed = chatSchema.safeParse(payload);
    if (!parsed.success) return;

    const msg = {
      id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      timestamp: new Date().toISOString(),
      userId: user.id,
      userName: user.name,
      userRole: user.role,
      userAvatarColor: user.avatarColor || '#8B5CF6',
      text: parsed.data.text,
      codeSnippet: parsed.data.codeSnippet || null
    };

    db.chat.push(msg);
    if (db.chat.length > 500) {
      db.chat.splice(0, db.chat.length - 500);
    }
    persist();
    io.to(roomId).emit('chat_message', msg);
  });

  socket.on('disconnect', () => {
    const active = activeSockets.get(socket.id);
    if (active) {
      logActivity(active.userId, active.userName, active.userRole, 'USER_LEFT', `${active.userName} disconnected`, { immediate: false });
      activeSockets.delete(socket.id);
      io.to(roomId).emit('cursor_removed', { userId: active.userId });
      broadcastPresence(roomId);
    }
  });
});

// Graceful shutdown
function shutdown(signal) {
  isShuttingDown = true;
  logger.info({ signal }, 'Flushing DB and shutting down gracefully');
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  saveDb(db);
  io.close(() => {
    server.close(() => {
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

const PORT = Number(process.env.PORT) || 5000;
server.listen(PORT, () => {
  logger.info({
    port: PORT,
    allowedOrigins: ALLOWED_ORIGINS,
    sandboxDocker: String(process.env.SANDBOX_DOCKER ?? 'true'),
    aiProvider: getAiProvider()?.provider || null
  }, 'Collab IDE server listening');
});
