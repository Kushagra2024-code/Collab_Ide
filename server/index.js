import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { createClient } from 'redis';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import jwt from 'jsonwebtoken';
import pinoHttp from 'pino-http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import logger from './logger.js';
import { createStore } from './store.js';
import { createYjsManager } from './yjs.js';
import {
  ACCESS_COOKIE,
  ACCESS_TTL_SECONDS,
  REFRESH_TTL_SECONDS,
  parseCookies,
  hashRefreshToken,
  generateRefreshToken,
  setAuthCookies,
  clearAuthCookies,
  extractAccessTokenFromRequest,
  extractRefreshTokenFromRequest
} from './authCookies.js';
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
let isShuttingDown = false;

// Strict CORS allowlist
const rawOrigins = process.env.ALLOWED_ORIGINS || process.env.CORS_ORIGINS || '';
const ALLOWED_ORIGINS = rawOrigins
  ? rawOrigins.split(',').map((o) => o.trim()).filter(Boolean)
  : (IS_PROD ? [] : ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:5000', 'http://127.0.0.1:5173', 'http://127.0.0.1:3000']);

function corsOriginCheck(origin, callback) {
  if (!origin) return callback(null, true);
  if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
  return callback(new Error('Origin not allowed by CORS policy'));
}

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const store = createStore();
const yjsManager = createYjsManager({
  getFileById: (fileId) => store.getFileById(fileId),
  persistFileContent: (fileId, content) => store.updateFileContentSilent(fileId, content)
});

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
// Defense-in-depth CSRF protection: reject mutating requests with disallowed Origin
app.use((req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const origin = req.headers.origin;
    if (origin && !ALLOWED_ORIGINS.includes(origin)) {
      return res.status(403).json({ error: 'Forbidden: Disallowed request origin' });
    }
  }
  next();
});
app.use(express.json({ limit: '1mb' }));

// Rate limiters (automatically use RedisStore across replicas when REDIS_URL is connected)
function createLazyLimiter(prefix, options) {
  let instance = null;
  return (req, res, next) => {
    if (!instance) {
      const storeOpt = redisPubClient?.isOpen
        ? {
            store: new RedisStore({
              prefix: `rl:${prefix}:`,
              sendCommand: (...args) => redisPubClient.sendCommand(args)
            })
          }
        : {};
      instance = rateLimit({
        ...options,
        ...storeOpt,
        standardHeaders: true,
        legacyHeaders: false
      });
    }
    return instance(req, res, next);
  };
}

const userOrIpKey = (req) => (req.authUser?.id ? `user:${req.authUser.id}` : ipKeyGenerator(req.ip));

const generalLimiter = createLazyLimiter('general', {
  windowMs: 60 * 1000,
  max: 300,
  message: { error: 'Too many requests, please slow down.' }
});

const authLimiter = createLazyLimiter('auth', {
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { error: 'Too many authentication attempts. Please try again later.' }
});

const joinLimiter = createLazyLimiter('join', {
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: userOrIpKey,
  message: { error: 'Too many workspace join attempts. Please try again later.' }
});

const executeLimiter = createLazyLimiter('execute', {
  windowMs: 60 * 1000,
  max: 20,
  keyGenerator: userOrIpKey,
  message: { error: 'Execution rate limit exceeded. Please wait before running again.' }
});

