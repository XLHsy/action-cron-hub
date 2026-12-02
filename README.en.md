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

> **3-Minute Zero-CLI Setup**: Try the public onboarding bot [**`@actioncronbot`**](https://t.me/actioncronbot) to browse curated actions, convert schedules into cron syntax, and follow the walkthrough — or click **Deploy to Cloudflare** above → open your deployed Worker URL and paste your `@BotFather` Bot Token → tap the generated Telegram deep-link to claim ownership and auto-scan your repositories.

---

## What Problems Does It Solve?

Running daily check-ins, backups, sync scripts, or health monitors on GitHub Actions typically runs into 6 recurring issues:

| Pain Point | Native GitHub `on: schedule` | Basic Trigger Script | **action-cron-hub** |
| :--- | :--- | :--- | :--- |
| **Peak-hour `00:xx UTC` delays & silent dropped runs** | ❌ Frequently delayed/dropped | ✅ Uses `workflow_dispatch` | ✅ **On-time `workflow_dispatch` delivery** |
| **Local timezones & Cloudflare's 5-cron free limit** | ❌ UTC only | ❌ Capped at 5 schedules | ✅ **1 heartbeat drives unlimited IANA timezone schedules** |
| **Dropped dispatches or transient network failures** | ❌ Silent failures | ❌ Fire-and-forget | ✅ **3-min missed-run redelivery + `rerun-failed-jobs` auto-retry** |
| **Notification spam across many repositories** | ❌ 1 message per repo | ❌ Stateless | ✅ **Waits for all fast & slow jobs → sends 1 clean N-in-1 digest** |
| **60-day inactivity workflow auto-disablement** | ❌ Silently paused | ❌ Unnoticed | ✅ **Weekly keepalive sweep re-enables workflows via REST API** |
| **Checking logs or rerunning jobs from mobile** | ❌ Clunky mobile web UI | ❌ No controls | ✅ **Interactive Telegram button console & built-in Web UI** |

---

## How It Works

```mermaid
flowchart LR
    CF["Cloudflare Cron<br/>(*/5 * * * *)"] --> Hub["action-cron-hub<br/>(Worker + KV State Machine)"]
    TG["Telegram Mobile<br/>(/panel /setup /logs)"] <-->|"Webhook (Constant-Time SHA-256 Auth)"| Hub
    Hub -->|"1. On-time workflow_dispatch"| GH["GitHub Actions<br/>(Unlimited Public/Private Repos)"]
    Hub -->|"2. Track · Redeliver · Auto-Retry"| GH
    Hub -->|"3. Stream Clean Logs & 60-Day Keepalive"| GH
    Hub -->|"4. Send Consolidated N-in-1 Digest"| TG
```

### 100% Within Cloudflare's Free Tier
- **Worker Invocations**: `*/5 * * * *` wakes up `288` times/day (`0.28%` of the 100,000/day free quota).
- **KV Writes**: Sliding-window deduplication performs **`0` KV writes on idle ticks** (`~5–15` writes/day total, `~1%` of the 1,000/day free quota).
- **Memory-Safe Log Streaming**: Safely follows GitHub's `302` Azure Blob SAS redirect without leaking auth headers and reads only the trailing `64 KB` ring buffer, stripping Runner/Git/pip boilerplate noise.

---

## Option 1: 3-Minute One-Click Deployment (No Local CLI)

1. **Create a Telegram Bot**: Message [@BotFather](https://t.me/BotFather) with `/newbot` and copy your `TG_BOT_TOKEN`.
2. **Deploy to Cloudflare**: Click the button below and sign in with GitHub & Cloudflare — Cloudflare automatically forks the repo, provisions `STATE_KV`, and deploys to `https://action-cron-hub.<your-subdomain>.workers.dev`:

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/XLHsy/action-cron-hub)

3. **Activate in 1 Click**: Open your deployed Worker URL in a browser, paste `TG_BOT_TOKEN`, and click **Activate**. The Worker verifies `getMe`, automatically registers the Telegram Webhook and `/` command menu, and generates a one-time claim link.
4. **Claim Ownership & Auto-Scan in Telegram**: Open the generated Telegram link and tap **Start**. Your numeric Chat ID is permanently bound as the sole owner (locking the bootstrap endpoint forever), and `/setup` opens immediately:
   - **Step 1**: Create a minimal-scope GitHub Fine-grained PAT (`Actions: Read and write` only) and paste it into the chat — it is immediately encrypted with **AES-256-GCM** into KV and **your plaintext chat message is auto-deleted**.
   - **Step 2**: Tap **Auto-Scan Repositories** to list your repos and `.github/workflows/*.yml` files, tap a repo, pick a time, and you're done.

---

## Option 2: CLI Deployment (Wrangler)

### 1. Create a Fine-Grained GitHub PAT
Go to **GitHub Settings → Developer settings → Personal access tokens → Fine-grained tokens**:
- **Repository access**: Choose target repositories (or All repositories).
- **Repository permissions**: Grant **`Actions: Read and write`** (`Metadata: Read-only` is added automatically; no code write permissions required).

### 2. Clone & Create Cloudflare KV
```bash
git clone https://github.com/XLHsy/action-cron-hub.git
cd action-cron-hub
npm install

npx wrangler login
npx wrangler kv namespace create STATE_KV
```
Put the generated namespace `id` into [`wrangler.jsonc`](./wrangler.jsonc) (`kv_namespaces[0].id`). Optionally set `vars.PAT_EXPIRES_AT` (e.g. `"2027-03-01"`) to receive digest warnings 14 days before expiration.

### 3. Configure `jobs.config.json`
Write schedules directly in your local IANA timezone:

```json
{
  "title": "📋 Daily GitHub Actions Digest",
  "timezone": "Asia/Shanghai",
  "jobs": [
    {
      "id": "db-backup",
      "name": "Daily Database Snapshot",
      "repo": "your-name/infra-backups",
      "workflow": "daily_backup.yml",
      "ref": "main",
      "cron": "30 8 * * *",
      "maxRetries": 1,
      "timeoutMinutes": 30,
      "keepAlive": true
    },
    {
      "id": "long-task",
      "name": "Long Data Sync",
      "repo": "your-name/data-sync",
      "workflow": "sync.yml",
      "cron": "30 8 * * *",
      "inputs": {
        "target_minutes": "45"
      },
      "timeoutMinutes": 75
    }
  ]
}
```

> [!TIP]
> **Zero boilerplate in target repos**: Managed workflows only need `on: workflow_dispatch:` and standard `print`/`echo` output. `action-cron-hub` strips GitHub Runner noise and aggregates all results into one Telegram digest.
>
> **Keep private repo names out of Git**: Adding jobs via Telegram `/setup` or the Web UI stores them in your private KV key `config:jobs`, which overrides `jobs.config.json`.

### 4. Set Secrets & Deploy
```bash
npx wrangler secret put GITHUB_PAT
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_CHAT_ID
npx wrangler secret put TG_WEBHOOK_SECRET
npx wrangler secret put TRIGGER_SECRET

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

## Option 3: Deploy with an AI Agent (Antigravity / Codex / Claude Code / Cursor)

This repository includes a machine-actionable [`AGENTS.md`](./AGENTS.md) runbook. Paste the following prompt into **Google Antigravity, OpenAI Codex, Claude Code, or Cursor**, and your agent will provision `STATE_KV`, deploy the Worker, register the webhook, and hand you the one-click Telegram claim link:

```text
Deploy https://github.com/XLHsy/action-cron-hub to my Cloudflare account. Read AGENTS.md in the repository root first and follow its automated setup steps to create STATE_KV, deploy the Worker, and guide me through claiming my Telegram bot.
```

---

## Everyday Usage & Configuration

### 1. Telegram Setup Wizard & Inline Control Panel
- `/setup`: Bind or rotate PAT (AES-256-GCM encrypted + auto-deleted message), auto-scan GitHub repos, switch default timezone, set PAT expiry reminder, or export/import JSON backup.
- `/panel` (or `/start`, `/status`): In-place inline keyboard dashboard to sync runs, build live N-in-1 digests, read cleaned tail logs, trigger single/all jobs, pause/resume schedules, or run 60-day keepalive checks.

### 2. AI Natural-Language Configuration
Send plain text directly in Telegram or in the Web UI AI bar (built-in zero-key parser included, with optional DeepSeek / Gemini / OpenAI / SiliconFlow API Key binding in `/setup`). Every change shows a confirmation preview card before applying.

### 3. Web Dashboard & Recommended Check-in Marketplace
Visit `/` on your Worker (or tap the button in `/panel` for auto-unlock) to manage jobs visually and browse curated GitHub Actions check-in/sync projects (`BiliBiliToolPro`, `Sitoi/dailycheckin`, `MihoyoBBSTools`, `Quark Auto Save`, `WeRead2Notion-Pro`, `Upptime`, and starter YAML templates).

### Commands Reference

| Command | Description | Example |
| :--- | :--- | :--- |
| `/panel` / `/status` | Open interactive inline button dashboard | `/panel` |
| `/setup` | Open guided setup wizard (PAT, repo scanner, timezone, JSON import/export) | `/setup` |
| `/ai <prompt>` | Plan config changes from natural language (plain text also works) | `/ai pause db-backup` |
| `/digest` | Pull latest runs across all repos into a live N-in-1 digest | `/digest` |
| `/explore` | Browse the curated Check-in Actions Marketplace in Telegram | `/explore` |
| `/run <id\|all> [k=v]` | Trigger one or all jobs with optional `workflow_dispatch` inputs | `/run long-task target_minutes=15` |
| `/logs <id> [lines]` | Fetch cleaned trailing logs (default 20, max 50 lines) | `/logs db-backup 30` |
| `/add` & `/remove` | Add or remove managed jobs dynamically in KV | `/add v2ex V2EX user/repo wf.yml` |
| `/pause` & `/resume` | Temporarily pause or resume a job's schedule | `/pause db-backup` |
| `/export` | Export current configuration as JSON | `/export` |
| `/keepalive` | Check and re-enable any workflows disabled by 60-day inactivity | `/keepalive` |

---

## `jobs.config.json` Reference

| Field | Type | Required | Default | Description |
| :--- | :--- | :---: | :---: | :--- |
| `id` | `string` | ✅ | - | Short slug (letters/digits/hyphens) used in `/run` & `/logs` |
| `name` | `string` | ✅ | - | Human-readable label shown in digests and panels |
| `repo` | `string` | ✅ | - | GitHub repository in `owner/repo` format |
| `workflow` | `string` | ✅ | - | Workflow filename under `.github/workflows/` or numeric ID |
| `cron` | `string` | ✅ | - | Standard 5-field cron (`min hour dom month dow`) |
| `timezone` | `string` | ❌ | Global `timezone` | Per-job IANA timezone override (e.g. `America/New_York`) |
| `ref` | `string` | ❌ | `"main"` | Git branch or tag to dispatch on |
| `inputs` | `Record<string, string>` | ❌ | - | Default `workflow_dispatch` inputs |
| `maxRetries` | `number` | ❌ | `1` | Automatic `rerun-failed-jobs` retries on failure/timeout |
| `timeoutMinutes` | `number` | ❌ | `75` | Max minutes to wait for batch completion |
| `keepAlive` | `boolean` | ❌ | `true` | Include in weekly 60-day inactivity auto-enable sweep |
| `extractRegex` | `string` | ❌ | - | Optional regex to filter key summary lines in digests |
| `enabled` | `boolean` | ❌ | `true` | Static toggle (`false` skips scheduled and `all` runs) |

---

## Optional: Public Onboarding Concierge Mode (`BOT_MODE=guide`)

Deploy a separate stateless Worker (no KV binding or cron trigger needed) with:
- Vars: `BOT_MODE = "guide"`, `PUBLIC_REPO_URL = "https://github.com/XLHsy/action-cron-hub"`
- Secrets: `TG_BOT_TOKEN`, `TG_WEBHOOK_SECRET`
- Register menu:
  ```bash
  BOT_MODE=guide TG_BOT_TOKEN="..." TG_WEBHOOK_SECRET="..." WORKER_URL="..." npm run register-webhook
  ```
Visitors get an interactive 3-step deployment walkthrough, live Worker URL health checks, a natural-language cron translator, the curated actions catalog, and automatic deletion if anyone accidentally pastes a secret.

---

## Local Development & Testing

```bash
npm run cf-typegen   # Regenerate Worker types from wrangler.jsonc
npm run typecheck    # Strict TypeScript check
npm test             # Run Vitest suite
npm run dev          # Start local Wrangler dev server
```

## License

[MIT](./LICENSE)
