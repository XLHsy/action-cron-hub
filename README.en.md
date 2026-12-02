# action-cron-hub

**A zero-cost Cloudflare Worker butler for GitHub Actions cron jobs: timezone-aware `workflow_dispatch`, missed-run redelivery, failed-job auto-retry, N-in-1 Telegram digests, live `/logs` chat console, and 60-day inactivity keepalive.**

[简体中文](./README.md) | [English](./README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-100%25_Free_Tier-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)](./tsconfig.json)
[![Runtime Dependencies](https://img.shields.io/badge/Runtime_Deps-0-success)](./package.json)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/XLHsy/action-cron-hub)
[![Telegram Guide Bot](https://img.shields.io/badge/Telegram-Try_Onboarding_Bot_@actioncronbot-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)](https://t.me/actioncronbot)

> **Zero-CLI 3-Minute Setup**: Try [**`@actioncronbot`**](https://t.me/actioncronbot) for an interactive setup walkthrough, cron translator, and curated check-in catalog — or click **Deploy to Cloudflare** → open your deployed Worker URL and paste your `@BotFather` Bot Token → click the generated Telegram deep-link to claim ownership and auto-scan your GitHub repositories!

---

## Why `action-cron-hub`?

GitHub Actions `on: schedule` is notorious for **long delays during peak UTC hours (`00:xx UTC`), silent dropped runs, UTC-only cron math, and automatic workflow disablement after 60 days of repo inactivity**. Meanwhile, Cloudflare Workers' free tier limits native Cron Triggers to 5 schedules per account.

`action-cron-hub` solves all of them in a single zero-dependency Cloudflare Worker:

1. **Unlimited Timezone-Aware Schedules**: One `*/5 * * * *` heartbeat (`0.28%` of Cloudflare's free daily requests) drives unlimited 5-field cron schedules in `Asia/Shanghai`, `America/New_York`, `Europe/London`, or any IANA timezone via real-time `workflow_dispatch`.
2. **Closed-Loop Delivery & Auto-Retry**: Verifies that GitHub actually spawned a workflow run (automatically redelivering after 3 minutes if dropped) and triggers `rerun-failed-jobs` on transient failures.
3. **N-in-1 Consolidated Digest**: Waits until both 10-second fast jobs and 45-minute slow jobs in a batch complete, strips GitHub Runner setup/teardown noise from logs, and sends **one** clean Telegram summary (plus optional GitHub PAT expiry warnings).
4. **Interactive Telegram Console**: Run `/status`, `/run <id|all> [k=v]`, `/logs <id>` (handles GitHub's `302` Azure Blob SAS redirect safely within a `64 KB` streaming memory window), `/pause <id>`, `/resume <id>`, and `/keepalive` right from your phone.
5. **60-Day Inactivity Auto-Keepalive**: Weekly sweep detects workflows marked `disabled_inactivity` on public/forked repositories and automatically re-enables them via GitHub's official REST API.
6. **Zero Idle KV Writes**: Performs `0` KV writes on idle 5-minute ticks (`~1%` of free daily KV write quota).

---

## Quick Start (5 Minutes)

### 1. Create a Fine-Grained GitHub PAT
Go to **GitHub Settings → Developer settings → Personal access tokens → Fine-grained tokens**:
- Select your target repositories.
- Under **Repository permissions**, grant **`Actions: Read and write`** (`Metadata: Read-only` is selected automatically; no code write access needed).

### 2. Clone & Create Cloudflare KV
```bash
git clone https://github.com/XLHsy/action-cron-hub.git
cd action-cron-hub
npm install

npx wrangler login
npx wrangler kv namespace create STATE_KV
```
Copy the generated namespace `id` into [`wrangler.jsonc`](./wrangler.jsonc) (`kv_namespaces[0].id`).

### 3. Configure `jobs.config.json`
Edit [`jobs.config.json`](./jobs.config.json) with your repositories, workflow filenames, and local-timezone cron expressions (or upload a private JSON override to KV key `config:jobs` so your public fork stays clean).

### 4. Set Secrets & Deploy
```bash
npx wrangler secret put GITHUB_PAT
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_CHAT_ID
npx wrangler secret put TG_WEBHOOK_SECRET

npm run deploy
```

### 5. Register Telegram Webhook & Slash Menu
```bash
TG_BOT_TOKEN="your_bot_token" \
TG_WEBHOOK_SECRET="your_webhook_secret" \
WORKER_URL="https://action-cron-hub.<your-subdomain>.workers.dev" \
npm run register-webhook
```

---

## Telegram Commands

- `/status` — View live status, cron schedule, pause state, and latest run link for all jobs.
- `/run <id|all> [key=val ...]` — Trigger one or all workflows immediately with optional `workflow_dispatch` inputs.
- `/logs <id> [lines]` — Stream and display the last 20–50 lines of clean job output directly in Telegram.
- `/pause <id>` / `/resume <id>` — Pause or resume scheduled triggers in KV without redeploying.
- `/keepalive` — Check and re-enable any workflows disabled by GitHub's 60-day inactivity rule.

---

## Development

```bash
npm run cf-typegen
npm run typecheck
npm test
```

## License

[MIT](./LICENSE)