const aiLimiter = createLazyLimiter('ai', {
  windowMs: 60 * 1000,
  max: 20,
  keyGenerator: userOrIpKey,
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

async function serializeWorkspace({ includeInviteCode = false } = {}) {
  const ws = await store.getWorkspace();
  const members = await store.getWorkspaceMembers();
  const base = {
    id: ws.id,
    name: ws.name,
    description: ws.description,
    createdAt: ws.createdAt,
    members: members.map((m) => ({
      ...sanitizeUser(m),
      userId: m.userId || m.id,
      role: m.role,
      joinedAt: m.joinedAt
    }))
  };
  if (includeInviteCode) {
    base.inviteCode = ws.inviteCode;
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
    { expiresIn: ACCESS_TTL_SECONDS }
  );
}

async function issueSession(req, res, user, { familyId = crypto.randomUUID() } = {}) {
  const accessToken = signAccessToken(user);
  const refreshToken = generateRefreshToken();
  const expiresAt = new Date(Date.now() + REFRESH_TTL_SECONDS * 1000);
  await store.saveRefreshToken({
    tokenHash: hashRefreshToken(refreshToken),
    userId: user.id,
    familyId,
    expiresAt
  });
  setAuthCookies(req, res, { accessToken, refreshToken });
  return { accessToken, refreshToken };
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

// Optional Redis clients for multi-node Socket.io scaling + Yjs CRDT fan-out
const INSTANCE_ID = crypto.randomUUID();
const YJS_REDIS_CHANNEL = 'collab:yjs:sync';
const MAX_AWARENESS_BYTES = 16 * 1024;
let redisPubClient = null;
let redisSubClient = null;
let redisYjsSubClient = null;

function publishYjsReplicaEvent(payload) {
  if (!redisPubClient?.isOpen) return;
  redisPubClient
    .publish(YJS_REDIS_CHANNEL, JSON.stringify({ instanceId: INSTANCE_ID, ...payload }))
    .catch((err) => logger.error({ err }, 'Failed to publish Yjs replica sync event'));
}

async function setupRedisAdapter() {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) return false;
  try {
    redisPubClient = createClient({ url: redisUrl });
    redisSubClient = redisPubClient.duplicate();
    redisYjsSubClient = redisPubClient.duplicate();
    redisPubClient.on('error', (err) => logger.error({ err }, 'Redis pub client error'));
    redisSubClient.on('error', (err) => logger.error({ err }, 'Redis sub client error'));
    redisYjsSubClient.on('error', (err) => logger.error({ err }, 'Redis Yjs sub client error'));
    await Promise.all([redisPubClient.connect(), redisSubClient.connect(), redisYjsSubClient.connect()]);
    io.adapter(createAdapter(redisPubClient, redisSubClient));

    await redisYjsSubClient.subscribe(YJS_REDIS_CHANNEL, (message) => {
      try {
        const msg = JSON.parse(message);
        if (!msg || msg.instanceId === INSTANCE_ID) return;
        if (msg.type === 'update' && typeof msg.fileId === 'string' && typeof msg.update === 'string') {
          yjsManager.applyReplicaUpdate(msg.fileId, Buffer.from(msg.update, 'base64'));
        } else if (msg.type === 'destroy' && typeof msg.fileId === 'string') {
          yjsManager.destroyDoc(msg.fileId);
        }
      } catch (err) {
        logger.warn({ err }, 'Failed to handle Redis Yjs sync message');
      }
    });

    logger.info('Socket.io Redis adapter and Yjs fan-out enabled');
    return true;
  } catch (err) {
    logger.error({ err }, 'Failed to connect Redis adapter; running single-node adapter');
    redisPubClient = null;
    redisSubClient = null;
    redisYjsSubClient = null;
    return false;
  }
}

// Active Socket presence map
const activeSockets = new Map();

async function broadcastPresence(roomId = store.getWorkspaceId()) {
  try {
    const sockets = await io.in(roomId).fetchSockets();
    const list = sockets
      .map((s) => s.data?.presence)
      .filter(Boolean);
    io.to(roomId).emit('presence_update', list);
  } catch (err) {
    logger.warn({ err }, 'Failed to aggregate cross-node presence; falling back to local map');
    io.to(roomId).emit('presence_update', Array.from(activeSockets.values()));
  }
}

async function broadcastWorkspaceUpdate() {
  const payload = await serializeWorkspace({ includeInviteCode: false });
  io.to(store.getWorkspaceId()).emit('workspace_updated', payload);
}

async function logActivity(userId, userName, userRole, action, details, { immediate = true } = {}) {
  const newLog = {
    id: `act_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    userId,
    userName,
    userRole,
    action,
    details
  };
  await store.addActivity(newLog, { immediate });
  io.to(store.getWorkspaceId()).emit('activity_logged', newLog);
  return newLog;
}

async function resolveAuthenticatedUser(token) {
  if (!token || typeof token !== 'string') return null;
  const decoded = jwt.verify(token, JWT_SECRET);
  const user = await store.findUserById(decoded.userId);
  if (!user) return null;
  if ((decoded.tv || 0) !== (user.tokenVersion || 0)) return null;
  return user;
}

const verifyJwt = asyncHandler(async (req, res, next) => {
  const token = extractAccessTokenFromRequest(req);
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized: Missing authentication token' });
  }

  try {
    const user = await resolveAuthenticatedUser(token);
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized: Session expired or account no longer exists' });
    }
    req.authUser = user;
    req.user = { userId: user.id, role: user.role, email: user.email };
    next();
  } catch {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired JWT token' });
  }
});

const requireWorkspaceMember = asyncHandler(async (req, res, next) => {
  if (!req.authUser) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const member = await store.isWorkspaceMember(req.authUser.id);
  if (!member) {
    return res.status(403).json({ error: 'Forbidden: Not a member of this workspace' });
  }
  next();
});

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
  io.in(`user:${userId}`).emit('member_removed', { userId, reason });
  io.in(`user:${userId}`).disconnectSockets(true);
}

// ---------------- HEALTH & READINESS ---------------- //

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    dbBackend: store.backend,
    redisAdapter: Boolean(redisPubClient?.isOpen),
    sandboxLanguages: getSupportedLanguages(),
    aiConfigured: Boolean(getAiProvider())
  });
});

app.get('/api/ready', asyncHandler(async (req, res) => {
  if (isShuttingDown) {
    return res.status(503).json({
      status: 'shutting_down',
      timestamp: new Date().toISOString()
    });
  }

  const dbStatus = await store.status();
  const ready = dbStatus.ok;
  return res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    uptimeSec: Math.floor(process.uptime()),
    db: dbStatus,
    redisAdapter: Boolean(redisPubClient?.isOpen),
    activeExecutions: getActiveExecutions(),
    sandboxLanguages: getSupportedLanguages(),
    aiConfigured: Boolean(getAiProvider()),
    timestamp: new Date().toISOString()
  });
}));

// ---------------- AUTHENTICATION ENDPOINTS (HttpOnly Cookies + Refresh Rotation) ---------------- //

app.post('/api/auth/login', authLimiter, validate(loginSchema), asyncHandler(async (req, res) => {
  const { email, password } = req.validatedBody;
  const user = await store.findUserByEmail(email);

  if (!user || (user.authProvider && user.authProvider !== 'local') || !user.passwordHash) {
    verifyPassword(password, DUMMY_PASSWORD_HASH);
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  if (!verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  const { accessToken } = await issueSession(req, res, user);
  const member = await store.isWorkspaceMember(user.id);
  if (member) {
    await logActivity(user.id, user.name, user.role, 'USER_LOGIN', `${user.name} logged in`);
  }

  res.json({ token: accessToken, user: { ...sanitizeUser(user), isMember: member } });
}));

app.post('/api/auth/register', authLimiter, validate(registerSchema), asyncHandler(async (req, res) => {
  const { name, email, password, inviteCode } = req.validatedBody;

  if (await store.findUserByEmail(email)) {
    return res.status(409).json({ error: 'An account with this email already exists' });
  }

  const isFirstUser = (await store.getUserCount()) === 0;
  const assignedRole = isFirstUser ? 'owner' : 'viewer';

  let shouldJoinWorkspace = isFirstUser;
  if (!isFirstUser && inviteCode) {
    const ws = await store.getWorkspace();
    const validInvite = timingSafeStringEqual(
      inviteCode.toUpperCase(),
      String(ws?.inviteCode || '').toUpperCase()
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

  const { user: createdUser, joinedWorkspace } = await store.createUser(newUser, {
    joinWorkspace: shouldJoinWorkspace,
    inviteProvided: Boolean(inviteCode)
  });
  const { accessToken } = await issueSession(req, res, createdUser);

  if (joinedWorkspace) {
    await logActivity(createdUser.id, createdUser.name, createdUser.role, 'USER_REGISTERED', `Created account "${createdUser.name}" (${createdUser.role.toUpperCase()})`);
    await broadcastWorkspaceUpdate();
  }

  res.status(201).json({ token: accessToken, user: { ...sanitizeUser(createdUser), isMember: joinedWorkspace } });
}));

app.post('/api/auth/refresh', authLimiter, asyncHandler(async (req, res) => {
  const rawRefresh = extractRefreshTokenFromRequest(req);
  if (!rawRefresh) {
    clearAuthCookies(req, res);
    return res.status(401).json({ error: 'Missing refresh token' });
  }

  const tokenHash = hashRefreshToken(rawRefresh);
  const record = await store.findRefreshToken(tokenHash);
  if (!record) {
    clearAuthCookies(req, res);
    return res.status(401).json({ error: 'Invalid refresh token' });
  }

  // Reuse detection: if an already-revoked refresh token is presented, revoke its entire family!
  if (record.revokedAt) {
    await store.revokeRefreshFamily(record.familyId);
    await store.bumpTokenVersion(record.userId);
    clearAuthCookies(req, res);
    logger.warn({ userId: record.userId, familyId: record.familyId }, 'Refresh token reuse detected; revoked session family');
    return res.status(401).json({ error: 'Refresh token reuse detected; please sign in again' });
  }

  if (new Date(record.expiresAt).getTime() <= Date.now()) {
    await store.revokeRefreshToken(tokenHash);
    clearAuthCookies(req, res);
    return res.status(401).json({ error: 'Refresh token expired' });
  }

  const user = await store.findUserById(record.userId);
  if (!user) {
    await store.revokeRefreshFamily(record.familyId);
    clearAuthCookies(req, res);
    return res.status(401).json({ error: 'Account no longer exists' });
  }

  // Rotate refresh token within the same session family
  await store.revokeRefreshToken(tokenHash);
  const { accessToken } = await issueSession(req, res, user, { familyId: record.familyId });
  const member = await store.isWorkspaceMember(user.id);
  res.json({ token: accessToken, user: { ...sanitizeUser(user), isMember: member } });
}));

app.post('/api/auth/logout', asyncHandler(async (req, res) => {
  const rawRefresh = extractRefreshTokenFromRequest(req);
  if (rawRefresh) {
    const record = await store.findRefreshToken(hashRefreshToken(rawRefresh));
    if (record) {
      await store.revokeRefreshFamily(record.familyId);
    }
  }

  const token = extractAccessTokenFromRequest(req);
  if (token) {
    try {
      const user = await resolveAuthenticatedUser(token);
      if (user) {
        await store.bumpTokenVersion(user.id);
        await store.revokeAllUserRefreshTokens(user.id);
        disconnectUserSockets(user.id, 'logout');
      }
    } catch {
      // still clear cookies even if access token expired
    }
  }

  clearAuthCookies(req, res);
  res.json({ success: true });
}));

// Fake OAuth endpoint removed
app.post('/api/auth/oauth', authLimiter, (req, res) => {
  res.status(501).json({
    error: 'OAuth authentication is not configured on this server. Please sign in with email and password.'
  });
});

app.get('/api/auth/me', verifyJwt, asyncHandler(async (req, res) => {
  const member = await store.isWorkspaceMember(req.authUser.id);
  res.json({ user: { ...sanitizeUser(req.authUser), isMember: member } });
}));

// ---------------- WORKSPACE & MEMBER MANAGEMENT ENDPOINTS ---------------- //

app.get('/api/users', verifyJwt, requireWorkspaceMember, asyncHandler(async (req, res) => {
  const members = await store.getWorkspaceMembers();
  res.json(members.map(sanitizeUser));
}));

app.get('/api/workspace', verifyJwt, requireWorkspaceMember, asyncHandler(async (req, res) => {
  const canSeeInvite = hasPermission(req.authUser.role, PERMISSIONS.MANAGE_MEMBERS);
  res.json(await serializeWorkspace({ includeInviteCode: canSeeInvite }));
}));

app.post('/api/workspace/join', verifyJwt, joinLimiter, validate(joinWorkspaceSchema), asyncHandler(async (req, res) => {
  const { inviteCode } = req.validatedBody;
  const ws = await store.getWorkspace();

  if (!timingSafeStringEqual(inviteCode.toUpperCase(), String(ws?.inviteCode || '').toUpperCase())) {
    return res.status(400).json({ error: 'Invalid workspace invite code' });
  }

  const alreadyMember = await store.isWorkspaceMember(req.authUser.id);
  let user = req.authUser;
  if (!alreadyMember) {
    user = await store.addWorkspaceMember(req.authUser.id);
    await logActivity(user.id, user.name, user.role, 'INVITE_JOIN', `${user.name} joined workspace via invite code`);
    await broadcastWorkspaceUpdate();
  }

  const canSeeInvite = hasPermission(user.role, PERMISSIONS.MANAGE_MEMBERS);
  return res.json({
    success: true,
    isMember: true,
    user: { ...sanitizeUser(user), isMember: true },
    workspace: await serializeWorkspace({ includeInviteCode: canSeeInvite })
  });
}));

app.post(
  '/api/workspace/invite/rotate',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.MANAGE_MEMBERS, 'Only Owners and Admins can rotate invite codes.'),
  asyncHandler(async (req, res) => {
    const inviteCode = await store.rotateInviteCode();
    await logActivity(req.authUser.id, req.authUser.name, req.authUser.role, 'INVITE_ROTATED', `${req.authUser.name} rotated the workspace invite code`);
    res.json({ success: true, inviteCode });
  })
);

app.put(
  '/api/workspace/members/:userId/role',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.CHANGE_ROLES, 'Permission denied: Only Owners and Admins can update roles.'),
  validate(changeRoleSchema),
  asyncHandler(async (req, res) => {
    const { userId } = req.params;
    const { newRole } = req.validatedBody;
    const requester = req.authUser;

    const targetUser = await store.findUserById(userId);
    if (!targetUser || !(await store.isWorkspaceMember(userId))) {
      return res.status(404).json({ error: 'Member not found' });
    }
    if (requester.id === targetUser.id) {
      return res.status(400).json({ error: 'You cannot change your own role.' });
    }
    if (targetUser.role === 'owner') {
      return res.status(403).json({ error: 'The workspace owner role cannot be modified.' });
    }
    if (requester.role === 'admin' && (targetUser.role === 'admin' || newRole === 'admin')) {
      return res.status(403).json({ error: 'Only the workspace owner can assign or modify Admin roles.' });
    }

    const updated = await store.updateMemberRole(userId, newRole);
    for (const active of activeSockets.values()) {
      if (active.userId === targetUser.id) active.userRole = newRole;
    }
    for (const s of io.sockets.sockets.values()) {
      if (s.data?.userId === targetUser.id && s.data?.presence) {
        s.data.presence.userRole = newRole;
      }
    }

    await logActivity(requester.id, requester.name, requester.role, 'ROLE_UPDATED', `Updated ${targetUser.name}'s role to ${newRole.toUpperCase()}`);
    await broadcastPresence();
    await broadcastWorkspaceUpdate();
    io.to(store.getWorkspaceId()).emit('role_updated', { userId: targetUser.id, newRole });
    return res.json({ success: true, member: { ...sanitizeUser(updated), userId: targetUser.id, role: newRole } });
  })
);

app.delete(
  '/api/workspace/members/:userId',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.MANAGE_MEMBERS, 'Permission denied: Only Owners and Admins can remove members.'),
  asyncHandler(async (req, res) => {
    const { userId } = req.params;
    const requester = req.authUser;

    const targetUser = await store.findUserById(userId);
    if (!targetUser || !(await store.isWorkspaceMember(userId))) {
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

    const result = await store.removeMemberAndRotateInvite(userId);
    if (!result) {
      return res.status(404).json({ error: 'Member not found' });
    }

    disconnectUserSockets(targetUser.id, 'removed');
    await logActivity(requester.id, requester.name, requester.role, 'MEMBER_REMOVED', `Removed ${targetUser.name} from workspace and rotated invite code`);
    broadcastPresence();
    await broadcastWorkspaceUpdate();
    return res.json({ success: true, removedUserId: targetUser.id, inviteCode: result.inviteCode });
  })
);

// ---------------- NESTED FILE & FOLDER ENDPOINTS ---------------- //

app.get('/api/files', verifyJwt, requireWorkspaceMember, asyncHandler(async (req, res) => {
  res.json(await store.listFiles());
}));

app.post(
  '/api/files',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.CREATE_FILE, 'Permission denied: Viewers cannot create files or folders.'),
  validate(createItemSchema),
  asyncHandler(async (req, res) => {
    const { name, isFolder, parentId, language, content } = req.validatedBody;
    const creator = req.authUser;
    const allFiles = await store.listFiles();

    let parentItem = null;
    if (parentId) {
      parentItem = allFiles.find((f) => f.id === parentId && f.type === 'folder');
      if (!parentItem) {
        return res.status(400).json({ error: 'Target parent folder does not exist.' });
      }
    }

    const normalizedParentId = parentItem ? parentItem.id : null;
    const duplicate = allFiles.some(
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
      await store.createFileOrFolder(newFolder);
      await logActivity(creator.id, creator.name, creator.role, 'FOLDER_CREATED', `Created folder ${name} in ${parentPath || 'root'}`);
      io.to(store.getWorkspaceId()).emit('file_created', newFolder);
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

    const now = new Date().toISOString();
    const newFile = {
      id: `f_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      name,
      path: itemPath,
      type: 'file',
      parentId: normalizedParentId,
      language: detectedLang,
      content: initialContent,
      updatedAt: now
    };
    const initialSnapshot = {
      id: `v_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      versionNumber: 1,
      timestamp: now,
      authorName: creator.name,
      commitMessage: `Initial creation of ${name}`,
      content: initialContent
    };

    await store.createFileOrFolder(newFile, initialSnapshot);
    await logActivity(creator.id, creator.name, creator.role, 'FILE_CREATED', `Created file ${name} in ${parentPath || 'root'}`);
    io.to(store.getWorkspaceId()).emit('file_created', newFile);
    res.status(201).json(newFile);
  })
);

app.put(
  '/api/files/:id/rename',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.CREATE_FILE, 'Permission denied: Viewers cannot rename items.'),
  validate(renameItemSchema),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { newName } = req.validatedBody;
    const user = req.authUser;
    const allFiles = await store.listFiles();

    const item = allFiles.find((f) => f.id === id);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    const siblingConflict = allFiles.some(
      (f) => f.id !== id && (f.parentId || null) === (item.parentId || null) && f.name.toLowerCase() === newName.toLowerCase()
    );
    if (siblingConflict) {
      return res.status(409).json({ error: `An item named "${newName}" already exists in this folder.` });
    }

    const oldPath = item.path;
    const lastSlash = oldPath.lastIndexOf('/');
    const parentPrefix = lastSlash >= 0 ? oldPath.slice(0, lastSlash) : '';
    const newPath = `${parentPrefix}/${newName}`;
    const lang = item.type === 'file' ? detectLanguage(newName) : null;

    const result = await store.renameItem(id, newName, newPath, lang);
    await logActivity(user.id, user.name, user.role, 'ITEM_RENAMED', `Renamed to ${newName}`);
    io.to(store.getWorkspaceId()).emit('files_reordered', result.files);
    res.json({ success: true, item: result.item, files: result.files });
  })
);

