# Kaori AI

![Next.js](https://img.shields.io/badge/Next.js-16.4.6-000000?logo=next.js)
![React](https://img.shields.io/badge/React-19.2.4-61DAFB?logo=react&logoColor=000)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=fff)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4-06B6D4?logo=tailwindcss&logoColor=fff)
![Turso](https://img.shields.io/badge/Turso-libSQL-4FF8D2?logoColor=000)
![Node.js](https://img.shields.io/badge/Node.js-24-339933?logo=node.js&logoColor=fff)
![License](https://img.shields.io/badge/License-MIT-blue.svg)

Kaori AI is a multi-modal AI assistant built with **Next.js (App Router)**, **TypeScript**, and **Turso/libSQL**. It combines multi-provider LLM streaming, collaborative **Model Council** synthesis, scoped long-term memory, voice TTS with client-side caching, document parsing/generation, and **QuartzWall** security guardrails in a single self-hostable application.

---

## Table of Contents

- [Core Features](#core-features)
- [Supported Models & Capabilities](#supported-models--capabilities)
- [Architecture Design](#architecture-design)
  - [High-Level System Flow](#high-level-system-flow)
  - [Model Council Pipeline](#model-council-pipeline)
  - [QuartzWall Security Pipeline](#quartzwall-security-pipeline)
  - [Auth & Refresh-Token Rotation](#auth--refresh-token-rotation)
- [Tech Stack](#tech-stack)
- [Project Structure](#project-structure)
- [API Reference](#api-reference)
- [Security & Reliability Controls](#security--reliability-controls)
- [Database Schema Overview](#database-schema-overview)
- [Getting Started](#getting-started)
- [Scripts, Testing & CI](#scripts-testing--ci)
- [Contributing & License](#contributing--license)

---

## Core Features

- **Multi-Provider LLM Streaming:** Unified OpenAI-compatible streaming adapter (`src/app/api/lib/openai-adapter.ts`) routing across **Google Gemini**, **Groq**, and **NVIDIA NIM / DeepSeek** with thinking-stream parsing, tool-call handling, and provider affinity preservation.
- **Feature Modes:**
  - **Auto:** Preserves the selected model for everyday chat and selective tool use.
  - **Web Search:** Consolidated live web search via Tavily (`POST /api/tools/web-search`).
  - **Deep Research:** Multi-query search and targeted URL extraction (`POST /api/tools/web-fetch`) with cited synthesis.
  - **Thinking Mode:** Native reasoning support (with configurable thinking caps where supported) or structured `<reasoning_summary>` / `<final_answer>` summaries for non-native models.
  - **Model Council:** Multi-model collaboration using prompt refinement (GPT-OSS on Groq), independent drafting, peer review (Gemini & Nemotron), and final synthesis.
- **Multimodal & Document Workflows:** Image vision analysis (up to 3 files, configurable `fast`/`balanced`/`high` detail), PDF upload & text extraction (`pdf-parse`), and generated PDF/DOCX document downloads (`/api/download/[id]`).
- **Voice & Text-to-Speech (TTS):** Server-side Gemini TTS (`POST /api/tts`) with text sanitization, emotional beat resolution, token telemetry, and client-side L1/L2 IndexedDB caching (`src/lib/voice-cache.ts`).
- **Long-Term Memory & Projects:** Scoped `global` and `project` memories with category, confidence, importance, sensitivity checks, approval settings, JSON export/import, and per-project custom instructions.
- **QuartzWall Security Firewall:** Prompt-injection classification, capability firewall for tool calls, tool-result scanning, persistent event logging, and a live monitoring dashboard at `/quartzwall`.
- **Auth, Sessions & Integrations:** Email/password auth (`bcryptjs`), JWT access cookies (15 min) + rotating refresh tokens (7 days), SMTP password reset OTPs, active session management, **Google OAuth**, and **Spotify OAuth** with AES-256-GCM encrypted token storage.
- **Productivity & UI:** Pomodoro timer, resilient SSE streaming with reconnect/retry, network status banner, virtualized chat rendering (`react-virtuoso`), LaTeX math (KaTeX), syntax highlighting (`highlight.js`), and a Live2D/PixiJS animated avatar.

---

## Supported Models & Capabilities

Models are configured in `src/components/types.ts` and validated server-side in `src/app/api/lib/validation.ts`:

| Model ID | Provider | Vision | Thinking | Thinking Caps |
| --- | --- | :---: | :---: | --- |
| `openai/gpt-oss-120b` | Groq | — | — | — |
| `gemini-4-hydrogen` | Google | Yes | Yes | `minimal`*, `low` (default), `medium`, `high`, `xhigh` |
| `gemini-flash-lite-latest` | Google | Yes | — | — |
| `gemini-3.8-flash` | Google | Yes | Yes | Provider default |
| `gemini-3.5-flash` | Google | Yes | — | — |
| `nvidia/nemotron-3-ultra-550b-a55b` | NVIDIA NIM | — | Yes | `enable_thinking` + budget |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | NVIDIA NIM | Yes | Yes | `enable_thinking` + budget |
| `nvidia/llama-3.1-nemotron-70b-instruct` | NVIDIA NIM | — | Yes | `enable_thinking` + budget |
| `deepseek-ai/deepseek-v4-flash-0731` | NVIDIA NIM | Yes | Yes | `reasoning_effort` |

\* `gemini-4-hydrogen` clamps `minimal` to `low` server-side in `src/app/api/lib/gemini.ts` to match Google API constraints.  
\* In **Deep Research** mode, `src/app/api/lib/model-routing.ts` preserves `gemini-4-hydrogen` and `gemini-3.8-flash` and routes other models to `gemini-3.8-flash`.

---

## Architecture Design

### High-Level System Flow

```mermaid
flowchart LR
    Client["Next.js Client (React 19)\nChat UI · Voice Cache · Live2D"]
    MW["Route Handler Layer\nsrc/app/api/**/route.ts"]
    Auth["Auth & CSRF\nJWT + Rotating Refresh"]
    QW["QuartzWall\nInput & Tool Firewall"]
    RL["Rate Limit & Spend Guard\nTurso/libSQL atomic updates"]
    Orch["Chat Orchestrator\nHistory · Memory · Tools · SSE"]
    Adapter["OpenAI-Compatible Adapter\nStream Transform & Thinking Parser"]
    Providers["LLM Providers\nGoogle · Groq · NVIDIA NIM"]
    Tools["Tools\nTavily Search · Web Fetch · PDF · TTS"]
    DB[("Turso / libSQL\nEncrypted Content & Tokens")]

    Client -->|"HTTPS + X-Requested-With"| MW
    MW --> Auth
    Auth --> QW
    QW --> RL
    RL --> Orch
    Orch --> DB
    Orch --> Tools
    Orch --> Adapter
    Adapter --> Providers
    Providers -->|"SSE Tokens / Tool Calls"| Adapter
    Adapter -->|"Normalized SSE Events"| Client
```

### Model Council Pipeline

When `featureMode === "council"`, `POST /api/chat` executes a multi-stage collaborative workflow before streaming the final answer:

```mermaid
flowchart TD
    Prompt["User Prompt (text / PDF)"]
    Refine["Prompt Refiner\nGroq · openai/gpt-oss-120b"]
    DraftG["Independent Draft\nGoogle Gemini"]
    DraftN["Independent Draft\nNVIDIA Nemotron"]
    Review["Cross Peer Review\nGemini ↔ Nemotron"]
    Synth["Final Synthesis Stream\nSelected Council Model"]
    Out["Streamed Answer + Council Progress SSE"]

    Prompt --> Refine
    Refine --> DraftG
    Refine --> DraftN
    DraftG --> Review
    DraftN --> Review
    Review --> Synth
    Synth --> Out
```

### QuartzWall Security Pipeline

Every chat prompt and tool invocation passes through QuartzWall (`src/app/api/lib/quartzwall/`):

```mermaid
flowchart LR
    Input["User Input"] --> ScanIn["Classifier Scan\n(user_input)"]
    ScanIn -->|BLOCKED| Block["Log Event & Return\nSafe Refusal Stream"]
    ScanIn -->|SAFE / SUSPICIOUS| LLM["Model Turn / Tool Use"]
    LLM --> Firewall["Capability Firewall\n(tool policy check)"]
    Firewall -->|Allowed| Exec["Execute Tool\n(with URL/SSRF checks)"]
    Firewall -->|Blocked| BlockTool["Log Event & Deny Tool"]
    Exec --> ScanRes["Tool Result Scan\n(prompt injection check)"]
    ScanRes --> LLM
    ScanIn -.-> Log[("quartzwall_events")]
    Firewall -.-> Log
    ScanRes -.-> Log
```

### Auth & Refresh-Token Rotation

```mermaid
sequenceDiagram
    participant C as Client (auth-refresh.ts)
    participant A as API Route
    participant R as POST /api/auth/refresh
    participant DB as Turso (refresh_tokens + rotations)

    C->>A: Request with kaori_access cookie (15m TTL)
    A-->>C: 401 Unauthorized (expired)
    C->>R: Single-flight POST /api/auth/refresh (kaori_refresh, 7d TTL)
    R->>DB: Lookup hashed token + verify user
    R->>DB: Atomic batch: claim ledger row, insert new token, delete old, purge expired
    alt Winning request
        R-->>C: 200 Set-Cookie (new access + refresh)
        C->>A: Retry original request
        A-->>C: 200 OK / SSE Stream
    else Concurrent retry within 30s grace window
        R-->>C: 401 REFRESH_CONFLICT (cookies preserved)
        C->>A: Verify session via GET /api/auth/me
    else Replay after grace window expired
        R->>DB: Revoke all user sessions & ledger rows
        R-->>C: 401 (cookies cleared)
    end
```

---

## Tech Stack

| Layer | Technology |
| --- | --- |
| **Framework** | Next.js `16.4.6` (App Router, Turbopack) |
| **UI & State** | React `19.2.4`, TypeScript `5`, Tailwind CSS `4`, Framer Motion, Lucide Icons |
| **Rendering** | `react-markdown`, `remark-gfm`, `remark-math`, `rehype-raw`, `rehype-sanitize`, `rehype-highlight`, `katex`, `react-virtuoso` |
| **Avatar & Motion** | `pixi.js`, `pixi-live2d-display`, `@pixi/unsafe-eval` |
| **Database** | Turso / libSQL (`@tursodatabase/serverless` `1.4.1`) |
| **Auth & Crypto** | `jsonwebtoken`, `bcryptjs`, Node `crypto` (AES-256-GCM, HMAC-SHA256) |
| **Email** | `nodemailer` (SMTP OTP & password reset) |
| **Documents** | `pdf-parse`, `pdfmake`, `docx`, `jszip`, `marked` |
| **Networking & Logs** | `undici`, `pino`, `pino-pretty` |
| **Testing & Tooling** | Node test runner via `tsx --test` (auto-discovered `src/**/*.test.{ts,tsx}`, 305 tests), opt-in live Turso contract suite (`npm run test:live`), ESLint 9, TypeScript compiler |

---

## Project Structure

```text
├── db/
│   └── schema.sql                 # Full Turso/libSQL schema & indexes (v9)
├── scripts/
│   ├── backup-db.ts               # Legacy backup stub (use db:export or Turso CLI/dashboard)
│   ├── benchmark-quartzwall.ts    # QuartzWall latency/accuracy benchmark
│   ├── db-migrate.ts              # Versioned migration CLI (status, dry-run, apply, unlock)
│   ├── export-db.ts               # Read-only full Turso exporter (JSON + SQL + count check)
│   ├── migrate-json-to-sqlite.ts  # Legacy JSON-to-SQLite migration script
│   ├── patch-braces.js            # Postinstall patch
│   └── test-live-turso.ts         # Opt-in live Turso batch contract suite (test hosts only)
├── .github/workflows/
│   └── ci.yml                     # Node 24 CI pipeline (lint, tsc, test, audit, build)
└── src/
    ├── animation/                 # Live2D animation, expression, idle, and lip-sync controllers
    ├── app/
    │   ├── api/                   # App Router API handlers
    │   │   ├── auth/              # Login, signup, logout, me, refresh, reset, Google/Spotify OAuth
    │   │   ├── chat/              # Main SSE chat, tool loop, and Model Council endpoint
    │   │   ├── chats/             # Conversation CRUD & history
    │   │   ├── download/[id]/     # Generated document download
    │   │   ├── health/            # DB & migration health probe ({ status, migrations: { upToDate } })
    │   │   ├── lib/               # Server utilities (auth, providers, memory, quartzwall, tts, pdf, validation)
    │   │   │   ├── db/            # Lightweight client, query tracer, exporter, versioned migrations, domain repositories
    │   │   │   └── http/          # Shared ApiError, handleApiError, request IDs, AbortSignal helpers, withApiHandler
    │   │   ├── memories/          # Memory CRUD, export, and import
    │   │   ├── memory-settings/   # Per-user memory preferences
    │   │   ├── projects/          # Projects CRUD & instructions
    │   │   ├── quartzwall/        # Security events & stats endpoints
    │   │   ├── tools/             # web-search, web-fetch, image-proxy
    │   │   ├── tts/               # Gemini TTS endpoint
    │   │   └── user/              # Profile, Pro tier, sessions, and usage telemetry
    │   ├── quartzwall/            # QuartzWall dashboard UI
    │   ├── login/ signup/ forgot-password/ reset-password/
    │   └── layout.tsx, page.tsx, globals.css, hljs-theme.css
    ├── components/                # Chat UI, settings modal, projects workspace, markdown, model selector, Pomodoro
    ├── hooks/                     # Voice playback hook (`use-kaori-voice`) & network status hook
    └── lib/                       # Client API clients (`chat-api`, `workspace-api`), single-flight `auth-refresh`, IndexedDB voice cache, email service
```

---

## API Reference

| Group | Endpoints | Purpose |
| --- | --- | --- |
| **Auth** | `POST /api/auth/signup`, `login`, `logout`, `refresh`, `forgot-password`, `reset-password` · `GET /api/auth/me` | Session auth, token rotation, and password resets |
| **OAuth** | `GET /api/auth/google`, `google/callback`, `spotify`, `spotify/callback` | Signed-state OAuth linking & SSO |
| **Chat** | `POST /api/chat` | Streaming SSE chat, tool execution, vision, PDF, Model Council |
| **Conversations** | `GET/POST/DELETE /api/chats` · `GET/PATCH/DELETE /api/chats/[id]` | Thread listing, creation, rename/star, delete |
| **Projects** | `GET/POST /api/projects` · `GET/PATCH/DELETE /api/projects/[id]` | Project workspaces with custom instructions |
| **Memories** | `GET/POST /api/memories` · `PATCH/DELETE /api/memories/[id]` · `GET /api/memories/export` · `POST /api/memories/import` · `GET/PATCH /api/memory-settings` | Long-term memory management & settings |
| **Tools** | `POST /api/tools/web-search`, `web-fetch` · `GET /api/tools/image-proxy` | SSRF-guarded search, fetch, and image proxy |
| **Voice & Docs** | `POST /api/tts` · `GET /api/download/[id]` | Gemini TTS synthesis and PDF/DOCX downloads |
| **QuartzWall** | `GET /api/quartzwall/events`, `stats` | Security event stream & summary metrics |
| **User & Ops** | `GET/DELETE /api/user` · `POST /api/user/pro` · `GET/DELETE /api/user/sessions` · `GET /api/user/usage` · `GET /api/health` | Account, Pro status, sessions, usage metrics, DB + migration health check (`503` if pending/down) |

---

## Security & Reliability Controls

- **HTTP Security Headers (`next.config.ts`):** Strict CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, `COOP`/`CORP: same-origin`, `HSTS` (production), and `Cache-Control: private, no-store` on `/api/*`.
- **Encryption at Rest:** Message contents and stored OAuth tokens use **AES-256-GCM** (`src/app/api/lib/crypto.ts`); refresh tokens and password-reset OTPs are stored as **HMAC-SHA256** hashes.
- **CSRF, Session & OAuth Protection:** Mutating endpoints enforce `X-Requested-With: XMLHttpRequest` (`requireAjax`), cookies are `HttpOnly` + `SameSite=Lax` + `Secure` (prod), session lookup runs as a single narrow `users JOIN refresh_tokens` query with fail-closed `session_expires_at` validation and DB-error propagation (`500`, never `401`), refresh rotation is atomic with a 30s grace window (`refresh_token_rotations`) and unified single-flight client coordination (`src/lib/auth-refresh.ts`), and OAuth flows verify HMAC-signed state cookies using constant-time comparison.
- **API Reliability & Outbound Timeouts:** Shared HTTP error mapping (`src/app/api/lib/http/`), `x-goog-api-key` header auth (no `?key=` URL query strings), outbound request deadlines on OAuth/TTS/provider startup, and a 10m per-instance negative cache for missing custom TTS voices (`404` or explicit invalid voice/model `400`).
- **SSRF & Payload Hardening:** `web-fetch` and `image-proxy` validate targets against private/internal IPs and metadata hosts via `src/app/api/lib/url-safety.ts` (optional `ALLOWED_FETCH_HOSTS` allowlist). Request JSON bodies are byte-capped via `readJsonBodyWithLimit()`.
- **Rate Limiting & Spend Guard:** Persistent Turso-backed rate limiters (`auth`, `chat`, `heavy_chat`, `tool`, `password_reset`) and atomic daily USD spend reservation (`src/app/api/lib/spend-guard.ts`).

---

## Database Schema Overview

Defined in `db/schema.sql` (Turso/libSQL with foreign keys enabled):

- **Active core tables:** `users`, `refresh_tokens`, `refresh_token_rotations`, `password_reset_tokens`, `projects`, `conversations`, `messages`, `message_attachments`, `user_memories`, `memory_settings`, `memory_events`, `oauth_tokens`, `rate_limits`, `usage_events`, `quartzwall_events`, `documents`.
- **Migration tracking tables:** `schema_migrations`, `schema_migration_lock`.
- **Schema-reserved (planned) tables:** `scheduled_tasks`, `monitors`, `prompt_templates`, `study_sessions`, `tasks`, `snippets`.

> **Migrations:** Request-path `getDb()` (`src/app/api/lib/db/client.ts`) executes **no DDL and no filesystem reads**; it also retries single-statement read-only `SELECT` / `WITH ... SELECT` queries once on transient Turso HTTP errors (never writes or `RETURNING`). Ordered, checksum-verified migrations live under `src/app/api/lib/db/migrations/` (`001_baseline`, `002_refresh_grace_window`) and are run explicitly via `npm run db:migrate` after backing up with `npm run db:export`. `GET /api/health` checks pending migrations read-only (cached ~60s) and returns `503` if any are pending.

---

## Getting Started

### Prerequisites

- **Node.js 24+** (matching CI)
- **npm**
- A **Turso** libSQL database URL and auth token
- At least one configured AI provider API key (Google Gemini, Groq, or NVIDIA NIM)

### Installation

```bash
git clone <your-repo-url>
cd kaori-ai
npm install
```

### Environment Variables

Create a `.env.local` file in the repository root. Secrets (`JWT_SECRET`, `JWT_REFRESH_SECRET`, `ENCRYPTION_KEY`) must be strong random strings of at least 32 characters.

```env
# === DATABASE (Required) ===
TURSO_DATABASE_URL=libsql://your-database-your-org.turso.io
TURSO_AUTH_TOKEN=your-turso-auth-token

# === AUTH & CRYPTO (Required, min 32 chars each) ===
JWT_SECRET=replace-with-random-secret-at-least-32-chars
JWT_REFRESH_SECRET=replace-with-another-random-secret-32-chars
ENCRYPTION_KEY=replace-with-encryption-secret-32-chars
NEXT_PUBLIC_BASE_URL=http://localhost:3000
TRUSTED_PROXY_COUNT=1

# === AI PROVIDERS (Configure the ones you enable) ===
GOOGLE_GENERATIVE_AI_KEY=your_google_ai_key
GROQ_API_KEY=your_groq_key
NVIDIA_API_KEY=your_nvidia_key
# Optional dedicated NVIDIA keys
NVIDIA_API_KEY_NANO=
NVIDIA_API_KEY_ULTRA=
NVIDIA_DEEPSEEK_API_KEY=

# === WEB SEARCH & SSRF GUARD (Optional) ===
TAVILY_API_KEY=your_tavily_key
# Comma-separated allowlist (e.g. example.com,.github.com); empty allows public hosts only
ALLOWED_FETCH_HOSTS=

# === VOICE / TTS (Optional) ===
GEMINI_TTS_KEY=your_gemini_tts_key
GEMINI_TTS_MODEL=
KAORI_TTS_VOICE_ID=
TTS_COST_PER_1K_CHARS=0.002

# === OAUTH INTEGRATIONS (Optional) ===
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=http://localhost:3000/api/auth/google/callback
SPOTIFY_CLIENT_ID=
SPOTIFY_CLIENT_SECRET=
SPOTIFY_REDIRECT_URI=http://localhost:3000/api/auth/spotify/callback

# === EMAIL / PASSWORD RESET (Optional) ===
SMTP_HOST=
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=
SMTP_PASS=

# === SPEND GUARD (Optional) ===
DAILY_SPEND_LIMIT_USD=3.00
DAILY_PRO_SPEND_LIMIT_USD=30.00
CHAT_REQUEST_RESERVE_USD=0.10
```

### Run Locally

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser. Verify database connectivity at `GET /api/health`.

### Production Build

```bash
npm run build
npm run start
```

---

## Scripts, Testing & CI

| Command | Description |
| --- | --- |
| `npm run dev` | Start Next.js development server |
| `npm run build` | Create production build |
| `npm run start` | Serve production build |
| `npm run lint` | Run ESLint |
| `npm test` | Auto-discover and run all `src/**/*.test.{ts,tsx}` suites via `tsx --test` (`305` tests) |
| `npm run test:live` | Opt-in live Turso batch contract & integration suite (refuses non-`test` hostnames; excluded from CI) |
| `npm run db:status` | Read-only check of applied vs. pending versioned migrations (exits `2` when pending) |
| `npm run db:migrate` | Apply pending versioned migrations (supports `--dry-run`; requires hostname confirmation) |
| `npm run db:unlock` | Release a stuck `schema_migration_lock` (requires hostname confirmation) |
| `npm run db:export` | Read-only full export (`SELECT` only) to gitignored `backups/` (JSON + SQL + row-count verification) |
| `npm run migrate` | Run legacy JSON-to-SQLite migration (`scripts/migrate-json-to-sqlite.ts`) |
| `npm run backup` | Legacy stub printing a Turso dashboard/CLI reminder (use `npm run db:export` instead) |

Set `KAORI_QUERY_TRACE=1` locally to enable zero-overhead (when unset) per-request DB statement and wave tracing (`src/app/api/lib/db/query-trace.ts`).

### CI Pipeline (`.github/workflows/ci.yml`)

Triggered on pushes and pull requests to `master` using **Node.js 24**:

1. **Install & Cache:** `npm ci` with cached `node_modules`.
2. **Quality Gates (parallel):** ESLint (`npm run lint`), TypeScript (`npx tsc --noEmit`), Tests (`npm test`), and Security Audit (`npm audit --audit-level=high`).
3. **Auto-Fix (pushes to `master`):** Applies safe ESLint auto-fixes when lint fails.
4. **Production Build:** Runs `npm run build` and uploads `.next/` build artifacts.
5. **Notifications:** Sends email status summaries on pushes to `master`.

---

## Contributing & License

Contributions are welcome via Pull Request. Please ensure `npx tsc --noEmit`, `npm test`, and `npm run build` pass before submitting changes.

Licensed under the [MIT License](LICENSE).
