# action-cron-hub

**A zero-cost Cloudflare Worker scheduler and control hub for GitHub Actions cron jobs: timezone-aware `workflow_dispatch`, missed-run redelivery, failed-job auto-retry, N-in-1 Telegram digests, AI natural-language configuration, 60-day keepalive, and a curated Check-in Actions Marketplace.**

[简体中文](./README.md) | [English](./README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-100%25_Free_Tier-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)](./tsconfig.json)
[![Runtime Dependencies](https://img.shields.io/badge/Runtime_Deps-0-success)](./package.json)

<p align="left">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/XLHsy/action-cron-hub">
    <img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" />
  </a>
  &nbsp;
  <a href="https://t.me/actioncronbot">
    <img src="https://img.shields.io/badge/Telegram-Try_Onboarding_Bot_@actioncronbot-26A5E4?style=for-the-badge&logo=telegram&logoColor=white" alt="Telegram Guide Bot" />
  </a>
</p>

---

## Quick Start (Pick One — Zero CLI Required)

### 🚀 Option 1: Hand Off to an AI Agent (Fastest)
This repository ships with [`AGENTS.md`](./AGENTS.md). Copy and paste this prompt into **Google Antigravity, OpenAI Codex, Claude Code, or Cursor** — your agent will create `STATE_KV`, deploy the Worker, scan your repositories, and give you a ready-to-use link:

```text
Deploy https://github.com/XLHsy/action-cron-hub to my Cloudflare account. Read AGENTS.md in the repository root first, create STATE_KV, deploy the Worker, and help me batch-import my GitHub Actions repositories and bind Telegram.
```

### ⚡ Option 2: 3-Step Browser Setup (No Local Tools)
1. **Deploy**: Click **Deploy to Cloudflare** above (automatically clones the repo and provisions `STATE_KV`).
2. **Activate on One Page**: Open your deployed `workers.dev` URL and paste your **GitHub Fine-grained PAT** (`Actions: Read and write` only) plus an optional `@BotFather` **Telegram Bot Token** (or leave Telegram blank to use pure Web mode first and bind Telegram anytime later).
3. **Batch Import with Checkboxes**: All `.github/workflows/*.yml` repositories under your GitHub account are scanned automatically — click **Batch Import Selected** once to add all of them at once.

> 💬 **Telegram Concierge & Mobile Entry**: Open [**`@actioncronbot`**](https://t.me/actioncronbot) anytime for an interactive walkthrough, curated actions browser, Worker health checker, and natural-language-to-cron converter. Inside your own bot, `/setup` also supports **1-tap batch import** for all unmanaged repositories.

<details>
<summary><b>🛠️ Option 3: Manual CLI Deployment (Wrangler CLI — click to expand)</b></summary>

```bash
git clone https://github.com/XLHsy/action-cron-hub.git
cd action-cron-hub
npm install

npx wrangler login
npx wrangler kv namespace create STATE_KV
# Paste the generated namespace id into wrangler.jsonc (kv_namespaces[0].id)

npx wrangler secret put GITHUB_PAT
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_CHAT_ID
npx wrangler secret put TG_WEBHOOK_SECRET
npx wrangler secret put TRIGGER_SECRET
npm run deploy

TG_BOT_TOKEN="..." TG_WEBHOOK_SECRET="..." WORKER_URL="https://action-cron-hub.<sub-domain>.workers.dev" npm run register-webhook
```

</details>

---

## What Problems Does It Solve?

| Pain Point | Native GitHub `on: schedule` | Basic Trigger Script | **action-cron-hub** |
| :--- | :--- | :--- | :--- |
| **Peak-hour `00:xx UTC` delays & silent dropped runs** | ❌ Frequently delayed/dropped | ✅ Uses `workflow_dispatch` | ✅ **On-time `workflow_dispatch` delivery** |
| **Local timezones & Cloudflare's 5-cron free limit** | ❌ UTC only | ❌ Capped at 5 schedules | ✅ **1 heartbeat drives unlimited IANA timezone schedules** |
| **Dropped dispatches or transient network failures** | ❌ Silent failures | ❌ Fire-and-forget | ✅ **3-min missed-run redelivery + `rerun-failed-jobs` auto-retry** |
| **Notification spam across many repositories** | ❌ 1 message per repo | ❌ Stateless | ✅ **Waits for all fast & slow jobs → sends 1 clean N-in-1 digest** |
| **60-day inactivity workflow auto-disablement** | ❌ Silently paused | ❌ Unnoticed | ✅ **Weekly keepalive sweep re-enables workflows via REST API** |
| **Checking logs or rerunning jobs from mobile** | ❌ Clunky mobile web UI | ❌ No controls | ✅ **Interactive Telegram button console & built-in Web UI** |

---

## Architecture & Free-Tier Footprint

```mermaid
flowchart LR
    CF["Cloudflare Cron<br/>(*/5 * * * *)"] --> Hub["action-cron-hub<br/>(Worker + KV State Machine)"]
    TG["Telegram / Web Console<br/>(/panel · /setup · AI Config)"] <-->|"Webhook / Bearer Auth"| Hub
    Hub -->|"1. On-time workflow_dispatch"| GH["GitHub Actions<br/>(Unlimited Public/Private Repos)"]
    Hub -->|"2. Track · Redeliver · Auto-Retry"| GH
    Hub -->|"3. Stream Clean Logs & 60-Day Keepalive"| GH
    Hub -->|"4. Send Consolidated N-in-1 Digest"| TG
```

- **Worker Invocations**: `288` ticks/day (`0.28%` of Cloudflare's 100,000/day free quota).
- **KV Writes**: **`0` KV writes on idle ticks** (`~5–15` writes/day total, `~1%` of the 1,000/day free quota).
- **Zero Push Boilerplate**: Target workflows only need `on: workflow_dispatch:` and standard `print`/`echo` output.

---

## Everyday Management

1. **Web Console & Check-in Marketplace (`/`)**: Checkbox batch repo scanner, natural-language AI bar, single/all job trigger, cleaned log viewer, live digest preview, Telegram bot binder, and curated GitHub Actions templates.
2. **AI Natural-Language Configuration**: Type plain text in Telegram or the Web UI (e.g. `move db-backup to 9:15am on weekdays` or `pause db-backup`). Includes a built-in zero-key parser plus optional DeepSeek / Gemini / OpenAI / SiliconFlow LLM support, always gated by a confirmation preview card.
3. **Telegram Inline Panel (`/panel`, `/setup`, `/digest`, `/explore`, `/run`, `/logs`, `/pause`, `/resume`, `/keepalive`)**: Full mobile operations without opening desktop GitHub pages.

<details>
<summary><b>📄 <code>jobs.config.json</code> Schema, Public Guide Bot Mode (<code>BOT_MODE=guide</code>) & Local Testing</b></summary>

### `jobs.config.json` Fields
- Required per job: `id`, `name`, `repo` (`owner/repo`), `workflow` (`daily.yml`), `cron` (5-field).
- Optional per job: `timezone`, `ref` (`"main"`), `inputs`, `maxRetries` (`1`), `timeoutMinutes` (`75`), `keepAlive` (`true`), `extractRegex`, `enabled` (`true`).

### Public Guide Bot Mode (`BOT_MODE=guide`)
Deploy a stateless Worker (no KV or cron needed) with `BOT_MODE="guide"`, `PUBLIC_REPO_URL`, `TG_BOT_TOKEN`, and `TG_WEBHOOK_SECRET`, then run `BOT_MODE=guide ... npm run register-webhook`.

### Local Development
```bash
npm run cf-typegen && npm run typecheck && npm test
```

</details>

## License

[MIT](./LICENSE)