app.put(
  '/api/files/:id',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.EDIT_CODE, 'Permission denied: Viewers are read-only.'),
  validate(updateFileSchema),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { content, language, commitMessage } = req.validatedBody;
    const user = req.authUser;

    const result = await store.updateFileAndSnapshot(id, {
      content,
      language,
      authorName: user.name,
      commitMessage
    });
    if (!result) return res.status(404).json({ error: 'File not found' });

    // Converge active Yjs doc if REST API updated content
    const yjsUpdate = yjsManager.syncFromContent(id, content);
    if (yjsUpdate) {
      publishYjsReplicaEvent({ type: 'update', fileId: id, update: yjsUpdate.toString('base64') });
      io.to(`yjs:${id}`).emit('yjs_update', { fileId: id, update: yjsUpdate, origin: 'server' });
    }

    await logActivity(user.id, user.name, user.role, 'FILE_SAVED', `Saved ${result.file.name} (v${result.snapshot.versionNumber})`);
    io.to(store.getWorkspaceId()).emit('file_updated', result.file);
    return res.json({ file: result.file, snapshot: result.snapshot });
  })
);

app.delete(
  '/api/files/:id',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.DELETE_FILE, 'Permission denied: Only Owners and Admins can delete items.'),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const user = req.authUser;

    const result = await store.deleteItemCascade(id);
    if (!result) return res.status(404).json({ error: 'Item not found' });

    for (const delId of result.deletedIds) {
      yjsManager.destroyDoc(delId);
      publishYjsReplicaEvent({ type: 'destroy', fileId: delId });
    }

    await logActivity(user.id, user.name, user.role, 'ITEM_DELETED', `Deleted ${result.target.name} (${result.deletedIds.length} items)`);
    io.to(store.getWorkspaceId()).emit('files_reordered', result.files);
    res.json({ success: true, deletedIds: result.deletedIds, files: result.files });
  })
);

