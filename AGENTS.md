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

### Step 4: Deploy & Auto-Bind in 1 Request

1. Deploy the Worker:
   ```bash
   npm run deploy
   ```
   Note the deployed URL `https://action-cron-hub.<subdomain>.workers.dev`.
2. Call `POST /api/bootstrap` with `{ githubPat, botToken }` (either or both may be provided — Telegram is optional!):
   ```bash
   node -e '
   (async () => {
     const res = await fetch(process.env.WORKER_URL + "/api/bootstrap", {
       method: "POST",
       headers: { "Content-Type": "application/json" },
       body: JSON.stringify({
         githubPat: process.env.GITHUB_PAT || undefined,
         botToken: process.env.TG_BOT_TOKEN || undefined
       })
     }).then(r => r.json());
     console.log(JSON.stringify(res, null, 2));
   })();
   '
   ```
3. If `GITHUB_PAT` was provided, you can immediately auto-discover the user's workflows via `GET <WORKER_URL>/api/discover` (`Authorization: Bearer <triggerSecret>`) and batch-import them in 1 request via `POST <WORKER_URL>/api/jobs/batch` (`{ "jobs": [...] }`)!
4. Give the user:
   - Their Web Console auto-login URL: `https://action-cron-hub.<subdomain>.workers.dev/#key=<triggerSecret>`
   - *(If `botToken` was provided)* Their 1-tap Telegram owner claim link `claimUrl` (`https://t.me/<bot>?start=claim_...`).

### Step 5: Everyday Job Management
Jobs can be configured in any of three ways:
1. **Telegram Wizard**: User sends `/setup` -> clicks `2️⃣ 自动扫描仓库纳管` to import repos in 2 taps.
2. **Natural Language**: User sends plain text in Telegram (e.g. `把 owner/repo 的 daily.yml 加进来每天早上 8 点半跑`) or `POST /api/ai/plan` + `/api/ai/apply` with `Authorization: Bearer <TRIGGER_SECRET>`.
3. **Declarative JSON / REST API**: `POST <WORKER_URL>/api/jobs` with `Authorization: Bearer <TRIGGER_SECRET>` and JSON body `{ id, name, repo, workflow, cron, timezone, maxRetries, keepAlive }`, or upload full config JSON to KV key `config:jobs`.
