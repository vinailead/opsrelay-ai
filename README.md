# OpsRelay AI — Multi-API Claude Triage Bot & Workflow Engine

**OpsRelay AI** is an autonomous engineering and support triage product powered by **Claude AI (Anthropic SDK + Tool Use)** that orchestrates **multiple live external APIs** through a resilient, asynchronous workflow engine with bot webhook integrations (Slack, Discord, generic HMAC-signed webhooks, and an interactive Web Console).

---

## Use Case

When an engineer, support agent, or alerting webhook reports an issue (for example: *"Checkout is throwing 502 errors on `express@4.17.1` — check Cloudflare & GitHub status, audit CVEs, and check `expressjs/express` issues"*), **OpsRelay AI**:

1. **Acknowledges immediately** (`202 Accepted` / fast Slack `200 OK`), deduplicates via idempotency keys, and enqueues an asynchronous workflow job.
2. **Orchestrates live external APIs via Claude Tool Use** across 4 real integrations:
   - **Cloud Vendor Status API (Statuspage.io v2):** GitHub, Cloudflare, Vercel, npm, Atlassian live incidents & degraded components.
   - **GitHub REST API:** Repository health, latest releases, issue search, and guarded dry-run/live triage issue creation.
   - **OSV.dev Vulnerability API:** Live CVE/GHSA lookup by package ecosystem (`npm`, `PyPI`, `Go`, `Maven`, etc.) and version.
   - **Package Registry API (npm & PyPI):** Latest stable version, deprecation checks, and outdated version gaps.
3. **Returns a structured, evidence-backed triage report** (Severity `P0–P3`, headline, root-cause hypothesis, recommended actions, cited evidence, and formatted bot reply) and dispatches automated responses back to **Slack**, **Discord**, or **HMAC-signed webhooks**.
4. **Streams real-time execution steps** via Server-Sent Events (SSE) to the built-in Web Dashboard, including per-provider circuit breaker health and latency telemetry.

---

## Architecture

```text
[Web Console / Slack / Discord / Signed Webhooks]
                      │
                      ▼
       [Express API Gateway + Rate Limiter]
       • Zod validation & HMAC-SHA256 verification
       • Idempotency deduplication (SQLite)
                      │
                      ▼
       [Async Workflow Engine & Worker Pool]
       • Queued → Running → Retrying → Completed / Failed
       • Step audit trail & SSE live broadcasting
                      │
                      ▼
        [Claude AI Tool-Use Orchestrator]
        • Official @anthropic-ai/sdk loop (with iteration cap)
        • Auto-fallback Simulated Orchestrator (still runs live APIs!)
                      │
        ┌─────────────┼─────────────┬────────────────┐
        ▼             ▼             ▼                ▼
  [Statuspage]   [GitHub API]   [OSV.dev]    [npm / PyPI API]
     (All wrapped in ResilientHttpClient: timeouts, backoff retries,
              TTL response cache, & per-provider circuit breakers)
                      │
                      ▼
      [Outbound Bot / Webhook Dispatcher]
      • Slack Block Kit, Discord Embeds, or HMAC-signed JSON
```

---

## Quick Start

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment (optional)

```bash
cp .env.example .env
```

- Set `ANTHROPIC_API_KEY` to enable **Live Claude Tool Use** (`claude-sonnet-4-5` by default).
- Leave `ANTHROPIC_API_KEY` empty to run in **Simulated Orchestrator Mode** — it still calls the **real live external APIs** (Statuspage, GitHub, OSV.dev, npm/PyPI) so you can test the entire product immediately, or enter an Anthropic API key later directly in the Web UI's **Claude Settings** modal.

### 3. Run the server

```bash
npm run dev
```

Open [http://localhost:3080](http://localhost:3080) to use the **OpsRelay AI Dashboard**.

### 4. Typecheck, Build, and Test

```bash
npm run typecheck
npm run build
npm test
```

---

## Key API & Webhook Endpoints

| Method | Endpoint | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/v1/health` | Service status, Claude mode, queue depth, stats, and circuit breaker metrics |
| `POST` | `/api/v1/triage` | Enqueue an async triage workflow (`?wait=true` for sync response; supports `Idempotency-Key`) |
| `GET` | `/api/v1/workflows` | List recent workflow runs |
| `GET` | `/api/v1/workflows/:id` | Retrieve full workflow report and step-by-step audit trace |
| `POST` | `/api/v1/workflows/:id/retry` | Manually replay a completed or failed workflow |
| `GET` | `/api/v1/events` | Real-time SSE stream of workflow & tool-call events |
| `POST` | `/webhooks/slack` | Slack Events API (`url_verification`, `app_mention`) & Slash Command receiver with `X-Slack-Signature` check |
| `POST` | `/webhooks/generic` | Generic HMAC-SHA256 verified webhook (`X-OpsRelay-Signature`) for Discord/PagerDuty/custom bots |

### Example `curl` Request

```bash
curl -s -X POST "http://localhost:3080/api/v1/triage?wait=true" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: inc-checkout-502" \
  -d '{
    "message": "Checkout is seeing 502 errors on express@4.17.1. Check Cloudflare and GitHub status, and inspect expressjs/express issues.",
    "channel": "api"
  }' | jq .
```

---

## Deployment

A multi-stage `Dockerfile` is included for Cloud Run, ECS, Fly.io, or Railway:

```bash
docker build -t opsrelay-ai .
docker run -p 3080:3080 --env-file .env opsrelay-ai
```

## Restart behavior

Run **one OpsRelay server process per SQLite file**. The worker pool within
that process supports concurrent workflows. The server restores queued work
and computes the remaining retry delay from the persisted attempt and update
time. An atomic SQLite claim rejects stale attempts.

On restart, an interrupted running attempt is marked failed for manual review.
Check the audit trail and downstream delivery state before retrying. Generic
webhooks receive the workflow ID as an Idempotency-Key header. Receivers must
honor that key for deduplication. Delivery across a crash is not exactly-once.