app.get('/api/files/:id/versions', verifyJwt, requireWorkspaceMember, asyncHandler(async (req, res) => {
  res.json(await store.listVersions(req.params.id));
}));

app.post(
  '/api/files/:id/restore',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.RESTORE_VERSION, 'Permission denied: Viewers cannot restore versions.'),
  validate(restoreVersionSchema),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { versionId } = req.validatedBody;
    const user = req.authUser;

    const result = await store.restoreVersion(id, versionId, user.name);
    if (!result) {
      return res.status(404).json({ error: 'File or version snapshot not found' });
    }

    const yjsUpdate = yjsManager.syncFromContent(id, result.file.content);
    if (yjsUpdate) {
      publishYjsReplicaEvent({ type: 'update', fileId: id, update: yjsUpdate.toString('base64') });
      io.to(`yjs:${id}`).emit('yjs_update', { fileId: id, update: yjsUpdate, origin: 'server' });
    }

    await logActivity(user.id, user.name, user.role, 'VERSION_RESTORED', `Restored ${result.file.name} to version ${result.snapshot.versionNumber}`);
    io.to(store.getWorkspaceId()).emit('file_updated', result.file);
    return res.json({ success: true, file: result.file, versions: result.versions });
  })
);

// ---------------- SANDBOXED CODE EXECUTION ENGINE ---------------- //

