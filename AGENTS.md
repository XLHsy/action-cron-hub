# AGENTS.md — Automated Deployment & Configuration Guide for AI Agents

This file provides a deterministic, end-to-end runbook for AI coding agents (**Google Antigravity**, **OpenAI Codex**, **Claude Code**, **Cursor**, **Windsurf**, **Gemini CLI**) when a user asks you to deploy or configure `action-cron-hub`.

---

## Security & Privacy Rules (MUST FOLLOW)

1. **NEVER commit personal secrets, real KV namespace IDs, Chat IDs, or private repository names** back to a public Git branch.
2. Always generate high-entropy random strings (`24+` bytes hex) for `TG_WEBHOOK_SECRET` and `TRIGGER_SECRET` automatically—do not ask the user to invent passwords unless they want a custom one.
3. Minimum GitHub PAT scope: if guiding the user to create a `GITHUB_PAT`, instruct them to create a **Fine-grained Personal Access Token** with ONLY **Repository permissions → `Actions: Read and write`** (`Metadata: Read-only`).

---

## Automated End-to-End Deployment Procedure

When the user says *"Help me deploy `https://github.com/XLHsy/action-cron-hub`"*, execute these steps in order:

### Step 1: Clone, Install & Verify Environment
```bash
git clone https://github.com/XLHsy/action-cron-hub.git
cd action-cron-hub
npm install
npm run typecheck && npm test
```
Check Cloudflare authentication:
```bash
npx wrangler whoami
```
- If not logged in, run `npx wrangler login` so the user can authorize Cloudflare in their browser.

### Step 2: Provision Cloudflare Workers KV
Run:
```bash
npx wrangler kv namespace create STATE_KV
```
Copy the returned 32-character hex `id` and replace `"00000000000000000000000000000000"` in `wrangler.jsonc` (`kv_namespaces[0].id`).

### Step 3: Collect Minimal User Input
Ask the user **only** for:
1. **`TG_BOT_TOKEN`** (created via `@BotFather` -> `/newbot` on Telegram).
2. *(Optional)* **`GITHUB_PAT`** and **`TG_CHAT_ID`** — if the user does not have their numeric `TG_CHAT_ID` or `GITHUB_PAT` handy yet, **do NOT block deployment**! You can deploy without secrets and let the zero-CLI `/api/bootstrap` flow handle owner auto-claim and `/setup` in Telegram.

### Step 4: Deploy & Auto-Bind Telegram Webhook

#### Path A — Zero-Chat-ID Fast Path (User only gave `TG_BOT_TOKEN`, or hasn't given it yet)
1. Deploy the Worker first:
   ```bash
   npm run deploy
   ```
   Note the deployed URL `https://action-cron-hub.<subdomain>.workers.dev`.
2. If the user provided `TG_BOT_TOKEN`, call the one-time bootstrap endpoint directly to register the Telegram Webhook, slash commands, and generate the one-time owner claim link:
   ```bash
   node -e '
   (async () => {
     const res = await fetch(process.env.WORKER_URL + "/api/bootstrap", {
       method: "POST",
       headers: { "Content-Type": "application/json" },
       body: JSON.stringify({ botToken: process.env.TG_BOT_TOKEN })
     }).then(r => r.json());
     console.log(JSON.stringify(res, null, 2));
   })();
   '
   ```
3. Present `claimUrl` (`https://t.me/<bot>?start=claim_...`) and `triggerSecret` to the user:
   - Once the user clicks `claimUrl` and taps **Start** in Telegram, they are permanently bound as the sole owner and `/setup` opens automatically to bind `GITHUB_PAT` and auto-scan their GitHub repositories!
   - If the user didn't even share `TG_BOT_TOKEN` with you, simply give them their `https://action-cron-hub.<subdomain>.workers.dev` URL so they can paste `TG_BOT_TOKEN` in the browser themselves.

#### Path B — Full CLI Secret Provisioning (User provided `TG_BOT_TOKEN` + `TG_CHAT_ID` + optional `GITHUB_PAT`)
1. Generate random `TG_WEBHOOK_SECRET` and `TRIGGER_SECRET` using Node `crypto.randomBytes(24).toString("hex")`.
2. Upload secrets non-interactively via stdin pipe (`printf '%s' "$VALUE" | npx wrangler secret put <SECRET_NAME>`) for:
   - `TG_BOT_TOKEN`
   - `TG_CHAT_ID`
   - `TG_WEBHOOK_SECRET`
   - `TRIGGER_SECRET`
   - `GITHUB_PAT` *(if provided)*
3. Deploy the Worker and register the Telegram Webhook + command menu:
   ```bash
   npm run deploy
   TG_BOT_TOKEN="..." TG_WEBHOOK_SECRET="..." WORKER_URL="https://action-cron-hub.<subdomain>.workers.dev" npm run register-webhook
   ```
4. Verify `GET <WORKER_URL>/health` returns `{"ok":true,"service":"action-cron-hub"}`.

### Step 5: Adding or Updating Scheduled Jobs
Jobs can be configured in any of three ways:
1. **Telegram Wizard**: User sends `/setup` -> clicks `2️⃣ 自动扫描仓库纳管` to import repos in 2 taps.
2. **Natural Language**: User sends plain text in Telegram (e.g. `把 owner/repo 的 daily.yml 加进来每天早上 8 点半跑`) or `POST /api/ai/plan` + `/api/ai/apply` with `Authorization: Bearer <TRIGGER_SECRET>`.
3. **Declarative JSON / REST API**: `POST <WORKER_URL>/api/jobs` with `Authorization: Bearer <TRIGGER_SECRET>` and JSON body `{ id, name, repo, workflow, cron, timezone, maxRetries, keepAlive }`, or upload full config JSON to KV key `config:jobs`.
