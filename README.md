# Collab IDE

Real-time collaborative IDE with RBAC, invite-gated workspace access, Yjs CRDT editing, Docker-sandboxed code execution, `HttpOnly` cookie sessions with rotating refresh tokens, optional PostgreSQL + Redis scaling, and optional Gemini/OpenAI AI assistance.

## Key Features

- **Authentication & Sessions**
  - Password hashing with `scrypt` + timing-safe verification (no passwordless login fallback).
  - Short-lived `HttpOnly; SameSite=Lax` access token cookie (`15m`) + SHA-256 hashed rotating refresh token cookie (`7d`) with reuse-detection family revocation.
  - Zero JWTs stored in `localStorage`.
  - First registered account becomes workspace `owner`; subsequent signups require a valid `inviteCode` (or start as non-members gated behind an invite screen).
  - Server fails fast if `JWT_SECRET` is missing or shorter than 32 bytes.
- **RBAC & Member Management**
  - Roles: `owner`, `admin`, `editor`, `viewer`.
  - Strict role hierarchy (only `owner` can assign/modify/remove `admin`; owner cannot be modified or removed).
  - Member removal resets role to `viewer`, revokes tokens/refresh families, disconnects active sockets, and automatically rotates the workspace invite code.
- **Real-Time Collaborative Editing (Yjs CRDT + `y-monaco`)**
  - Conflict-free concurrent editing and live awareness cursors synced over authenticated Socket.io rooms (`yjs_join`, `yjs_sync_state`, `yjs_update`, `yjs_awareness`).
  - Live `EDIT_CODE` RBAC enforcement server-side and debounced persistence.
- **Sandboxed Code Execution**
  - Runs Python (`python:3.13-alpine`) and JavaScript (`node:22-alpine`) inside ephemeral restricted Docker containers (`--pull=never`, `--rm`, `--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit=64`, `--memory=128m`, `--cpus=0.5`, `--user=65534:65534`).
  - Global concurrency semaphore (`SANDBOX_MAX_CONCURRENT`, default `4`) returning `503` when saturated. Never falls back to host execution.
- **Security Hardening**
  - `helmet` with Monaco-compatible CSP, explicit `ALLOWED_ORIGINS` CORS allowlist, per-user/IP `express-rate-limit`, `zod` payload validation, `pino` structured logging with secret redaction.
- **Persistence & Horizontal Scaling**
  - Set `DATABASE_URL` for PostgreSQL (auto-migrated via `server/pgSchema.js` with `workspace_id` columns and `ON DELETE CASCADE`). Falls back to an atomic JSON store when unset.
  - Set `REDIS_URL` to enable `@socket.io/redis-adapter` for multi-node Socket.io scaling.
- **Observability, Tests & CI**
  - `GET /api/health` (liveness) and `GET /api/ready` (readiness, returns `503` on shutdown or unhealthy DB).
  - Checked-in `node:test` integration/security suite (`tests/api.test.js`) and GitHub Actions CI (`.github/workflows/ci.yml`).

## Quick Start (Local)

```bash
cp .env.example .env
# Edit .env and set JWT_SECRET to at least 32 random bytes, e.g.:
#   openssl rand -hex 32

npm install

# Optional: pre-pull sandbox images (never auto-pulled on user requests)
docker pull python:3.13-alpine
docker pull node:22-alpine

# Development (Express + Socket.io on :5000, Vite on :3000)
npm run dev
```

## Quick Start (Docker Compose: App + PostgreSQL 16 + Redis 7)

```bash
export JWT_SECRET="$(openssl rand -hex 32)"
export POSTGRES_PASSWORD="change-me-strong-password"
docker compose up --build -d
```

## Scripts

- `npm run dev` — Run backend and Vite dev server concurrently
- `npm run build` — Build production frontend to `dist/`
- `npm run check` — Syntax-check all backend modules
- `npm test` — Run `node:test` security & integration suite (uses isolated temp `DATA_DIR`)
- `npm run server` — Start production Express + Socket.io server (serves `dist/` if built)

## Environment Variables

See [.env.example](.env.example) for the complete list (`JWT_SECRET`, `PORT`, `NODE_ENV`, `LOG_LEVEL`, `DATA_DIR`, `COOKIE_SECURE`, `DATABASE_URL`, `PG_POOL_MAX`, `REDIS_URL`, `ALLOWED_ORIGINS`, `VITE_API_URL`, `SANDBOX_DOCKER`, `SANDBOX_PYTHON_IMAGE`, `SANDBOX_NODE_IMAGE`, `SANDBOX_TIMEOUT_MS`, `SANDBOX_MAX_CONCURRENT`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_BASE_URL`).

Note: `POST /api/auth/oauth` returns `501 Not Implemented` until real OAuth 2.0/OIDC provider credentials are configured, and `/api/ai/*` returns `503` when neither `GEMINI_API_KEY` nor `OPENAI_API_KEY` is set.
