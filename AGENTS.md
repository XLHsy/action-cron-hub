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

### Step 2: Cloudflare Workers KV (automatic)
`STATE_KV` in `wrangler.jsonc` intentionally has **no `id`**: `npm run deploy` (Wrangler 4.x) auto-provisions the namespace on first deploy and reuses it afterwards. Do **not** add a real namespace ID to the committed file.

### Step 3: Collect Minimal User Input
Ask the user **only** for:
1. **`GITHUB_PAT`** (a Fine-grained Personal Access Token with `Actions: Read and write`).
2. *(Optional)* **`TG_BOT_TOKEN`** (from `@BotFather` -> `/newbot`). Telegram is optional — if the user wants Web-only mode first, deploy with `GITHUB_PAT` alone and let them bind Telegram later from the Web toolbar!

### Step 4: Deploy, Auto-Scan & Batch Import

#### Path A — One-Shot Zero-CLI Bootstrap + Batch Repo Import (Recommended)
1. Deploy the Worker:
   ```bash
   npm run deploy
   ```
   Note the deployed URL `https://action-cron-hub.<subdomain>.workers.dev`.
2. Generate a dedicated encryption key (`ENC_KEY`) and one-time setup token (`SETUP_TOKEN`), and store both as Wrangler secrets (bootstrap refuses to store secrets in KV without them):
   ```bash
   export ENC_KEY="$(node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))')"
   printf '%s' "$ENC_KEY" | npx wrangler secret put ENC_KEY
   export SETUP_TOKEN="setup_$(node -e 'console.log(require("crypto").randomBytes(16).toString("hex"))')"
   printf '%s' "$SETUP_TOKEN" | npx wrangler secret put SETUP_TOKEN
   ```
3. Call `POST /api/bootstrap` with `{ setupToken, githubPat, botToken }` (passing whichever credentials the user provided):
   ```bash
   node -e '
   (async () => {
     const res = await fetch(process.env.WORKER_URL + "/api/bootstrap", {
       method: "POST",
       headers: { "Content-Type": "application/json" },
       body: JSON.stringify({
         setupToken: process.env.SETUP_TOKEN,
         githubPat: process.env.GITHUB_PAT || "",
         botToken: process.env.TG_BOT_TOKEN || ""
       })
     }).then(r => r.json());
     console.log(JSON.stringify(res, null, 2));
   })();
   '
   ```
4. Using the returned `triggerSecret`, call `GET <WORKER_URL>/api/discover` (`Authorization: Bearer <triggerSecret>`) to list the user's GitHub workflows, confirm with the user which repositories and schedule they want, and batch-import them in 1 call via `POST <WORKER_URL>/api/jobs/batch` (`{ jobs: [...] }`)!
5. Give the user:
   - Direct auto-unlock Web Console link: `<WORKER_URL>/#key=<triggerSecret>`
   - *(If `claimUrl` was returned)* Telegram 1-click owner claim link: `claimUrl` (`https://t.me/<bot>?start=claim_...`).

#### Path B — Full CLI Secret Provisioning (User provided `TG_BOT_TOKEN` + `TG_CHAT_ID` + optional `GITHUB_PAT`)
1. Generate random `ENC_KEY`, `TG_WEBHOOK_SECRET`, and `TRIGGER_SECRET` using Node `crypto.randomBytes(24).toString("hex")`.
2. Upload secrets non-interactively via stdin pipe (`printf '%s' "$VALUE" | npx wrangler secret put <SECRET_NAME>`) for:
   - `ENC_KEY`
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
