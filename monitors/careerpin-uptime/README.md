# careerpin-uptime-monitor (WIC-3311)

External, platform-independent uptime alarm for `https://app.careerpin.app/api/health`.

A **separate** Cloudflare Worker (not the `jobtrail` prod Worker — isolation: a prod wedge
must not take the monitor down with it) on a 1-minute Cron. It replaces the retired
self-waking Paperclip agent heartbeat as the production alarm (WIC-3224).

## What it does

Each cron fire (`* * * * *`):

1. Takes **one** bounded `GET /api/health` sample (10s timeout).
2. Classifies it: a sample is **failing** on HTTP 000 (timeout), any 5xx/503, or a 200
   whose body is not `{"status":"ok"}`. A healthy 200 `ok` resets the counter.
3. Updates `consecutiveFailures` + an `incidentOpen` flag in Cloudflare KV.
4. Declares **CRITICAL** when `consecutiveFailures` first crosses `FAILURE_THRESHOLD`
   (default 4 ≈ 3 min). A self-healing 503 that recovers the next minute never reaches
   the threshold, so it never alerts.

On CRITICAL it sends **exactly one** alert — a Resend email to a real inbox **and** a
Paperclip `priority: critical` card (assigned to DevOps, body @-mentioning the CTO). On
return to healthy it sends **exactly one** recovery email. No per-fire spam.

Alignment: this monitor only alarms when the in-Worker `*/3` Hyperdrive auto-repair
(WIC-3082) does **not** recover a sustained wedge (e.g. the EMAXCONN pool-saturation
class).

## Layout

| file | role |
|---|---|
| `src/classify.ts` | pure single-sample classifier (`healthy` / `failing`) |
| `src/probe.ts` | one bounded HTTP probe → `Sample` (never throws; timeout = HTTP 000) |
| `src/monitor.ts` | state machine: sample → update KV → decide alerts (injected deps) |
| `src/alert.ts` | Resend email + Paperclip card sink |
| `src/index.ts` | Worker entry (`scheduled` + a non-secret `fetch` state debug endpoint) |
| `test/` | vitest: classifier unit + integration over a mock endpoint & fake KV |

## Config

Non-secret, in `wrangler.jsonc` `vars`: `HEALTH_URL`, `FAILURE_THRESHOLD`,
`PROBE_TIMEOUT_MS`, `ENV_LABEL`, `CRITICAL_MENTION_AGENT_ID`, `CRITICAL_ASSIGNEE_AGENT_ID`.

Secrets, via `wrangler secret put` (never committed — see `.dev.vars.example`):
`RESEND_API_KEY`, `ALERT_EMAIL_FROM`, `ALERT_EMAIL_TO`, and **one** card path —
`PAPERCLIP_WEBHOOK_URL` (+ optional `PAPERCLIP_WEBHOOK_TOKEN`) **preferred**, or the
`PAPERCLIP_API_URL` + `PAPERCLIP_COMPANY_ID` + `PAPERCLIP_API_KEY` fallback.

## Develop & test

```bash
cd monitors/careerpin-uptime
npm ci
npm run typecheck
npm test
```

## Deploy (board-approved only)

```bash
cd monitors/careerpin-uptime
# one-time: create the KV namespace and paste its id into wrangler.jsonc
wrangler kv namespace create MONITOR_STATE
# set each secret
wrangler secret put RESEND_API_KEY
wrangler secret put ALERT_EMAIL_FROM
wrangler secret put ALERT_EMAIL_TO
wrangler secret put PAPERCLIP_WEBHOOK_URL   # or the API-key trio
wrangler deploy
```

Standing up this Worker is a **deploy** → requires board approval per the deployment
governance directive. Do not `wrangler deploy` without it.