app.post(
  '/api/execute',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.EDIT_CODE, 'Permission denied: Viewers cannot execute code.'),
  executeLimiter,
  validate(executeSchema),
  asyncHandler(async (req, res) => {
    const { code, language, filename } = req.validatedBody;
    const user = req.authUser;
    const lang = (language || detectLanguage(filename)).toLowerCase();

    const result = await runInSandbox({ code, language: lang });
    if (result.status === 200) {
      await logActivity(user.id, user.name, user.role, 'CODE_EXECUTED', `Executed ${lang} script in sandbox (${result.durationMs}ms)`);
    }

    return res.status(result.status).json({
      logs: result.logs,
      error: result.error,
      durationMs: result.durationMs
    });
  })
);

// ---------------- CHAT & COMMENTS ENDPOINTS ---------------- //

app.get('/api/chat', verifyJwt, requireWorkspaceMember, asyncHandler(async (req, res) => {
  res.json(await store.listChat(200));
}));

app.post(
  '/api/chat',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.SEND_CHAT, 'Permission denied: Chat disabled for your role.'),
  validate(chatSchema),
  asyncHandler(async (req, res) => {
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

    await store.addChatMessage(msg);
    io.to(store.getWorkspaceId()).emit('chat_message', msg);
    res.status(201).json(msg);
  })
);

