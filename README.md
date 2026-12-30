# AI Pull Request Reviewer

A production-grade GitHub App that automatically reviews pull request diffs using an OpenAI-compatible LLM (Google Gemini primary with Groq fallback), posts a summary and inline diff comments, and provides an authenticated web dashboard for managing repositories and inspecting review runs.

---

## Architecture

One TypeScript codebase and one Docker image run in `RUN_MODE=api|worker|all`:

```mermaid
flowchart LR
  User["Browser (React Dashboard)"] -->|"HTTP + Signed Cookie"| API["Fastify API (http/)"]
  GitHub["GitHub Webhooks"] -->|"POST /webhooks/github (HMAC)"| API
  API -->|"1 TX: Delivery + Review + Quota + Outbox"| PG[("PostgreSQL (Prisma 7)")]
  API -->|"OAuth Sessions & Scoped Queries"| PG

  Outbox["Outbox Publisher (worker/outbox.ts)"] -->|"FOR UPDATE SKIP LOCKED"| PG
  Outbox -->|"Publish + Confirm"| RMQ["RabbitMQ (reviews.main)"]

  RMQ -->|"Manual Ack + Prefetch 1"| Consumer["Review Consumer (worker/consumer.ts)"]
  Consumer -->|"Atomic Lease Claim + Heartbeat"| PG
  Consumer --> ReviewSvc["Review Service (services/review.ts)"]
  ReviewSvc -->|"Fetch Diff & Post Review"| GHAPI["GitHub REST API"]
  ReviewSvc -->|"Primary: Gemini / Fallback: Groq"| LLM["OpenAI-Compatible LLM"]
  Consumer -->|"Best-effort after DB FAILED"| DLQ["RabbitMQ (reviews.dlq)"]
  Recovery["Lease Recovery (worker/recovery.ts)"] -->|"Reclaim Expired Leases"| PG
```

### Reliability Highlights

- **Transactional Outbox:** Webhook deliveries, daily quota increments, review rows, and outbox events commit in a single PostgreSQL transaction. `OutboxPublisher` claims due events with `FOR UPDATE SKIP LOCKED`, publishes with RabbitMQ confirms, and marks `PUBLISHED` only after confirmation.
- **Atomic Leases & Version Fencing:** Workers claim `QUEUED` / `RETRY_WAIT` jobs atomically, renew leases via heartbeats, and guard every state update with `(lockedBy, leaseVersion)` so stale workers cannot overwrite reclaimed jobs.
- **PostgreSQL-Scheduled Retries:** Retryable failures transition `PROCESSING -> RETRY_WAIT` and insert a delayed `OutboxEvent` in one transaction (`NOW()`-relative), avoiding split retry state.
- **Idempotent GitHub Posting:** Checks paginated existing bot reviews for a deterministic hidden marker (`<!-- ai-pr-reviewer:id=...:sha=... -->`) before creating a new review and persists `githubReviewId` immediately.
- **Server-Side Auth & Isolation:** GitHub OAuth tokens are encrypted at rest with AES-256-GCM (HKDF-derived key), cookies hold only an opaque signed session ID, state-changing routes verify CSRF + origin, and installation permissions are revalidated against GitHub.

---

## Local Setup

### Prerequisites

- **Docker Desktop** (for PostgreSQL 17 and RabbitMQ 4, plus optional containerized app)
- **Node.js 26 LTS** (24+ works locally; Docker & CI target Node 26)

### 1. Clone and configure `.env`

```powershell
git clone <your-repo-url>
cd ai-pr-reviewer
Copy-Item .env.example .env
```

