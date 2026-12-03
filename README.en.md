# action-cron-hub

[简体中文](./README.md) | [English](./README.en.md)

GitHub scheduled workflows run late or get dropped. Public repos with no activity for 60 days get disabled altogether.

This Worker calls `workflow_dispatch` on time, bypassing the `schedule` queue.
Once the repositories you're watching finish, you get a single Telegram message: how many succeeded, which ones failed, and a button to rerun the failed ones.

Built for people who already have workflows and just don't want to rely on `schedule` anymore.
It does not bypass GitHub's usage limits.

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
    <img src="https://img.shields.io/badge/Telegram-Open_Guide_Bot_@actioncronbot-26A5E4?style=for-the-badge&logo=telegram&logoColor=white" alt="Telegram Guide Bot" />
  </a>
</p>

---

## Deploy

Set a passphrase at deploy time, then paste a PAT. The PAT only needs `Actions: Read and write`.

### Option 1: One-Prompt Setup via AI Agent (Recommended)

A structured [`AGENTS.md`](./AGENTS.md) runbook is included at the repository root. Send this prompt to **Google Antigravity, OpenAI Codex, Claude Code, or Cursor** to handle `STATE_KV` creation, deployment, repository import, and optional Telegram binding automatically:

```text
Deploy https://github.com/XLHsy/action-cron-hub to my Cloudflare account. Read AGENTS.md in the repository root first, provision STATE_KV, deploy the Worker, and help me batch-import my GitHub workflows and optionally bind a Telegram bot.
```

### Option 2: 3-Step Browser Setup (Zero Local CLI)