app.get('/api/comments/:fileId', verifyJwt, requireWorkspaceMember, asyncHandler(async (req, res) => {
  res.json(await store.listComments(req.params.fileId));
}));

app.post(
  '/api/comments/:fileId',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.ADD_COMMENTS, 'Permission denied: You cannot add comments.'),
  validate(commentSchema),
  asyncHandler(async (req, res) => {
    const { fileId } = req.params;
    const { line, text } = req.validatedBody;
    const user = req.authUser;

    const file = await store.getFileById(fileId);
    if (!file || file.type === 'folder') {
      return res.status(404).json({ error: 'File not found' });
    }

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

    await store.addComment(fileId, newComment);
    io.to(store.getWorkspaceId()).emit('comment_added', { fileId, comment: newComment });
    res.status(201).json(newComment);
  })
);

app.patch(
  '/api/comments/:fileId/:commentId',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.ADD_COMMENTS, 'Permission denied: You cannot update comments.'),
  validate(updateCommentSchema),
  asyncHandler(async (req, res) => {
    const { fileId, commentId } = req.params;
    const { resolved, text } = req.validatedBody;
    const user = req.authUser;

    const comment = await store.findComment(fileId, commentId);
    if (!comment) return res.status(404).json({ error: 'Comment not found' });

    if (text !== undefined) {
      const isAuthor = comment.authorId && comment.authorId === user.id;
      const isPrivileged = user.role === 'owner' || user.role === 'admin';
      if (!isAuthor && !isPrivileged) {
        return res.status(403).json({ error: 'Only the author or an Admin/Owner can edit this comment.' });
      }
    }

    const updated = await store.updateComment(fileId, commentId, { text, resolved });
    io.to(store.getWorkspaceId()).emit('comment_updated', { fileId, comment: updated });
    res.json(updated);
  })
);

app.delete(
  '/api/comments/:fileId/:commentId',
  verifyJwt,
  requireWorkspaceMember,
  asyncHandler(async (req, res) => {
    const { fileId, commentId } = req.params;
    const user = req.authUser;

    const comment = await store.findComment(fileId, commentId);
    if (!comment) return res.status(404).json({ error: 'Comment not found' });

    const isAuthor = comment.authorId && comment.authorId === user.id;
    const isPrivileged = user.role === 'owner' || user.role === 'admin';
    if (!isAuthor && !isPrivileged) {
      return res.status(403).json({ error: 'Only the author or an Admin/Owner can delete this comment.' });
    }

    await store.deleteComment(fileId, commentId);
    io.to(store.getWorkspaceId()).emit('comment_deleted', { fileId, commentId });
    res.json({ success: true, commentId });
  })
);