Fill in `.env` (see [GitHub App Setup](#github-app-setup) and [Environment Variables](#environment-variables)). For quick secret generation in PowerShell:

```powershell
-join ((48..57 + 97..102) | Get-Random -Count 48 | ForEach-Object { [char]$_ })
```

### 2. Start PostgreSQL, RabbitMQ, and the App

```powershell
docker compose up -d --build
```

Apply database migrations against the local Postgres container:

```powershell
npm install
npx prisma migrate deploy
```

Check health:

```powershell
Invoke-RestMethod http://localhost:3000/health
```

Expected response: `status: "up"`, with `postgres: "up"` and `rabbitmq: "up"`.

### 3. Run in Local Dev Mode (Optional, hot reload)

If you want to run the backend and Vite frontend outside the `app` container while keeping `postgres` and `rabbitmq` in Docker:

```powershell
docker compose up -d postgres rabbitmq
npm run dev
```

And for frontend hot reload in a second terminal:

```powershell
cd web
npm install
npm run dev
```

### 4. Run Tests & Evaluation

```powershell
# Lint, formatting, typecheck, and build
npm run lint
npm run format:check
npm run typecheck
npm run build

# Unit + Postgres/RabbitMQ integration tests
npm test

# Offline mock eval (no API keys required)
npm run eval:mock

# Live LLM eval over saved fixtures in eval/fixtures/ (uses .env LLM keys)
npm run eval
```

---

## GitHub App Setup

1. Open **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App** (`https://github.com/settings/apps/new`).
2. Configure:
   - **Homepage URL:** `http://localhost:3000` (or your Render `https://...` URL)
   - **Callback URL:** `<APP_BASE_URL>/auth/github/callback`
   - **Webhook URL:** `<APP_BASE_URL>/webhooks/github` (for local PR testing, expose port `3000` using `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`)
   - **Webhook secret:** random string matching `GITHUB_WEBHOOK_SECRET`
3. **Minimal Repository Permissions:**
   - **Metadata:** `Read-only`
   - **Pull requests:** `Read and write`
4. **Subscribe to Events:**
   - `Pull request`
   - `Installation`
   - `Installation repositories`
5. Create the app, then copy:
   - **App ID** → `GITHUB_APP_ID`
   - **Client ID** → `GITHUB_CLIENT_ID`
   - **Generate a new client secret** → `GITHUB_CLIENT_SECRET`
   - **Generate a private key** (`.pem` file) → format as single-line `\n`-escaped string for `GITHUB_PRIVATE_KEY`:
     ```powershell
     $pem = (Get-Content "$HOME\Downloads\*.private-key.pem" -Raw).Trim() -replace "`r?`n", '\n'
     "GITHUB_PRIVATE_KEY=`"$pem`""
     ```
6. Click **Install App** on your GitHub App page and install it onto the target repositories.
7. Open `<APP_BASE_URL>`, click **Sign in with GitHub**, and enable automatic reviews for the desired repositories (new repositories default to disabled).

---

## Environment Variables

All environment variables are loaded and validated once in [env.ts](file:///C:/Users/HP/Desktop/projects/ai-pr-reviewer/src/config/env.ts).

| Variable                  | Required / Default                         | Description                                                                                             |
| ------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                | `development`                              | `development`, `test`, or `production`                                                                  |
| `PORT`                    | `3000`                                     | HTTP listen port                                                                                        |
| `APP_BASE_URL`            | Required (URL)                             | Public base URL for OAuth callbacks, cookies, and origin checks                                         |
| `RUN_MODE`                | `all`                                      | `api`, `worker`, or `all`                                                                               |
| `LOG_LEVEL`               | `info`                                     | Pino level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`)                               |
| `DATABASE_URL`            | Required (`postgres://` / `postgresql://`) | PostgreSQL connection string                                                                            |
| `RABBITMQ_URL`            | Required (`amqp://` / `amqps://`)          | RabbitMQ AMQP connection string                                                                         |
| `GITHUB_APP_ID`           | Required                                   | Numeric GitHub App ID                                                                                   |
| `GITHUB_PRIVATE_KEY`      | Required                                   | GitHub App RSA private key (PEM, `\n`-escaped supported)                                                |
| `GITHUB_WEBHOOK_SECRET`   | Required (min 16 chars)                    | GitHub webhook HMAC secret                                                                              |
| `GITHUB_CLIENT_ID`        | Required                                   | GitHub App OAuth Client ID                                                                              |
| `GITHUB_CLIENT_SECRET`    | Required                                   | GitHub App OAuth Client Secret                                                                          |
| `SESSION_SECRET`          | Required (min 32 chars)                    | Master secret for HKDF-derived session encryption & cookie signing keys                                 |
| `SESSION_TTL_HOURS`       | `24`                                       | Dashboard session lifetime in hours                                                                     |
| `LLM_PRIMARY_BASE_URL`    | Required (URL)                             | Primary OpenAI-compatible base URL (Gemini: `https://generativelanguage.googleapis.com/v1beta/openai/`) |
| `LLM_PRIMARY_API_KEY`     | Required                                   | Primary LLM API key                                                                                     |
| `LLM_PRIMARY_MODEL`       | Required                                   | Primary model ID (default: `gemini-3.5-flash-lite`)                                                     |
| `LLM_FALLBACK_BASE_URL`   | Required (URL)                             | Fallback OpenAI-compatible base URL (Groq: `https://api.groq.com/openai/v1`)                            |
| `LLM_FALLBACK_API_KEY`    | Required                                   | Fallback LLM API key                                                                                    |
| `LLM_FALLBACK_MODEL`      | Required                                   | Fallback model ID (default: `openai/gpt-oss-20b`)                                                       |
| `LLM_TIMEOUT_MS`          | `30000`                                    | Per-request LLM timeout in ms                                                                           |
| `MAX_DIFF_CHARS`          | `60000`                                    | Max total diff characters sent per PR                                                                   |
| `MAX_DIFF_TOKENS`         | `12000`                                    | Max estimated diff tokens sent per PR                                                                   |
| `MAX_FILES_PER_PR`        | `30`                                       | Max files reviewed per PR                                                                               |
| `MAX_JOB_ATTEMPTS`        | `5`                                        | Max worker attempts before marking `FAILED`                                                             |
| `MAX_REVIEWS_PER_DAY`     | `100`                                      | Global daily PR review cap (UTC day)                                                                    |
| `LEASE_DURATION_MS`       | `180000`                                   | Worker processing lease duration in ms                                                                  |
| `OUTBOX_POLL_INTERVAL_MS` | `2000`                                     | Outbox polling interval in ms                                                                           |
| `RECOVERY_INTERVAL_MS`    | `30000`                                    | Expired-lease recovery scan interval in ms                                                              |
| `MAX_OUTBOX_ATTEMPTS`     | `10`                                       | Max broker publish attempts before marking outbox + review `FAILED`                                     |
| `OUTBOX_RETENTION_DAYS`   | `7`                                        | Retention days before purging `PUBLISHED` outbox rows                                                   |

---

## Deployment Guide (Render + Neon + CloudAMQP)

### 1. Database on Neon

1. Create a PostgreSQL project on [Neon](https://neon.tech/).
2. Copy the pooled connection string (`postgresql://user:pass@ep-...neon.tech/neondb?sslmode=require`) for `DATABASE_URL`.
3. Run migrations against Neon from your machine (or CI):
   ```powershell
   $env:DATABASE_URL="postgresql://...?sslmode=require"
   npx prisma migrate deploy
   ```

### 2. Queue on CloudAMQP

1. Create a free Little Lemur instance on [CloudAMQP](https://www.cloudamqp.com/).
2. Copy the `amqps://...` URL for `RABBITMQ_URL`.

### 3. App on Render

1. Create a new **Web Service** on [Render](https://render.com/) connected to your GitHub repository.
2. Select **Docker** as the runtime (uses the root `Dockerfile`, which compiles the backend + Prisma client + React dashboard).
3. Configure:
   - **Health Check Path:** `/health`
   - **Environment Variables:** add all variables from `.env.example` with `NODE_ENV=production`, `RUN_MODE=all`, `APP_BASE_URL=https://<your-service>.onrender.com`, your Neon `DATABASE_URL`, CloudAMQP `RABBITMQ_URL`, and GitHub/LLM secrets.
4. Update your GitHub App's **Webhook URL** (`https://<your-service>.onrender.com/webhooks/github`) and **Callback URL** (`https://<your-service>.onrender.com/auth/github/callback`).

---

## Troubleshooting

- **`Sign in with GitHub` shows a GitHub 404 page:** `GITHUB_CLIENT_ID` in `.env` is still a placeholder or doesn't match your GitHub App. Update `.env` and recreate the container (`docker compose up -d`).
- **`401 Invalid GitHub webhook signature`:** Ensure `GITHUB_WEBHOOK_SECRET` in `.env` matches the GitHub App webhook secret and no proxy modifies the request body.
- **`GET /health` returns `503`:** Check `services.postgres` and `services.rabbitmq` in the JSON response and verify `DATABASE_URL` / `RABBITMQ_URL` (including `sslmode=require` for Neon and `amqps://` for CloudAMQP).
- **PR opened but no review created:** Confirm the repository is enabled in the dashboard (`reviewsEnabled = true`), check if `MAX_REVIEWS_PER_DAY` was reached (`SKIPPED` in Reviews), and verify your GitHub App webhook deliveries page shows `202` responses.
- **`FAILED` reviews in dashboard:** Open the review detail page to view the exact `error`, fix the underlying issue (e.g., API key/quota), and click **Retry Review**.

---

## Known Limitations

1. **No strict exactly-once guarantee on GitHub API:** GitHub's REST API does not support idempotency keys when creating PR reviews. While DB lease fencing and paginated deterministic marker checks (`<!-- ai-pr-reviewer:id=... -->`) prevent duplicate posts across almost all crash scenarios, a process crash in the narrow window after GitHub commits the HTTP POST and before the worker inspects or persists the response cannot be 100% prevented by GitHub itself.
2. **Heuristic token estimation:** Diff token budgets (`MAX_DIFF_TOKENS`) use a `chars / 3.5` estimate rather than model-specific tokenizers.
3. **Global daily quota resets at 00:00 UTC:** `MAX_REVIEWS_PER_DAY` is tracked per UTC calendar date globally across the app.
4. **Free-tier single-instance mode (`RUN_MODE=all`):** Running API + worker in one container fits free hosting; under heavier traffic, deploy separate `RUN_MODE=api` and `RUN_MODE=worker` services pointing to the same Postgres and RabbitMQ.