1. **Click Deploy**: Click **`Deploy to Cloudflare`** above — Cloudflare clones the repo, auto-provisions `STATE_KV` (no `id` is set in `wrangler.jsonc`), and deploys `https://action-cron-hub.<your-subdomain>.workers.dev`.  
   *(You can also open [**`@actioncronbot`**](https://t.me/actioncronbot) on Telegram first to explore curated actions, convert schedules to cron, or verify your deployed URL.)*
2. **Paste Credentials on One Page**: Open your deployed Worker URL:
   - Under Cloudflare Dashboard → Workers → `action-cron-hub` → **Settings → Variables and Secrets**, add a **Secret** named `ENC_KEY` (any 32+ random characters; stays in Wrangler Secrets and is never written to KV);
   - Enter the **setup token** (prevents anyone else from initializing your instance): either add a `SETUP_TOKEN` secret in the same panel or copy the `setup_token` entry printed to Workers → **Logs** after your first click on Activate;
   - Paste your **GitHub Fine-grained PAT** (`Actions: Read and write` only);
   - **Telegram Bot Token is optional** — paste it alongside your PAT to enable Telegram notifications right away, or leave it blank to go straight into the Web Console and bind Telegram anytime later (you can also fill only Bot Token to complete setup entirely inside Telegram `/setup`).
3. **Batch-Import Repositories in 1 Click**: The setup screen automatically scans your GitHub workflows, pre-selects non-CI tasks with checkboxes, and imports all selected repositories in a single click.

<details>
<summary><b>Option 3: Deploy via Wrangler CLI (Click to expand)</b></summary>

#### 1. Create a Fine-Grained GitHub PAT
Go to **GitHub Settings → Developer settings → Personal access tokens → Fine-grained tokens**, select target repositories, and grant **`Actions: Read and write`** under **Repository permissions**.

#### 2. Clone & Provision Cloudflare KV
```bash
git clone https://github.com/XLHsy/action-cron-hub.git
cd action-cron-hub
npm install

npx wrangler login
```
No manual KV step: `STATE_KV` in [`wrangler.jsonc`](./wrangler.jsonc) has no `id`, so the first `npm run deploy` auto-provisions and binds it, and later deploys reuse the same namespace.

#### 3. Set Secrets & Deploy
```bash
npx wrangler secret put ENC_KEY
npx wrangler secret put GITHUB_PAT
npx wrangler secret put TRIGGER_SECRET
# Optional — configure when using Telegram notifications & bot panel:
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_CHAT_ID
npx wrangler secret put TG_WEBHOOK_SECRET

npm run deploy

# Register Telegram Webhook & command menu (when TG is enabled):
TG_BOT_TOKEN="your_bot_token" \
TG_WEBHOOK_SECRET="your_webhook_secret" \
WORKER_URL="https://action-cron-hub.<your-subdomain>.workers.dev" \
npm run register-webhook
```

</details>

---

## What Problems Does It Solve?

Running daily check-ins, backups, sync scripts, or health monitors on GitHub Actions commonly runs into 6 recurring issues:

| Pain Point | Native GitHub `on: schedule` | Basic Trigger Script | **action-cron-hub** |
| :--- | :--- | :--- | :--- |
| **Peak-hour `00:xx UTC` delays & silent dropped runs** | ❌ Frequently delayed/dropped | ✅ Uses `workflow_dispatch` | ✅ **On-time `workflow_dispatch` delivery** |
| **Local timezones & Cloudflare's 5-cron free limit** | ❌ UTC only | ❌ Capped at 5 schedules | ✅ **1 heartbeat drives unlimited IANA timezone schedules** |
| **Dropped dispatches or transient network failures** | ❌ Silent failures | ❌ Fire-and-forget | ✅ **3-min missed-run redelivery + `rerun-failed-jobs` auto-retry** |
| **Notification spam across many repositories** | ❌ 1 message per repo | ❌ Stateless | ✅ **Waits for all fast & slow jobs → sends 1 clean N-in-1 digest** |
| **60-day inactivity workflow auto-disablement** | ❌ Silently paused | ❌ Unnoticed | ✅ **Weekly keepalive sweep re-enables workflows via REST API** |
| **Checking logs or rerunning jobs on mobile** | ❌ Clunky mobile web UI | ❌ No controls | ✅ **Web Console + interactive Telegram button panel** |

---

## How It Works

```mermaid
flowchart LR
    CF["Cloudflare Cron<br/>(*/5 * * * *)"] --> Hub["action-cron-hub<br/>(Worker + KV State Machine)"]
    TG["Web Console / Telegram Bot<br/>(/panel /setup /logs)"] <-->|"Bearer / Constant-Time SHA-256 Auth"| Hub
    Hub -->|"1. On-time workflow_dispatch"| GH["GitHub Actions<br/>(Unlimited Public/Private Repos)"]
    Hub -->|"2. Track · Redeliver · Auto-Retry"| GH
    Hub -->|"3. Stream Clean Logs & 60-Day Keepalive"| GH
    Hub -->|"4. Send Consolidated N-in-1 Digest"| TG
```

### 100% Within Cloudflare's Free Tier
- **Worker Invocations**: `*/5 * * * *` wakes up `288` times/day (`0.28%` of the 100,000/day free quota).
- **KV Writes**: Sliding-window deduplication performs **`0` KV writes on idle ticks** (`~5–15` writes/day total, `~1%` of the 1,000/day free quota).
- **Memory-Safe Log Streaming**: Safely follows GitHub's `302` Azure Blob SAS redirect without leaking auth headers and reads only the trailing `64 KB` ring buffer, stripping Runner/Git/pip boilerplate noise.

> [!TIP]
> **Zero boilerplate in target repos**: Managed workflows only need `on: workflow_dispatch:` and standard `print`/`echo` output. `action-cron-hub` strips GitHub Runner noise and aggregates all results into one digest.

---

## Everyday Usage & Configuration

### 1. Web Console & Recommended Check-in Marketplace
Visit `/` on your Worker (or tap the button at the bottom of `/panel` in Telegram):
- **Dashboard**: Checkbox batch repository scanner, single/all job triggers, clean trailing log viewer, N-in-1 digest preview/push, 60-day keepalive sweep, and 1-click Telegram Bot binding/rotation anytime.
- **Recommended Check-in Marketplace** (synced across Web and TG `/explore`): Curated projects (`BiliBiliToolPro`, `Sitoi/dailycheckin`, `MihoyoBBSTools`, `Quark Auto Save`, `WeRead2Notion-Pro`, `Upptime`) plus copyable starter YAML templates.

### 2. Telegram Setup Wizard & Inline Control Panel
- `/setup`: Bind/rotate PAT (`AES-256-GCM` encrypted + auto-deleted message), scan GitHub workflows and tap **`⚡ Batch Import All`** to onboard every repo in 1 tap, switch default timezone, set PAT expiry warnings, or export/import JSON backup.
- `/panel` (or `/start`, `/status`): In-place inline button dashboard for mobile status sync, live digests, log inspection, and schedule toggles.

### 3. AI Natural-Language Configuration
Type plain language in the Web AI bar or directly in Telegram (built-in zero-key parser included, with optional DeepSeek / Gemini / OpenAI / SiliconFlow API Key binding in `/setup`). Every change renders a confirmation preview card before taking effect.

### Telegram Commands Reference

| Command | Description | Example |
| :--- | :--- | :--- |
| `/panel` / `/status` | Open interactive inline button dashboard | `/panel` |
| `/setup` | Open guided setup wizard (PAT, 1-tap batch repo scanner, timezone, JSON import/export) | `/setup` |
| `/ai <prompt>` | Plan config changes from natural language (plain text also works) | `/ai pause db-backup` |
| `/digest` | Pull latest runs across all repos into a live N-in-1 digest | `/digest` |
| `/explore` | Browse the curated Check-in Actions Marketplace in Telegram | `/explore` |
| `/run <id\|all> [k=v]` | Trigger one or all jobs with optional `workflow_dispatch` inputs | `/run long-task target_minutes=15` |
| `/logs <id> [lines]` | Fetch cleaned trailing logs (default 20, max 50 lines) | `/logs db-backup 30` |
| `/add` & `/remove` | Add or remove managed jobs dynamically in KV | `/add v2ex V2EX user/repo wf.yml` |
| `/pause` & `/resume` | Temporarily pause or resume a job's schedule | `/pause db-backup` |
| `/export` | Export current configuration as JSON | `/export` |
| `/keepalive` | Check and re-enable any workflows disabled by 60-day inactivity | `/keepalive` |

<details>
<summary><b>Appendix: <code>jobs.config.json</code> Schema & Public Guide Bot Mode (Click to expand)</b></summary>

### `jobs.config.json` Reference

| Field | Type | Required | Default | Description |
| :--- | :--- | :---: | :---: | :--- |
| `id` | `string` | ✅ | - | Short slug (letters/digits/hyphens) used in `/run` & `/logs` |
| `name` | `string` | ✅ | - | Label shown in digests and panels |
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

### Optional: Public Onboarding Concierge Mode (`BOT_MODE=guide`)
Deploy a separate stateless Worker (no KV binding or cron trigger needed) with `BOT_MODE = "guide"`, `PUBLIC_REPO_URL = "https://github.com/XLHsy/action-cron-hub"`, and secrets `TG_BOT_TOKEN` + `TG_WEBHOOK_SECRET`, then run `BOT_MODE=guide ... npm run register-webhook`.

### Local Development & Testing
```bash
npm run cf-typegen   # Regenerate Worker types from wrangler.jsonc
npm run typecheck    # Strict TypeScript check
npm test             # Run Vitest suite
npm run dev          # Start local Wrangler dev server
```

</details>

## License

[MIT](./LICENSE)