app.get('/api/activity', verifyJwt, requireWorkspaceMember, asyncHandler(async (req, res) => {
  const requested = Number(req.query.limit);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 500) : 100;
  res.json(await store.listActivity(limit));
}));

// ---------------- AI ASSISTANT ENDPOINTS ---------------- //

app.post(
  '/api/ai/explain',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.USE_AI, 'Permission denied: Viewers cannot use the AI assistant.'),
  aiLimiter,
  validate(aiExplainSchema),
  asyncHandler(async (req, res) => {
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
  })
);

app.post(
  '/api/ai/generate',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.USE_AI, 'Permission denied: Viewers cannot use the AI assistant.'),
  aiLimiter,
  validate(aiGenerateSchema),
  asyncHandler(async (req, res) => {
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
  })
);

app.post(
  '/api/ai/refactor',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.USE_AI, 'Permission denied: Viewers cannot use the AI assistant.'),
  aiLimiter,
  validate(aiRefactorSchema),
  asyncHandler(async (req, res) => {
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
  })
);

app.post(
  '/api/ai/chat',
  verifyJwt,
  requireWorkspaceMember,
  requirePermission(PERMISSIONS.USE_AI, 'Permission denied: Viewers cannot use the AI assistant.'),
  aiLimiter,
  validate(aiChatSchema),
  asyncHandler(async (req, res) => {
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
  })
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

// ---------------- AUTHENTICATED WEBSOCKET + YJS CRDT HANDLING ---------------- //

io.use(async (socket, next) => {
  const cookies = parseCookies(socket.handshake.headers?.cookie);
  const token = socket.handshake.auth?.token || cookies[ACCESS_COOKIE];
  if (!token) {
    return next(new Error('Unauthorized: Missing authentication token'));
  }

  try {
    const user = await resolveAuthenticatedUser(token);
    if (!user) {
      return next(new Error('Unauthorized: Invalid or expired session'));
    }
    if (!(await store.isWorkspaceMember(user.id))) {
      return next(new Error('Forbidden: Not a member of this workspace'));
    }
    socket.data.userId = user.id;
    socket.data.workspaceId = store.getWorkspaceId();
    next();
  } catch {
    return next(new Error('Unauthorized: Invalid authentication token'));
  }
});

io.on('connection', (socket) => {
  const roomId = socket.data.workspaceId;
  socket.join(`user:${socket.data.userId}`);
  const getSocketUser = () => store.findUserById(socket.data.userId);

  const safeSocket = (eventName, handler) => {
    socket.on(eventName, (...args) => {
      Promise.resolve(handler(...args)).catch((err) => {
        logger.error({ err, eventName, userId: socket.data?.userId, socketId: socket.id }, 'WebSocket handler error');
        socket.emit('error_event', { error: 'An internal error occurred while processing that event.' });
      });
    });
  };

  const getByteLength = (payload) => {
    if (payload instanceof Uint8Array || Buffer.isBuffer(payload)) return payload.byteLength;
    if (ArrayBuffer.isView(payload)) return payload.byteLength;
    if (payload instanceof ArrayBuffer) return payload.byteLength;
    return -1;
  };

  safeSocket('join_workspace', async () => {
    const user = await getSocketUser();
    if (!user || !(await store.isWorkspaceMember(user.id))) {
      socket.disconnect(true);
      return;
    }

    socket.join(roomId);
    const presence = {
      socketId: socket.id,
      userId: user.id,
      userName: user.name,
      userRole: user.role,
      userAvatarColor: user.avatarColor || '#8B5CF6',
      fileId: null,
      cursor: { line: 1, column: 1 }
    };
    socket.data.presence = presence;
    activeSockets.set(socket.id, presence);

    await logActivity(user.id, user.name, user.role, 'USER_JOINED', `${user.name} joined workspace`, { immediate: false });
    await broadcastPresence(roomId);
  });

  // --- Yjs CRDT events ---
  safeSocket('yjs_join', async ({ fileId } = {}) => {
    if (typeof fileId !== 'string' || !fileId) return;
    const user = await getSocketUser();
    if (!user || !(await store.isWorkspaceMember(user.id))) return;

    const state = await yjsManager.getStateUpdate(fileId);
    if (!state) return;
    socket.join(`yjs:${fileId}`);
    socket.emit('yjs_sync_state', { fileId, state });
  });

  socket.on('yjs_leave', ({ fileId } = {}) => {
    if (typeof fileId !== 'string' || !fileId) return;
    socket.leave(`yjs:${fileId}`);
  });

  safeSocket('yjs_update', async ({ fileId, update } = {}) => {
    if (typeof fileId !== 'string' || !fileId) return;
    if (!socket.rooms.has(`yjs:${fileId}`)) return;

    const user = await getSocketUser();
    if (!user || !(await store.isWorkspaceMember(user.id))) return;
    if (!hasPermission(user.role, PERMISSIONS.EDIT_CODE)) {
      socket.emit('error_event', { error: 'Permission denied: Read-only role cannot edit code.' });
      return;
    }

    const applied = await yjsManager.applyClientUpdate(fileId, update);
    if (!applied) return;
    publishYjsReplicaEvent({ type: 'update', fileId, update: applied.toString('base64') });
    socket.broadcast.to(`yjs:${fileId}`).emit('yjs_update', {
      fileId,
      update: applied,
      userId: user.id
    });
  });

  safeSocket('yjs_awareness', async ({ fileId, update } = {}) => {
    if (typeof fileId !== 'string' || !fileId || !update) return;
    if (!socket.rooms.has(`yjs:${fileId}`)) return;

    const size = getByteLength(update);
    if (size <= 0 || size > MAX_AWARENESS_BYTES) return;

    const user = await getSocketUser();
    if (!user || !(await store.isWorkspaceMember(user.id))) return;
    socket.broadcast.to(`yjs:${fileId}`).emit('yjs_awareness', {
      fileId,
      update,
      userId: user.id
    });
  });

  // --- Legacy full-file code_change kept guarded & synced with Yjs ---
  safeSocket('code_change', async (payload) => {
    const user = await getSocketUser();
    if (!user || !(await store.isWorkspaceMember(user.id)) || !hasPermission(user.role, PERMISSIONS.EDIT_CODE)) {
      socket.emit('error_event', { error: 'Permission denied: Read-only role cannot edit code.' });
      return;
    }

    const { fileId, content } = payload || {};
    if (typeof fileId !== 'string' || typeof content !== 'string' || content.length > 500_000) {
      return;
    }

    const file = await store.updateFileContentSilent(fileId, content);
    if (!file) return;

    const yjsUpdate = yjsManager.syncFromContent(fileId, content);
    if (yjsUpdate) {
      publishYjsReplicaEvent({ type: 'update', fileId, update: yjsUpdate.toString('base64') });
      socket.broadcast.to(`yjs:${fileId}`).emit('yjs_update', { fileId, update: yjsUpdate, origin: 'legacy' });
    }

    socket.broadcast.to(roomId).emit('code_sync', {
      fileId,
      content,
      userId: user.id,
      userName: user.name
    });
  });

  safeSocket('cursor_move', async (payload) => {
    const user = await getSocketUser();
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

  safeSocket('chat_send', async (payload) => {
    const user = await getSocketUser();
    if (!user || !(await store.isWorkspaceMember(user.id)) || !hasPermission(user.role, PERMISSIONS.SEND_CHAT)) {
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

    await store.addChatMessage(msg);
    io.to(roomId).emit('chat_message', msg);
  });

  safeSocket('disconnect', async () => {
    const active = activeSockets.get(socket.id);
    if (active) {
      await logActivity(active.userId, active.userName, active.userRole, 'USER_LEFT', `${active.userName} disconnected`, { immediate: false });
      activeSockets.delete(socket.id);
      io.to(roomId).emit('cursor_removed', { userId: active.userId });
      broadcastPresence(roomId);
    }
  });
});

let yjsEvictInterval = null;
let dbPruneInterval = null;

// Graceful shutdown
async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info({ signal }, 'Flushing Yjs docs and store, shutting down gracefully');

  if (yjsEvictInterval) clearInterval(yjsEvictInterval);
  if (dbPruneInterval) clearInterval(dbPruneInterval);

  const forceExit = setTimeout(() => process.exit(1), 5000);
  forceExit.unref();

  try {
    await yjsManager.flushAll();
    io.close();
    await new Promise((resolve) => server.close(resolve));
    if (redisYjsSubClient) await redisYjsSubClient.quit().catch(() => {});
    if (redisPubClient) await redisPubClient.quit().catch(() => {});
    if (redisSubClient) await redisSubClient.quit().catch(() => {});
    await store.close();
    clearTimeout(forceExit);
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Error during graceful shutdown');
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Bootstrap store + optional Redis adapter + maintenance jobs + HTTP server
async function start() {
  await store.init();
  await setupRedisAdapter();

  yjsEvictInterval = setInterval(() => {
    yjsManager.evictIdleDocs({
      isRoomEmpty: async (fileId) => {
        const sockets = await io.in(`yjs:${fileId}`).fetchSockets();
        return sockets.length === 0;
      }
    }).catch((err) => logger.error({ err }, 'Error during idle Yjs doc eviction'));
  }, 2 * 60 * 1000);
  yjsEvictInterval.unref();

  dbPruneInterval = setInterval(() => {
    store.prune()
      .then((stats) => {
        if (stats && Object.values(stats).some((n) => n > 0)) {
          logger.info({ stats }, 'Pruned expired/old database records');
        }
      })
      .catch((err) => logger.error({ err }, 'Error during periodic DB pruning'));
  }, 60 * 60 * 1000);
  dbPruneInterval.unref();

  const PORT = Number(process.env.PORT) || 5000;
  server.listen(PORT, () => {
    logger.info({
      port: PORT,
      dbBackend: store.backend,
      redisAdapter: Boolean(redisPubClient?.isOpen),
      allowedOrigins: ALLOWED_ORIGINS,
      sandboxDocker: String(process.env.SANDBOX_DOCKER ?? 'true'),
      aiProvider: getAiProvider()?.provider || null
    }, 'Collab IDE server listening');
  });
}

start().catch((err) => {
  logger.fatal({ err }, 'Failed to start Collab IDE server');
  process.exit(1);
});
