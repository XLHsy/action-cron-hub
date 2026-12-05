import { afterEach, describe, expect, it, vi } from "vitest";
import { AI_DONE_KV_PREFIX, AI_PLAN_KV_PREFIX, applyAiConfigPlan } from "../src/ai-config";
import {
  CRON_DISPATCH_JOURNAL_KEY,
  CRON_JOURNAL_DONE_PREFIX,
  CRON_RECEIPT_PREFIX,
  cronItemIntentKey,
  DYNAMIC_JOBS_KV_KEY,
  HUB_STATE_KV_KEY,
  KEEPALIVE_META_KV_KEY,
  loadHubConfig,
  loadHubState,
  MAX_JOB_ID_LENGTH,
  normalizeAndValidateConfig,
  RUN_CLAIM_PREFIX,
  saveHubState,
  utf8ByteLength,
} from "../src/config";
import worker from "../src/index";
import { removeManagedJob, replaceHubConfig, upsertManagedJobs } from "../src/job-store";
import { runScheduledTick, syncActiveBatchesNow, triggerManualBatch } from "../src/scheduler";
import {
  HUB_SETTINGS_KV_KEY,
  loadDynamicSettingsRaw,
  loadWizardSession,
  saveWizardSession,
} from "../src/settings";
import {
  processTelegramCallback,
  processTelegramCommand,
} from "../src/telegram";
import type {
  AiConfigPlan,
  AppEnv,
  DiscoveredWorkflowCandidate,
  HubConfig,
  HubPersistedState,
  JobConfig,
  TelegramInlineKeyboardMarkup,
} from "../src/types";
import { renderWebAppHtml } from "../src/ui";

function createHygieneGate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return {
    entered,
    release,
    async hold() {
      enter();
      await released;
    },
  };
}

function hygieneJob(id: string): JobConfig {
  return {
    id,
    name: id,
    repo: `octo/${id}`,
    workflow: "daily.yml",
    ref: "main",
    timezone: "UTC",
    cron: "0 9 * * *",
    keepAlive: false,
  };
}

async function hygieneWorkerRequest(env: AppEnv, path: string, body?: object): Promise<Response> {
  const headers = new Headers({ Authorization: `Bearer ${env.TRIGGER_SECRET}` });
  if (body) headers.set("Content-Type", "application/json");
  const request = new Request(`https://hub.example.com${path}`, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return await Reflect.apply(worker.fetch!, worker, [request, env, {}]) as Response;
}

class MemoryKV {
  public store = new Map<string, string>();
  public putCount = 0;
  public putKeys: string[] = [];
  public failNextPutKey: string | null = null;

  async get(key: string, type?: string): Promise<unknown> {
    const raw = this.store.get(key);
    if (raw === undefined) return null;
    if (type === "json") return JSON.parse(raw) as unknown;
    return raw;
  }

  async put(key: string, value: string): Promise<void> {
    if (this.failNextPutKey === key) {
      this.failNextPutKey = null;
      throw new Error(`Simulated KV write failure on ${key}`);
    }
    this.putCount += 1;
    this.putKeys.push(key);
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

function createEnv(kv: MemoryKV, overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    STATE_KV: kv as unknown as KVNamespace,
    DEFAULT_TIMEZONE: "Asia/Shanghai",
    LOG_TAIL_LINES: "5",
    ENC_KEY: "test_enc_key_0123456789abcdef0123456789",
    GITHUB_PAT: "github_pat_unit_test",
    TG_BOT_TOKEN: "123456:TEST_BOT_TOKEN",
    TG_CHAT_ID: "777888",
    TG_WEBHOOK_SECRET: "wh_secret_pr4",
    TRIGGER_SECRET: "trig_secret_pr4",
    ...overrides,
  };
}

function createExecutionContext(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    async flush() {
      await Promise.all(pending);
    },
  };
}

async function apiRequest(
  env: AppEnv,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const { ctx, flush } = createExecutionContext();
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${env.TRIGGER_SECRET}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const resp = await worker.fetch(
    new Request(`https://hub.example.workers.dev${path}`, { ...init, headers }),
    env,
    ctx,
  );
  await flush();
  return resp;
}

async function sendWebhookUpdate(env: AppEnv, update: Record<string, unknown>): Promise<void> {
  const { ctx, flush } = createExecutionContext();
  const resp = await worker.fetch(
    new Request("https://hub.example.workers.dev/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": env.TG_WEBHOOK_SECRET!,
      },
      body: JSON.stringify(update),
    }),
    env,
    ctx,
  );
  expect(resp.status).toBe(200);
  await flush();
}

describe("PR #4: Config validation, 60B ID limit, legacy read tolerance, and 64B callback guard", () => {
  afterEach(() => vi.restoreAllMocks());

  it("enforces MAX_JOB_ID_LENGTH=60 and safe extractRegex on writes while preserving lenient legacy reads", async () => {
    expect(MAX_JOB_ID_LENGTH).toBe(60);

    const kv = new MemoryKV();
    const env = createEnv(kv);

    // Seed a legacy persisted config with an over-long ID (75 chars) and a legacy unsupported extractRegex.
    const legacyLongId = `legacy-${"x".repeat(68)}`;
    expect(legacyLongId.length).toBe(75);
    const legacyConfig: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        {
          id: legacyLongId,
          name: "Legacy Job",
          repo: "octo/legacy",
          workflow: "legacy.yml",
          cron: "0 8 * * *",
          extractRegex: "(?=legacy-lookahead)",
        },
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(legacyConfig));

    // Lenient read loads legacy config cleanly without throwing.
    const loaded = await loadHubConfig(env);
    expect(loaded.jobs).toHaveLength(1);
    expect(loaded.jobs[0]!.id).toBe(legacyLongId);
    expect(loaded.jobs[0]!.extractRegex).toBe("(?=legacy-lookahead)");

    // Writing an unrelated valid job succeeds even though the legacy job remains persisted.
    const maxLenId = "a".repeat(60);
    const addOk = await apiRequest(env, "/api/jobs", {
      method: "POST",
      body: JSON.stringify({
        id: maxLenId,
        name: "Max Length Valid",
        repo: "octo/valid",
        workflow: "daily.yml",
        cron: "30 8 * * *",
        extractRegex: "^summary:\\s+\\d+$",
      }),
    });
    expect(addOk.status).toBe(200);
    const addOkBody = (await addOk.json()) as { ok: boolean; jobId: string; config: HubConfig };
    expect(addOkBody.ok).toBe(true);
    expect(addOkBody.jobId).toBe(maxLenId);
    expect(addOkBody.config.jobs.map((j) => j.id)).toEqual([legacyLongId, maxLenId]);

    // Strict write rejects new job IDs exceeding 60 bytes.
    const overLongResp = await apiRequest(env, "/api/jobs", {
      method: "POST",
      body: JSON.stringify({
        id: "b".repeat(61),
        name: "Too Long",
        repo: "octo/too-long",
        workflow: "daily.yml",
        cron: "30 8 * * *",
      }),
    });
    expect(overLongResp.status).toBe(400);
    const overLongErr = (await overLongResp.json()) as { error: string };
    expect(overLongErr.error).toContain("60");

    // Strict write rejects invalid, unsupported, empty, and oversized extractRegex patterns.
    for (const badRegex of ["(?=lookahead)", "(a)\\1", "[unclosed", "a".repeat(257), "a{1,50}", ""]) {
      const badRegexResp = await apiRequest(env, "/api/jobs", {
        method: "POST",
        body: JSON.stringify({
          id: "regex-check",
          name: "Bad Regex",
          repo: "octo/bad-regex",
          workflow: "daily.yml",
          cron: "30 8 * * *",
          extractRegex: badRegex,
        }),
      });
      expect(badRegexResp.status, `expected 400 for extractRegex=${badRegex.slice(0, 30)}`).toBe(400);
      const errBody = (await badRegexResp.json()) as { error: string };
      expect(errBody.error).toMatch(/extractRegex/i);
    }

    // Full JSON config validation in strict mode (and Telegram `wiz:import`) rejects over-long IDs and unsafe regexes.
    expect(() =>
      normalizeAndValidateConfig(
        {
          timezone: "Asia/Shanghai",
          jobs: [{ id: "c".repeat(61), name: "Long", repo: "octo/c", workflow: "c.yml", cron: "0 8 * * *" }],
        },
        "Asia/Shanghai",
        true,
      ),
    ).toThrow(/60/);
    expect(() =>
      normalizeAndValidateConfig(
        {
          timezone: "Asia/Shanghai",
          jobs: [
            {
              id: "safe-id",
              name: "Bad",
              repo: "octo/c",
              workflow: "c.yml",
              cron: "0 8 * * *",
              extractRegex: "(?=nope)",
            },
          ],
        },
        "Asia/Shanghai",
        true,
      ),
    ).toThrow(/extractRegex/i);

    const tgMessages: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) {
        tgMessages.push((JSON.parse(String(init?.body)) as { text: string }).text);
      }
      return Response.json({ ok: true });
    });

    await saveWizardSession(env, { step: "awaiting_import_json", expiresAtMs: Date.now() + 60_000 });
    await sendWebhookUpdate(env, {
      update_id: 101,
      message: {
        message_id: 10,
        chat: { id: 777888, type: "private" },
        text: JSON.stringify({
          timezone: "Asia/Shanghai",
          jobs: [
            {
              id: "imported",
              name: "Imported",
              repo: "octo/imp",
              workflow: "imp.yml",
              cron: "0 9 * * *",
              extractRegex: "(?=forbidden)",
            },
          ],
        }),
      },
    });
    expect(tgMessages.at(-1)).toContain("JSON 校验失败");
    expect((await loadHubConfig(env)).jobs.map((j) => j.id)).toEqual([legacyLongId, maxLenId]);
  });

  it("never emits Telegram callback_data exceeding 64 UTF-8 bytes for legacy over-long job IDs", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const legacyLongId = `legacy-${"z".repeat(65)}`;
    const normalId = "n".repeat(60);

    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [
          { id: legacyLongId, name: "Legacy Long", repo: "octo/leg", workflow: "l.yml", cron: "0 8 * * *" },
          { id: normalId, name: "Normal 60B", repo: "octo/norm", workflow: "n.yml", cron: "0 9 * * *" },
        ],
      }),
    );

    const sentPayloads: Array<{ text: string; reply_markup?: TelegramInlineKeyboardMarkup }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) {
        sentPayloads.push(
          JSON.parse(String(init?.body)) as { text: string; reply_markup?: TelegramInlineKeyboardMarkup },
        );
        return Response.json({ ok: true });
      }
      if (url.includes("/actions/workflows/l.yml/runs")) {
        return Response.json({ workflow_runs: [] });
      }
      return Response.json({ ok: true });
    });

    for (const cbData of ["menu:logs", "menu:run", "menu:toggle"]) {
      await processTelegramCallback(
        { id: `cb_${cbData}`, data: cbData, from: { id: 777888 }, message: { message_id: 1, chat: { id: 777888, type: "private" } } },
        env,
      );
      const last = sentPayloads.at(-1)!;
      const buttons = last.reply_markup?.inline_keyboard.flat() ?? [];
      for (const btn of buttons) {
        if (btn.callback_data !== undefined) {
          expect(utf8ByteLength(btn.callback_data)).toBeLessThanOrEqual(64);
          expect(btn.callback_data).not.toContain(legacyLongId);
        }
      }
      expect(buttons.some((b) => b.callback_data?.endsWith(`:${normalId}`))).toBe(true);
      expect(last.text).toContain("历史长 ID");
    }

    // Manual `/logs <legacyLongId>` renders safely without emitting over-long `log:` / `run:` buttons.
    await processTelegramCommand(`/logs ${legacyLongId}`, "777888", env);
    const logCard = sentPayloads.at(-1)!;
    for (const btn of logCard.reply_markup?.inline_keyboard.flat() ?? []) {
      if (btn.callback_data !== undefined) {
        expect(utf8ByteLength(btn.callback_data)).toBeLessThanOrEqual(64);
        expect(btn.callback_data).not.toContain(legacyLongId);
      }
    }
  });
});

describe("PR #4: Wizard ID collision handling, case-insensitive deduplication, and callback validators", () => {
  afterEach(() => vi.restoreAllMocks());

  it("allocates a collision-safe finalId (<=60B), preserves colliding repos, and wires wiz:addcron run button to finalId", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);

    // Existing job already owns id `checkin` for `alice/checkin`.
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [
          {
            id: "checkin",
            name: "Alice Checkin",
            repo: "alice/checkin",
            workflow: "daily.yml",
            cron: "0 7 * * *",
          },
        ],
      }),
    );

    const bobCandidate: DiscoveredWorkflowCandidate = {
      repo: "bob/checkin",
      repoPrivate: false,
      workflowName: "Bob Checkin",
      workflowFile: "daily.yml",
      defaultBranch: "main",
      alreadyManaged: false,
    };
    await saveWizardSession(env, {
      scanCandidates: [bobCandidate],
      selectedCandidate: bobCandidate,
    });

    const editedPanels: Array<{ text: string; reply_markup?: TelegramInlineKeyboardMarkup }> = [];
    const dispatchedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/editMessageText") || url.endsWith("/sendMessage")) {
        editedPanels.push(
          JSON.parse(String(init?.body)) as { text: string; reply_markup?: TelegramInlineKeyboardMarkup },
        );
        return Response.json({ ok: true });
      }
      if ((init?.method ?? "GET") === "POST" && url.endsWith("/dispatches")) {
        dispatchedUrls.push(url);
        return new Response(null, { status: 204 });
      }
      return Response.json({ ok: true });
    });

    await processTelegramCallback(
      {
        id: "cb_addcron",
        data: "wiz:addcron:30 8 * * *",
        from: { id: 777888 },
        message: { message_id: 22, chat: { id: 777888, type: "private" } },
      },
      env,
    );

    const cfg = await loadHubConfig(env);
    expect(cfg.jobs).toHaveLength(2);
    expect(cfg.jobs.find((j) => j.id === "checkin")?.repo).toBe("alice/checkin");
    const bobJob = cfg.jobs.find((j) => j.repo === "bob/checkin")!;
    expect(bobJob).toBeDefined();
    expect(bobJob.id).toBe("checkin-2");
    expect(utf8ByteLength(bobJob.id)).toBeLessThanOrEqual(60);

    // Confirmation panel displays `checkin-2` and wires "⚡ 立即试跑一次" to `run:checkin-2`!
    const confirmPanel = editedPanels.at(-1)!;
    expect(confirmPanel.text).toContain("checkin-2");
    const runBtn = confirmPanel.reply_markup?.inline_keyboard
      .flat()
      .find((b) => b.text.includes("立即试跑一次"));
    expect(runBtn?.callback_data).toBe("run:checkin-2");

    // Clicking that button dispatches `bob/checkin`, never `alice/checkin`.
    await processTelegramCallback(
      {
        id: "cb_run_bob",
        data: runBtn!.callback_data!,
        from: { id: 777888 },
        message: { message_id: 22, chat: { id: 777888, type: "private" } },
      },
      env,
    );
    expect(dispatchedUrls).toEqual([
      "https://api.github.com/repos/bob/checkin/actions/workflows/daily.yml/dispatches",
    ]);

    // 60-char ID collision truncates prefix before `-2` so the allocated ID remains <= 60 bytes.
    const sixtyCharId = "k".repeat(60);
    const firstSixty = await upsertManagedJobs(env, [
      { id: sixtyCharId, name: "First 60", repo: "org/first60", workflow: "a.yml", cron: "0 8 * * *" },
    ]);
    expect(firstSixty.finalId).toBe(sixtyCharId);

    const collidingSixty = await upsertManagedJobs(env, [
      { id: sixtyCharId, name: "Second 60", repo: "org/second60", workflow: "b.yml", cron: "0 9 * * *" },
    ]);
    expect(collidingSixty.finalId).toBe(`${"k".repeat(58)}-2`);
    expect(utf8ByteLength(collidingSixty.finalId!)).toBeLessThanOrEqual(60);
    expect(collidingSixty.config.jobs.some((j) => j.repo === "org/first60" && j.id === sixtyCharId)).toBe(true);
    expect(collidingSixty.config.jobs.some((j) => j.repo === "org/second60" && j.id === `${"k".repeat(58)}-2`)).toBe(true);
  });

  it("unifies case-insensitive Org/Repo#workflow deduplication across job-store, telegram, and ui", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);

    const first = await upsertManagedJobs(env, [
      { id: "my-ci", name: "Case Test", repo: "Org/Repo", workflow: "ci.yml", cron: "0 8 * * *" },
    ]);
    expect(first.finalId).toBe("my-ci");

    // Different repo casing (`org/repo`) + different candidate ID updates existing job instead of duplicating.
    const second = await upsertManagedJobs(env, [
      { id: "repo", name: "Case Updated", repo: "org/repo", workflow: "ci.yml", cron: "15 9 * * *" },
    ]);
    expect(second.finalId).toBe("my-ci");
    expect(second.results[0]?.action).toBe("updated");
    expect(second.config.jobs).toHaveLength(1);
    expect(second.config.jobs[0]).toMatchObject({ id: "my-ci", cron: "15 9 * * *" });

    // Explicit `targetId` edits a specific job's own settings in-place.
    const edited = await upsertManagedJobs(
      env,
      [{ id: "ignored-new-id", name: "Target Edited", repo: "org/repo", workflow: "ci.yml", cron: "45 10 * * *" }],
      { targetId: "my-ci" },
    );
    expect(edited.finalId).toBe("my-ci");
    expect(edited.config.jobs[0]).toMatchObject({ id: "my-ci", name: "Target Edited", cron: "45 10 * * *" });

    // Telegram `wiz:batchall:` deduplicates case-variant candidates and skips already-managed `ORG/REPO#ci.yml`.
    await saveWizardSession(env, {
      scanCandidates: [
        { repo: "ORG/REPO", repoPrivate: false, workflowName: "CI", workflowFile: "ci.yml", defaultBranch: "main", alreadyManaged: false },
        { repo: "Demo/App", repoPrivate: false, workflowName: "App", workflowFile: "run.yml", defaultBranch: "main", alreadyManaged: false },
        { repo: "demo/app", repoPrivate: false, workflowName: "App Dup", workflowFile: "run.yml", defaultBranch: "main", alreadyManaged: false },
      ],
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true }));
    await processTelegramCallback(
      { id: "cb_batch", data: "wiz:batchall:30 8 * * *", from: { id: 777888 }, message: { message_id: 2, chat: { id: 777888, type: "private" } } },
      env,
    );
    const afterBatch = await loadHubConfig(env);
    expect(afterBatch.jobs).toHaveLength(2);
    expect(afterBatch.jobs.filter((j) => j.repo.toLowerCase() === "demo/app")).toHaveLength(1);
    const afterSession = await loadWizardSession(env);
    expect(afterSession.scanCandidates?.filter((c) => c.repo.toLowerCase() === "demo/app").every((c) => c.alreadyManaged)).toBe(true);

    // Web UI embedded script uses case-insensitive `candidateKey`.
    const uiHtml = renderWebAppHtml();
    expect(uiHtml).toContain("function candidateKey(c)");
    expect(uiHtml).toContain(".toLowerCase() + \"#\"");
  });

  it("validates wiz:batchall cron/selection and wiz:settz timezone with zero KV writes on invalid input", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    await saveWizardSession(env, {
      scanCandidates: [
        { repo: "octo/one", repoPrivate: false, workflowName: "One", workflowFile: "daily.yml", defaultBranch: "main", alreadyManaged: false },
      ],
    });

    const toasts: Array<{ text?: string; show_alert?: boolean }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/answerCallbackQuery")) {
        toasts.push(JSON.parse(String(init?.body)) as { text?: string; show_alert?: boolean });
      }
      return Response.json({ ok: true });
    });

    const putsBefore = kv.putCount;

    // Invalid cron in `wiz:batchall:` rejected with alert toast and 0 KV writes.
    await processTelegramCallback(
      { id: "cb_bad_cron", data: "wiz:batchall:99 25 * * *", from: { id: 777888 }, message: { message_id: 5, chat: { id: 777888, type: "private" } } },
      env,
    );
    expect(toasts.at(-1)?.show_alert).toBe(true);
    expect(toasts.at(-1)?.text).toContain("Cron");
    expect(kv.putCount).toBe(putsBefore);

    // Invalid timezone in `wiz:settz:` rejected with alert toast and 0 KV writes (settings uncorrupted!).
    await processTelegramCallback(
      { id: "cb_bad_tz", data: "wiz:settz:Mars/Olympus", from: { id: 777888 }, message: { message_id: 5, chat: { id: 777888, type: "private" } } },
      env,
    );
    expect(toasts.at(-1)?.show_alert).toBe(true);
    expect(toasts.at(-1)?.text).toContain("时区");
    expect(kv.putCount).toBe(putsBefore);
    expect((await loadDynamicSettingsRaw(env)).defaultTimezone).toBeUndefined();

    // Valid timezone persists cleanly.
    await processTelegramCallback(
      { id: "cb_good_tz", data: "wiz:settz:Asia/Tokyo", from: { id: 777888 }, message: { message_id: 5, chat: { id: 777888, type: "private" } } },
      env,
    );
    expect((await loadDynamicSettingsRaw(env)).defaultTimezone).toBe("Asia/Tokyo");
    expect((await loadHubConfig(env)).timezone).toBe("Asia/Tokyo");
  });
});

describe("PR #4: Wizard session anti-leakage on navigation callbacks and commands", () => {
  afterEach(() => vi.restoreAllMocks());

  it("clears session.step and temp fields across navigation callbacks and slash commands while preserving scanCandidates and ai:plan keys", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [{ id: "demo", name: "Demo", repo: "octo/demo", workflow: "daily.yml", cron: "30 8 * * *" }],
      }),
    );

    const sampleCandidates: DiscoveredWorkflowCandidate[] = [
      { repo: "octo/scan", repoPrivate: false, workflowName: "Scan", workflowFile: "scan.yml", defaultBranch: "main", alreadyManaged: false },
    ];
    const aiPlanKey = `${AI_PLAN_KV_PREFIX}keepplan001`;
    const aiPlanSnapshot = JSON.stringify({
      planId: "keepplan001",
      engine: "builtin-nlp",
      summary: "Keep",
      actions: [{ type: "pause_job", jobId: "demo", jobName: "Demo" }],
      createdAtMs: Date.now(),
    });
    await kv.put(aiPlanKey, aiPlanSnapshot);

    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true }));

    const seedWaitingSession = async () => {
      await saveWizardSession(env, {
        step: "awaiting_expiry",
        expiresAtMs: Date.now() + 10 * 60_000,
        aiProviderPreset: { name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
        selectedCandidate: sampleCandidates[0],
        scanCandidates: sampleCandidates,
        scanPage: 1,
        scanHasMore: false,
      });
    };

    const navCallbacks = ["panel:home", "wiz:home", "wiz:ai_intro", "wiz:ai_menu", "wiz:tz_menu"];
    for (const cbData of navCallbacks) {
      await seedWaitingSession();
      await processTelegramCallback(
        { id: `nav_${cbData}`, data: cbData, from: { id: 777888 }, message: { message_id: 9, chat: { id: 777888, type: "private" } } },
        env,
      );
      const session = await loadWizardSession(env);
      expect(session.step, `step should clear on ${cbData}`).toBeUndefined();
      expect(session.expiresAtMs, `expiresAtMs should clear on ${cbData}`).toBeUndefined();
      expect(session.aiProviderPreset, `aiProviderPreset should clear on ${cbData}`).toBeUndefined();
      expect(session.selectedCandidate, `selectedCandidate should clear on ${cbData}`).toBeUndefined();
      expect(session.scanCandidates).toEqual(sampleCandidates);
      expect(kv.store.get(aiPlanKey)).toBe(aiPlanSnapshot);
    }

    for (const slashCmd of ["/panel", "/setup", "/start"]) {
      await seedWaitingSession();
      await processTelegramCommand(slashCmd, "777888", env);
      const session = await loadWizardSession(env);
      expect(session.step, `step should clear on ${slashCmd}`).toBeUndefined();
      expect(session.selectedCandidate, `selectedCandidate should clear on ${slashCmd}`).toBeUndefined();
      expect(session.scanCandidates).toEqual(sampleCandidates);
      expect(kv.store.get(aiPlanKey)).toBe(aiPlanSnapshot);
    }

    // Subsequent ordinary message after navigating away is NOT misrouted into abandoned `awaiting_expiry`.
    await seedWaitingSession();
    await sendWebhookUpdate(env, {
      update_id: 201,
      callback_query: {
        id: "cb_leave",
        data: "panel:home",
        from: { id: 777888 },
        message: { message_id: 10, chat: { id: 777888, type: "private" } },
      },
    });
    await sendWebhookUpdate(env, {
      update_id: 202,
      message: { message_id: 11, chat: { id: 777888, type: "private" }, text: "2027-05-01" },
    });
    expect((await loadDynamicSettingsRaw(env)).patExpiresAt).toBeUndefined();
    expect(kv.store.get(HUB_SETTINGS_KV_KEY)).toBeUndefined();
  });
});

describe("PR #4: Deleted/replaced job lifecycle cleanup, dispatch_failed tracking, trigger counts, and /logs runAttempt", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("removeManagedJob cleans latestRuns, firedMap, cron receipts, pausedJobs, activeBatches, and deferred keepalive entries (and is retryable)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const nowMs = Date.parse("2026-12-05T08:30:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    try {
      await kv.put(
        DYNAMIC_JOBS_KV_KEY,
        JSON.stringify({
          timezone: "Asia/Shanghai",
          jobs: [
            { id: "doomed", name: "Doomed", repo: "octo/doomed", workflow: "d.yml", cron: "30 8 * * *" },
            { id: "keeper", name: "Keeper", repo: "octo/keeper", workflow: "k.yml", cron: "30 8 * * *" },
          ],
        }),
      );

      const seededState: HubPersistedState = {
        firedMap: {
          doomed: nowMs,
          keeper: nowMs,
          [`${CRON_RECEIPT_PREFIX}${nowMs}:doomed`]: nowMs,
          [`${CRON_RECEIPT_PREFIX}${nowMs}:keeper`]: nowMs,
        },
        pausedJobs: ["doomed", "keeper"],
        latestRuns: {
          doomed: {
            jobId: "doomed",
            runId: 501,
            status: "completed",
            conclusion: "success",
            finishedAt: new Date(nowMs).toISOString(),
          },
          keeper: {
            jobId: "keeper",
            runId: 502,
            status: "completed",
            conclusion: "success",
            finishedAt: new Date(nowMs).toISOString(),
          },
        },
        activeBatches: [
          {
            batchId: "b-mixed",
            source: "cron",
            label: "mixed",
            createdAt: new Date(nowMs).toISOString(),
            items: [
              {
                jobId: "doomed",
                jobName: "Doomed",
                repo: "octo/doomed",
                workflow: "d.yml",
                ref: "main",
                dispatchedAt: new Date(nowMs).toISOString(),
                status: "running",
                conclusion: null,
                runId: 601,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 1,
                timeoutMinutes: 75,
              },
              {
                jobId: "keeper",
                jobName: "Keeper",
                repo: "octo/keeper",
                workflow: "k.yml",
                ref: "main",
                dispatchedAt: new Date(nowMs).toISOString(),
                status: "running",
                conclusion: null,
                runId: 602,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 1,
                timeoutMinutes: 75,
              },
            ],
          },
        ],
      };
      await saveHubState(env, seededState, nowMs);

      await kv.put(
        KEEPALIVE_META_KV_KEY,
        JSON.stringify({
          lastChecked: {},
          sweepStateSaved: false,
          pendingRescuedNotices: [],
          deferredDispatches: [
            { jobId: "doomed", matchedMinuteMs: nowMs },
            { jobId: "keeper", matchedMinuteMs: nowMs },
          ],
          deferredOverflow: [
            ["doomed", nowMs + 60_000],
            ["keeper", nowMs + 60_000],
          ],
          keepAliveDeferredTicks: 0,
          tightTurn: 0,
          deliveryTurn: 0,
        }),
      );

      // Simulate transient KV failure on `hub:state` during first delete, then retry cleanly.
      kv.failNextPutKey = HUB_STATE_KV_KEY;
      await expect(removeManagedJob(env, "doomed")).rejects.toThrow("Simulated KV write failure");
      expect((await loadHubConfig(env)).jobs.map((j) => j.id)).toEqual(["keeper"]);

      // Retry cleans lingering state and keepalive deferred occurrences cleanly.
      const retryRes = await removeManagedJob(env, "doomed");
      expect(retryRes.removed).toBe(false);

      const state = await loadHubState(env);
      expect(state.pausedJobs).toEqual(["keeper"]);
      expect(state.latestRuns.doomed).toBeUndefined();
      expect(state.latestRuns.keeper).toBeDefined();
      expect(state.firedMap.doomed).toBeUndefined();
      expect(state.firedMap[`${CRON_RECEIPT_PREFIX}${nowMs}:doomed`]).toBeUndefined();
      expect(state.firedMap.keeper).toBe(nowMs);
      expect(state.firedMap[`${CRON_RECEIPT_PREFIX}${nowMs}:keeper`]).toBe(nowMs);
      // Numeric GitHub runId claim from pruned in-flight tracker is preserved!
      expect(state.firedMap[`${RUN_CLAIM_PREFIX}601`]).toBeTypeOf("number");
      expect(state.activeBatches).toHaveLength(1);
      expect(state.activeBatches[0]!.items.map((i) => i.jobId)).toEqual(["keeper"]);

      const kaMeta = JSON.parse(kv.store.get(KEEPALIVE_META_KV_KEY)!) as {
        deferredDispatches: Array<{ jobId: string }>;
        deferredOverflow?: Array<[string, number]>;
      };
      expect(kaMeta.deferredDispatches.map((d) => d.jobId)).toEqual(["keeper"]);
      expect(kaMeta.deferredOverflow?.map((d) => d[0])).toEqual(["keeper"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pollSingleItem refuses to write latestRuns or auto-redeliver/auto-retry when a job was deleted or replaced with a different repo#workflow#ref", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const t0 = Date.parse("2026-12-05T01:00:00Z");

    // Current config: `deleted-job` was removed; `reused-id` was replaced with a DIFFERENT repo/ref!
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [
          {
            id: "reused-id",
            name: "New Repo",
            repo: "octo/new-repo",
            workflow: "new.yml",
            ref: "release",
            cron: "0 3 1 1 *",
            keepAlive: false,
          },
        ],
      }),
    );

    const newRepoLatest = {
      jobId: "reused-id",
      runId: 9999,
      status: "completed" as const,
      conclusion: "success" as const,
      finishedAt: new Date(t0 - 10_000).toISOString(),
      summary: "New repo clean run",
    };

    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: { "reused-id": newRepoLatest },
        lastKeepAliveAt: new Date(t0).toISOString(),
        activeBatches: [
          {
            batchId: "stale-redeliver-and-retry",
            source: "cron",
            label: "stale",
            createdAt: new Date(t0 - 5 * 60_000).toISOString(),
            items: [
              // Deleted job past redelivery window (3m): must NOT call dispatchWorkflowDetailed!
              {
                jobId: "deleted-job",
                jobName: "Deleted",
                repo: "octo/deleted",
                workflow: "del.yml",
                ref: "main",
                dispatchedAt: new Date(t0 - 5 * 60_000).toISOString(),
                status: "dispatched",
                conclusion: null,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 1,
                timeoutMinutes: 75,
              },
              // Replaced job with a run that would otherwise auto-retry or complete & overwrite latestRuns!
              {
                jobId: "reused-id",
                jobName: "Old Repo",
                repo: "octo/old-repo",
                workflow: "old.yml",
                ref: "main",
                dispatchedAt: new Date(t0 - 5 * 60_000).toISOString(),
                status: "running",
                conclusion: null,
                runId: 888,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 1,
                timeoutMinutes: 75,
                pendingCompletion: {
                  conclusion: "failure",
                  completedAt: new Date(t0 - 1_000).toISOString(),
                  runAttempt: 1,
                },
              } as HubPersistedState["activeBatches"][number]["items"][number],
              // Deleted job past 10m missed threshold: must NOT write `missed` to latestRuns!
              {
                jobId: "deleted-missed",
                jobName: "Deleted Missed",
                repo: "octo/deleted-missed",
                workflow: "m.yml",
                ref: "main",
                dispatchedAt: new Date(t0 - 12 * 60_000).toISOString(),
                status: "dispatched",
                conclusion: null,
                redeliverCount: 1,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
              },
              // Same id/repo/workflow, DIFFERENT ref (`main` vs configured `release`): must NOT auto-retry!
              {
                jobId: "reused-id",
                jobName: "Old Ref",
                repo: "octo/new-repo",
                workflow: "new.yml",
                ref: "main",
                dispatchedAt: new Date(t0 - 4 * 60_000).toISOString(),
                status: "running",
                conclusion: null,
                runId: 889,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 2,
                timeoutMinutes: 75,
              },
            ],
          },
        ],
      },
      t0,
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      throw new Error(`Unexpected external fetch for stale retired item: ${String(input)}`);
    });

    const syncRes = await syncActiveBatchesNow(env, t0);
    expect(syncRes).toEqual({ completedBatches: 0, activeRemaining: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();

    const afterState = await loadHubState(env);
    expect(afterState.activeBatches).toEqual([]);
    expect(afterState.latestRuns["deleted-job"]).toBeUndefined();
    expect(afterState.latestRuns["deleted-missed"]).toBeUndefined();
    expect(afterState.latestRuns["reused-id"]).toEqual(newRepoLatest);
    expect(afterState.firedMap[`${RUN_CLAIM_PREFIX}888`]).toBeTypeOf("number");
    expect(afterState.firedMap[`${RUN_CLAIM_PREFIX}889`]).toBeTypeOf("number");
  });

  it("records dispatch_failed in latestRuns without overwriting newer completed runs and reports accurate accepted/failed/deferred counts", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const t0 = Date.parse("2026-12-05T02:00:00Z");

    const jobs: JobConfig[] = [
      { id: "ok-1", name: "OK 1", repo: "octo/ok1", workflow: "ok1.yml", cron: "0 1 1 1 *", keepAlive: false },
      { id: "ok-2", name: "OK 2", repo: "octo/ok2", workflow: "ok2.yml", cron: "0 1 1 1 *", keepAlive: false },
      { id: "fail-1", name: "Fail 1", repo: "octo/fail1", workflow: "fail1.yml", cron: "0 1 1 1 *", keepAlive: false },
      { id: "defer-1", name: "Defer 1", repo: "octo/defer1", workflow: "defer1.yml", cron: "0 1 1 1 *", keepAlive: false },
    ];
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs }));

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/fail1.yml/dispatches")) {
        return new Response("Forbidden workflow dispatch", { status: 403 });
      }
      if (url.endsWith("/dispatches")) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 1. Direct triggerManualBatch with subrequestLimit=3 -> 2 accepted, 0 indeterminate, 1 failed, 1 unattempted!
    const manual = await triggerManualBatch({
      env,
      jobs,
      source: "http",
      nowMs: t0,
      subrequestLimit: 3,
    });
    expect(manual.ok).toBe(true);
    expect(manual.accepted).toBe(2);
    expect(manual.indeterminate).toBe(0);
    expect(manual.failed).toBe(1);
    expect(manual.unattempted).toBe(1);
    expect(manual.unattemptedJobIds).toEqual(["defer-1"]);
    expect(manual.deferred).toBe(1);
    expect(manual.deferredCount).toBe(1);

    const afterFail = await loadHubState(env);
    expect(afterFail.latestRuns["fail-1"]).toMatchObject({
      jobId: "fail-1",
      status: "dispatch_failed",
      conclusion: null,
    });
    expect(afterFail.latestRuns["fail-1"]?.summary).toContain("HTTP 403");

    // 2. An older dispatch failure must NOT overwrite a newer completed run.
    const newerCompleted = {
      jobId: "fail-1",
      runId: 777,
      status: "completed" as const,
      conclusion: "success" as const,
      finishedAt: new Date(t0 + 120_000).toISOString(),
      summary: "Newer completed run",
    };
    afterFail.latestRuns["fail-1"] = newerCompleted;
    await saveHubState(env, afterFail, t0);

    await triggerManualBatch({
      env,
      jobs: [jobs[2]!],
      source: "http",
      nowMs: t0 + 30_000,
    });
    expect((await loadHubState(env)).latestRuns["fail-1"]).toEqual(newerCompleted);

    // 3. HTTP `POST /api/trigger` exposes exact `accepted`, `failed`, `deferred` counts.
    const apiTriggerResp = await apiRequest(env, "/api/trigger", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(apiTriggerResp.status).toBe(200);
    const apiTriggerBody = (await apiTriggerResp.json()) as {
      ok: boolean;
      accepted: number;
      failed: number;
      deferred: number;
    };
    expect(apiTriggerBody).toMatchObject({ ok: true, accepted: 3, failed: 1, deferred: 0 });

    // 4. Scheduled tick also records `dispatch_failed` into `latestRuns`.
    const schedJob: JobConfig = {
      id: "sched-fail",
      name: "Sched Fail",
      repo: "octo/fail1",
      workflow: "fail1.yml",
      cron: "0 10 * * *",
      keepAlive: false,
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs: [schedJob] }));
    await saveHubState(
      env,
      { firedMap: {}, pausedJobs: [], activeBatches: [], latestRuns: {}, lastKeepAliveAt: new Date(t0).toISOString() },
      t0,
    );
    await runScheduledTick(env, Date.parse("2026-12-05T02:00:05Z"));
    expect((await loadHubState(env)).latestRuns["sched-fail"]).toMatchObject({
      jobId: "sched-fail",
      status: "dispatch_failed",
      conclusion: null,
    });

    // 5. Web UI `triggerJob` displays accurate failure/partial/success toasts (never falsely claims success!).
    const html = renderWebAppHtml();
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch?.[1]).toBeTruthy();
    const toasts: string[] = [];
    const responses = [
      { ok: true, accepted: 0, indeterminate: 0, failed: 1, unattempted: 0, unattemptedJobIds: [], deferred: 0, batch: { items: [{ status: "dispatch_failed" }] } },
      { ok: true, accepted: 1, indeterminate: 1, failed: 1, unattempted: 2, unattemptedJobIds: ["u-1", "u-2"], deferred: 2, deferredCount: 2, batch: { items: [{ status: "dispatched" }, { status: "dispatched" }, { status: "dispatch_failed" }] } },
      { ok: true, accepted: 2, indeterminate: 0, failed: 0, unattempted: 0, unattemptedJobIds: [], deferred: 0, batch: { items: [{ status: "dispatched" }, { status: "dispatched" }] } },
    ];
    const fakeEl = () => ({
      textContent: "",
      innerHTML: "",
      value: "",
      disabled: false,
      style: { display: "" },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {},
      getAttribute: () => null,
    });
    const toastEl = fakeEl();
    Object.defineProperty(toastEl, "textContent", {
      get: () => toasts.at(-1) ?? "",
      set: (val: string) => {
        toasts.push(val);
      },
    });
    const sandbox = new Function(
      "document",
      "window",
      "localStorage",
      "location",
      "history",
      "fetch",
      "confirm",
      "setTimeout",
      "clearTimeout",
      `${scriptMatch![1]!}\nreturn { triggerJob };`,
    );
    const uiApi = sandbox(
      {
        getElementById: (id: string) => (id === "toast" ? toastEl : fakeEl()),
        querySelectorAll: () => [],
      },
      {},
      { getItem: () => "key", setItem() {}, removeItem() {} },
      { hash: "", pathname: "/", search: "" },
      { replaceState() {} },
      async (path: string) => {
        if (path === "/api/trigger") return Response.json(responses.shift());
        if (path.startsWith("/api/dashboard")) return Response.json({ ok: true, config: { jobs: [] }, state: {} });
        return Response.json({ ok: true, needsBootstrap: false });
      },
      () => true,
      () => 1,
      () => {},
    ) as { triggerJob: (jobId: string) => Promise<void> };

    await uiApi.triggerJob("fail-1");
    expect(toasts.some((t) => t.includes("❌ 触发失败") && t.includes("失败 1 个"))).toBe(true);
    expect(toasts.some((t) => t.includes("✅ 已触发"))).toBe(false);

    toasts.length = 0;
    await uiApi.triggerJob("");
    expect(
      toasts.some(
        (t) =>
          t.includes("已受理 1 个") &&
          t.includes("待确认 1 个") &&
          t.includes("失败 1 个") &&
          t.includes("未尝试 2 个") &&
          t.includes("u-1, u-2") &&
          !t.includes("配额延后"),
      ),
    ).toBe(true);

    toasts.length = 0;
    await uiApi.triggerJob("");
    expect(toasts.some((t) => t.includes("✅ 已触发 2 个任务"))).toBe(true);

    // 6. Telegram `/run` accurately reports failure counts instead of falsely claiming success.
    const tgReplies: string[] = [];
    const tgEnv = createEnv(kv);
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs: [jobs[2]!] }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/sendMessage")) {
        tgReplies.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/dispatches")) {
        return new Response("Permission denied", { status: 403 });
      }
      return Response.json({ ok: true });
    });
    await processTelegramCommand("/run fail-1", "777888", tgEnv, undefined, t0 + 200_000);
    expect(tgReplies.some((m) => m.includes("触发失败") && m.includes("失败 1 个"))).toBe(true);
  });

  it("Telegram /logs and log:<id> pass latestRun.run_attempt to fetchRunLogTail and fetch /attempts/{attempt}/jobs", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [{ id: "retry-log", name: "Retry Log", repo: "octo/retry-log", workflow: "daily.yml", cron: "0 8 * * *" }],
      }),
    );

    const requestedUrls: string[] = [];
    const tgReplies: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) {
        tgReplies.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/answerCallbackQuery")) {
        return Response.json({ ok: true });
      }
      if (url.includes("/actions/workflows/daily.yml/runs?per_page=1")) {
        return Response.json({
          workflow_runs: [
            {
              id: 456,
              run_attempt: 3,
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/octo/retry-log/actions/runs/456",
              created_at: "2026-12-05T00:00:00Z",
              updated_at: "2026-12-05T00:02:00Z",
            },
          ],
        });
      }
      if (url.endsWith("/runs/456/attempts/3/jobs?per_page=10")) {
        return Response.json({
          jobs: [{ id: 4563, name: "run", status: "completed", conclusion: "success" }],
        });
      }
      if (url.endsWith("/jobs/4563/logs")) {
        return new Response("2026-12-05T00:01:55Z Attempt 3 fresh log output\n", { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    await processTelegramCommand("/logs retry-log 15", "777888", env);
    expect(requestedUrls).toContain(
      "https://api.github.com/repos/octo/retry-log/actions/runs/456/attempts/3/jobs?per_page=10",
    );
    expect(tgReplies.at(-1)).toContain("Attempt 3 fresh log output");

    // Also verify `/api/logs` hits `/attempts/3/jobs`.
    requestedUrls.length = 0;
    const apiLogResp = await apiRequest(env, "/api/logs?jobId=retry-log&lines=15");
    expect(apiLogResp.status).toBe(200);
    const apiLogBody = (await apiLogResp.json()) as { ok: boolean; log: string };
    expect(apiLogBody.log).toContain("Attempt 3 fresh log output");
    expect(requestedUrls).toContain(
      "https://api.github.com/repos/octo/retry-log/actions/runs/456/attempts/3/jobs?per_page=10",
    );
  });
});

describe("PR #4 R2 concurrency and configuration regressions", () => {
  const nowMs = Date.parse("2026-12-05T02:00:05Z");

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function jobFixture(id: string, cron = "0 23 * * *"): JobConfig {
    return { id, name: id, repo: `octo/${id}`, workflow: "daily.yml", cron, keepAlive: false };
  }

  function createGate() {
    let signalStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    return {
      started,
      release,
      async wait() {
        signalStarted();
        await released;
      },
    };
  }

  it("rejects an uncommitted journal written after deletion when the same target is recreated", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const job = jobFixture("daily", "0 10 * * *");
    const original = (await replaceHubConfig(env, { jobs: [job] })).jobs[0]!;
    const intentWrite = createGate();
    const put = kv.put.bind(kv);
    vi.spyOn(kv, "put").mockImplementation(async (key, value) => {
      if (key.startsWith(`${CRON_DISPATCH_JOURNAL_KEY}:`)) await intentWrite.wait();
      await put(key, value);
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input).endsWith("/dispatches")
        ? new Response(null, { status: 204 })
        : Response.json({ workflow_runs: [] }),
    );

    const tick = runScheduledTick(env, nowMs);
    const crash = expect(tick).rejects.toThrow(`Simulated KV write failure on ${HUB_STATE_KV_KEY}`);
    await intentWrite.started;
    const rawJournal = kv.store.get(CRON_DISPATCH_JOURNAL_KEY)!;
    try {
      await removeManagedJob(env, job.id);
      expect(kv.store.get(CRON_DISPATCH_JOURNAL_KEY)).toBeUndefined();
      await removeManagedJob(env, job.id);
      // Simulate the old manifest becoming visible again before the delayed slot write.
      await kv.put(CRON_DISPATCH_JOURNAL_KEY, rawJournal);
      kv.failNextPutKey = HUB_STATE_KV_KEY;
    } finally {
      intentWrite.release();
    }
    await crash;

    const journal = JSON.parse(rawJournal) as { batch: { batchId: string }; intentCount: number };
    expect(journal.intentCount).toBe(1);
    const intentKey = cronItemIntentKey(journal.batch.batchId, 0);
    const intent = JSON.parse(kv.store.get(intentKey)!) as {
      item: { generation?: number };
      occurrence: { generation?: number };
    };
    expect(intent.item.generation).toBe(original.generation);
    expect(intent.occurrence.generation).toBe(original.generation);
    expect((await loadHubState(env)).firedMap[`${CRON_JOURNAL_DONE_PREFIX}${journal.batch.batchId}`]).toBeUndefined();

    const recreated = (await upsertManagedJobs(env, [{ ...job, cron: "0 23 * * *" }])).config.jobs[0]!;
    expect(recreated.generation).toBeGreaterThan(original.generation!);
    expect(kv.store.get(CRON_DISPATCH_JOURNAL_KEY)).toBe(rawJournal);
    const recovery = await runScheduledTick(env, nowMs + 5 * 60_000);
    const state = await loadHubState(env);
    expect(kv.store.get(CRON_DISPATCH_JOURNAL_KEY)).toBeUndefined();
    expect(kv.store.get(intentKey)).toBeUndefined();
    expect(recovery.dispatchedJobs).toEqual([]);
    expect(state.activeBatches).toEqual([]);
    expect(state.firedMap[job.id]).toBeUndefined();
    expect(state.firedMap[`${CRON_RECEIPT_PREFIX}${Math.floor(nowMs / 60_000) * 60_000}:${job.id}`]).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["upsert", "replace"] as const)("resumes cleanup on an identical %s retry and rejects untargeted deferred work", async (mode) => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const job = jobFixture("daily");
    const original = (await replaceHubConfig(env, { jobs: [job] })).jobs[0]!;
    const replacement = { ...job, ref: "release" };
    const mutate = () => mode === "upsert"
      ? upsertManagedJobs(env, [replacement], { targetId: job.id })
      : replaceHubConfig(env, { jobs: [replacement] });
    const legacyMeta = JSON.stringify({
      deferredDispatches: [{ jobId: job.id, matchedMinuteMs: nowMs - 60_000 }],
      deferredOverflow: [[job.id, nowMs - 120_000]],
    });
    await kv.put(KEEPALIVE_META_KV_KEY, legacyMeta);
    await saveHubState(env, {
      firedMap: { [job.id]: nowMs },
      firedJobGenerations: { [job.id]: original.generation! },
      pausedJobs: [job.id],
      activeBatches: [],
      latestRuns: {},
    }, nowMs);

    kv.failNextPutKey = KEEPALIVE_META_KV_KEY;
    await expect(mutate()).rejects.toThrow(`Simulated KV write failure on ${KEEPALIVE_META_KV_KEY}`);
    const failed = await loadHubConfig(env);
    expect(failed.pendingCleanupJobIds).toEqual([job.id]);
    expect(failed.jobs[0]?.generation).toBeGreaterThan(original.generation!);
    expect(kv.store.get(KEEPALIVE_META_KV_KEY)).toBe(legacyMeta);

    await mutate();
    const retried = await loadHubConfig(env);
    expect(retried.pendingCleanupJobIds).toBeUndefined();
    expect(retried.jobs[0]?.generation).toBe(failed.jobs[0]?.generation);
    expect((await loadHubState(env)).pausedJobs).toEqual([]);
    expect((await loadHubState(env)).firedMap[job.id]).toBeUndefined();
    expect(await kv.get(KEEPALIVE_META_KV_KEY, "json")).toEqual({ deferredDispatches: [] });

    // Simulate an older keepalive snapshot becoming visible after cleanup.
    await kv.put(KEEPALIVE_META_KV_KEY, legacyMeta);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    expect((await runScheduledTick(env, nowMs)).dispatchedJobs).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await kv.get(KEEPALIVE_META_KV_KEY, "json")).toMatchObject({ deferredDispatches: [] });
  });

  it.each(["cron", "http"] as const)("skips the second job in a %s batch when it changes during the first dispatch", async (source) => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const config = await replaceHubConfig(env, {
      jobs: [jobFixture("first", "0 10 * * *"), jobFixture("second", "0 10 * * *")],
    });
    const firstDispatch = createGate();
    const dispatches: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (!url.endsWith("/dispatches")) throw new Error(`Unexpected fetch: ${url}`);
      dispatches.push(url);
      if (url.includes("/octo/first/")) await firstDispatch.wait();
      return new Response(null, { status: 204 });
    });

    const result = source === "cron"
      ? runScheduledTick(env, nowMs, { subrequestLimit: 2 }).then((tick) => {
          expect(tick.dispatchedJobs).toEqual(["first"]);
        })
      : triggerManualBatch({ env, jobs: config.jobs, source, nowMs, subrequestLimit: 2 }).then((manual) => {
          expect(manual.accepted).toBe(1);
          expect(manual.skipped).toBe(1);
          expect(manual.skippedJobIds).toEqual(["second"]);
          expect(manual.unattemptedJobIds).toEqual([]);
        });
    await firstDispatch.started;
    try {
      if (source === "cron") {
        await upsertManagedJobs(env, [{ ...config.jobs[1]!, ref: "release" }], { targetId: "second" });
      } else {
        await removeManagedJob(env, "second");
      }
    } finally {
      firstDispatch.release();
    }
    await result;

    expect(dispatches).toEqual(["https://api.github.com/repos/octo/first/actions/workflows/daily.yml/dispatches"]);
    const state = await loadHubState(env);
    expect(state.activeBatches.flatMap((batch) => batch.items.map((item) => item.jobId))).toEqual(["first"]);
    expect(state.firedMap.second).toBeUndefined();
    expect(Object.keys(state.firedMap).some((key) => key.startsWith(CRON_RECEIPT_PREFIX) && key.endsWith(":second"))).toBe(false);
  });

  it("drops a manual failure digest when the job is deleted during dispatch", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const { jobs } = await replaceHubConfig(env, { jobs: [jobFixture("daily")] });
    const dispatch = createGate();
    const telegramSends: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/dispatches")) {
        await dispatch.wait();
        return new Response("Forbidden", { status: 403 });
      }
      telegramSends.push(url);
      return Response.json({ ok: true });
    });

    const pending = triggerManualBatch({ env, jobs, source: "http", nowMs });
    await dispatch.started;
    try {
      await removeManagedJob(env, "daily");
    } finally {
      dispatch.release();
    }

    const result = await pending;
    expect(result.failed).toBe(1);
    expect(result.batch.items).toEqual([]);
    expect(telegramSends).toEqual([]);
    const state = await loadHubState(env);
    expect(state.latestRuns.daily).toBeUndefined();
    expect(state.activeBatches).toEqual([]);
  });

  it("revalidates the state commit after a keepalive write overlaps job deletion", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    await replaceHubConfig(env, {
      jobs: [jobFixture("first", "0 10 * * *"), jobFixture("deferred", "0 10 * * *")],
    });
    const keepaliveWrite = createGate();
    const put = kv.put.bind(kv);
    vi.spyOn(kv, "put").mockImplementation(async (key, value) => {
      if (key === KEEPALIVE_META_KV_KEY) await keepaliveWrite.wait();
      await put(key, value);
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));

    const tick = runScheduledTick(env, nowMs, { subrequestLimit: 1 });
    await keepaliveWrite.started;
    try {
      await removeManagedJob(env, "first");
    } finally {
      keepaliveWrite.release();
    }
    await tick;

    const state = await loadHubState(env);
    expect(state.activeBatches).toEqual([]);
    expect(state.firedMap.first).toBeUndefined();
    expect(Object.keys(state.firedMap).some((key) => key.startsWith(CRON_RECEIPT_PREFIX) && key.endsWith(":first"))).toBe(false);
  });

  it("preserves a newer dispatch failure committed while polling an older run's logs", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const { jobs } = await replaceHubConfig(env, { jobs: [jobFixture("daily")] });
    const job = jobs[0]!;
    const dispatchedAt = new Date(nowMs - 60_000).toISOString();
    await saveHubState(env, {
      firedMap: {},
      pausedJobs: [],
      latestRuns: {},
      activeBatches: [{
        batchId: "older-run",
        source: "http",
        label: "Older run",
        createdAt: dispatchedAt,
        items: [{
          jobId: job.id,
          generation: job.generation,
          jobName: job.name,
          repo: job.repo,
          workflow: job.workflow,
          ref: "main",
          dispatchedAt,
          runId: 707,
          status: "running",
          conclusion: null,
          redeliverCount: 0,
          retryCount: 0,
          maxRetries: 0,
          timeoutMinutes: 75,
        }],
      }],
    }, nowMs);

    const logs = createGate();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/actions/runs/707")) {
        return Response.json({
          id: 707,
          run_attempt: 1,
          status: "completed",
          conclusion: "success",
          html_url: "https://github.com/octo/daily/actions/runs/707",
          created_at: dispatchedAt,
          updated_at: new Date(nowMs - 30_000).toISOString(),
        });
      }
      if (url.endsWith("/runs/707/attempts/1/jobs?per_page=10")) {
        await logs.wait();
        return Response.json({ jobs: [] });
      }
      if (url.endsWith("/dispatches")) return new Response("Forbidden", { status: 403 });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const poll = syncActiveBatchesNow(env, nowMs);
    await logs.started;
    let failure: HubPersistedState["latestRuns"][string] | undefined;
    try {
      const manual = await triggerManualBatch({ env, jobs, source: "http", nowMs: nowMs + 60_000 });
      expect(manual.failed).toBe(1);
      failure = (await loadHubState(env)).latestRuns.daily;
      expect(failure?.status).toBe("dispatch_failed");
    } finally {
      logs.release();
    }
    expect(await poll).toEqual({ completedBatches: 1, activeRemaining: 0 });
    expect((await loadHubState(env)).latestRuns.daily).toEqual(failure);
  });

  it("rejects conflicting schedules for one resolved batch ID without writing any jobs", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const first = jobFixture("daily");
    const putsBefore = kv.putCount;
    await expect(upsertManagedJobs(env, [
      first,
      { ...first, id: "another-id", repo: "OCTO/DAILY", cron: "0 22 * * *" },
    ])).rejects.toThrow(/Conflicting batch entries for job "daily"/);
    expect(kv.putCount).toBe(putsBefore);
  });

  it("preserves a newer expiry prompt when a pending scan writes its results", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const discovery = createGate();
    await saveWizardSession(env, { step: "awaiting_custom_cron", expiresAtMs: Date.now() + 60_000 });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("/user/repos")) {
        await discovery.wait();
        return Response.json([]);
      }
      return Response.json({ ok: true });
    });

    const scan = processTelegramCallback({
      id: "scan",
      data: "wiz:scan",
      from: { id: 777888 },
      message: { message_id: 1, chat: { id: 777888, type: "private" } },
    }, env);
    await discovery.started;
    const expiresAtMs = Date.now() + 120_000;
    try {
      const midSession = await loadWizardSession(env);
      expect(midSession.step).toBeUndefined();
      await saveWizardSession(env, { ...midSession, step: "awaiting_expiry", expiresAtMs });
    } finally {
      discovery.release();
    }

    await scan;
    expect(await loadWizardSession(env)).toMatchObject({
      step: "awaiting_expiry",
      expiresAtMs,
      scanCandidates: [],
      scanPage: 1,
      scanHasMore: false,
    });
  });
});

describe("PR #4 R1 hardening: journal/retarget/concurrent-delete hygiene, indeterminate/unattempted reporting, and bounded Telegram acks", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("P1-1: prevents cron dispatch journal from resurrecting deleted or recreated jobs and skips deleted jobs on crash recovery", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const t0 = Date.parse("2026-12-05T02:00:05Z"); // 10:00 Asia/Shanghai
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    try {
      await kv.put(
        DYNAMIC_JOBS_KV_KEY,
        JSON.stringify({
          timezone: "Asia/Shanghai",
          jobs: [
            {
              id: "daily",
              name: "Daily",
              repo: "octo/daily",
              workflow: "daily.yml",
              ref: "main",
              cron: "0 10 * * *",
              keepAlive: false,
            },
          ],
        }),
      );

      let dispatchCalls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/dispatches")) {
          dispatchCalls += 1;
          return new Response(null, { status: 204 });
        }
        if (url.includes("/actions/workflows/daily.yml/runs")) {
          return Response.json({ workflow_runs: [] });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      // 1. Scheduled dispatch writes cron journal + finalized marker in hub:state and cleans up
      // the transient journal keys once committed.
      let savedJournalSnapshot: string | undefined;
      let savedIntentSnapshot: string | undefined;
      const rawPut = kv.put.bind(kv);
      vi.spyOn(kv, "put").mockImplementation(async (key, value) => {
        if (key === CRON_DISPATCH_JOURNAL_KEY) {
          savedJournalSnapshot = value;
        } else if (key.startsWith(`${CRON_DISPATCH_JOURNAL_KEY}:`)) {
          savedIntentSnapshot = value;
        }
        await rawPut(key, value);
      });

      const tick1 = await runScheduledTick(env, t0);
      expect(tick1.dispatchedJobs).toEqual(["daily"]);
      expect(dispatchCalls).toBe(1);
      expect(savedJournalSnapshot).toBeTruthy();
      expect(kv.store.get(CRON_DISPATCH_JOURNAL_KEY)).toBeUndefined();
      const journalBeforeDelete = JSON.parse(savedJournalSnapshot!) as {
        batch: { batchId: string };
      };
      const intentKey = cronItemIntentKey(journalBeforeDelete.batch.batchId, 0);
      expect(savedIntentSnapshot).toBeTruthy();
      expect(kv.store.get(intentKey)).toBeUndefined();
      const stateAfterTick1 = await loadHubState(env);
      expect(
        stateAfterTick1.firedMap[`${CRON_JOURNAL_DONE_PREFIX}${journalBeforeDelete.batch.batchId}`],
      ).toBe(t0);

      // 2. Replay a manifest and slot left by interrupted journal cleanup.
      await kv.put(CRON_DISPATCH_JOURNAL_KEY, savedJournalSnapshot!);
      await kv.put(intentKey, savedIntentSnapshot!);
      await removeManagedJob(env, "daily");
      expect(kv.store.get(CRON_DISPATCH_JOURNAL_KEY)).toBeUndefined();
      expect(kv.store.get(intentKey)).toBeUndefined();

      // A retry also clears an old manifest whose slot has already been removed.
      await kv.put(CRON_DISPATCH_JOURNAL_KEY, savedJournalSnapshot!);
      await removeManagedJob(env, "daily");
      expect(kv.store.get(CRON_DISPATCH_JOURNAL_KEY)).toBeUndefined();

      // 3. Replay the committed journal and recreate the same target with a future schedule.
      await kv.put(CRON_DISPATCH_JOURNAL_KEY, savedJournalSnapshot!);
      await kv.put(intentKey, savedIntentSnapshot!);
      await upsertManagedJobs(env, [
        {
          id: "daily",
          name: "Daily Recreated",
          repo: "octo/daily",
          workflow: "daily.yml",
          ref: "main",
          cron: "0 23 * * *",
          keepAlive: false,
        },
      ]);

      const tick2 = await runScheduledTick(env, t0 + 5 * 60_000);
      expect(tick2.dispatchedJobs).toEqual([]);
      expect(tick2.activeBatchesRemaining).toBe(0);
      expect(dispatchCalls).toBe(1);

      // 4. Uncommitted crash journal for a deleted job (no finalized marker yet) must NOT
      // recreate fire markers or trackers when the job is missing from config!
      await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs: [] }));
      await saveHubState(
        env,
        { firedMap: {}, pausedJobs: [], activeBatches: [], latestRuns: {} },
        t0 + 10 * 60_000,
      );
      await kv.put(
        CRON_DISPATCH_JOURNAL_KEY,
        JSON.stringify({
          batch: {
            batchId: "cron-uncommitted-crash",
            source: "cron",
            label: "crash",
            createdAt: new Date(t0 + 10 * 60_000).toISOString(),
            items: [
              {
                jobId: "ghost",
                jobName: "Ghost",
                repo: "octo/ghost",
                workflow: "ghost.yml",
                ref: "main",
                dispatchedAt: new Date(t0 + 10 * 60_000).toISOString(),
                status: "dispatched",
                conclusion: null,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 1,
                timeoutMinutes: 75,
              },
            ],
          },
          occurrences: [{ jobId: "ghost", matchedMinuteMs: t0 + 10 * 60_000 }],
        }),
      );

      const tick3 = await runScheduledTick(env, t0 + 15 * 60_000);
      expect(tick3.activeBatchesRemaining).toBe(0);
      const stateAfterTick3 = await loadHubState(env);
      expect(stateAfterTick3.firedMap.ghost).toBeUndefined();
      expect(Object.keys(stateAfterTick3.firedMap)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("P1-2: cleans runtime state on targetId retargeting, ref changes, wiz:import, and AI remove_job retries, and target-binds deferred occurrences", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const t0 = Date.parse("2026-12-05T02:00:05Z"); // 10:00 Asia/Shanghai
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    try {
      // Part A: Defer `daily` under subrequestLimit=1, then retarget via targetId -> cleanup clears deferred occurrence,
      // AND an uncleaned target-bound deferred occurrence (including overflow) is skipped on ref change!
      await kv.put(
        DYNAMIC_JOBS_KV_KEY,
        JSON.stringify({
          timezone: "Asia/Shanghai",
          jobs: [
            { id: "first", name: "First", repo: "octo/first", workflow: "first.yml", ref: "main", cron: "0 10 * * *", keepAlive: false },
            { id: "daily", name: "Daily", repo: "octo/old-repo", workflow: "daily.yml", ref: "main", cron: "0 10 * * *", keepAlive: false },
          ],
        }),
      );

      const dispatchedTargets: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/dispatches")) {
          dispatchedTargets.push(url);
          return new Response(null, { status: 204 });
        }
        return Response.json({ workflow_runs: [] });
      });

      const tickDefer = await runScheduledTick(env, t0, { subrequestLimit: 1 });
      expect(tickDefer.dispatchedJobs).toEqual(["first"]);
      const kaAfterDefer = JSON.parse(kv.store.get(KEEPALIVE_META_KV_KEY)!) as {
        deferredDispatches: Array<{ jobId: string; repo?: string; workflow?: string; ref?: string }>;
      };
      expect(kaAfterDefer.deferredDispatches).toHaveLength(1);
      expect(kaAfterDefer.deferredDispatches[0]).toMatchObject({
        jobId: "daily",
        repo: "octo/old-repo",
        workflow: "daily.yml",
        ref: "main",
      });

      // Retarget `daily` to a different repo with a future cron via explicit targetId.
      await upsertManagedJobs(
        env,
        [
          {
            id: "daily",
            name: "Daily Replaced",
            repo: "octo/new-repo",
            workflow: "daily.yml",
            ref: "main",
            cron: "0 23 * * *",
            keepAlive: false,
          },
        ],
        { targetId: "daily" },
      );
      const kaAfterRetarget = JSON.parse(kv.store.get(KEEPALIVE_META_KV_KEY)!) as {
        deferredDispatches: Array<{ jobId: string }>;
      };
      expect(kaAfterRetarget.deferredDispatches).toEqual([]);

      // Even if a stale target-bound deferred entry (and overflow entry) survived transient failure
      // when `ref` changed (`main` -> `release`), scheduler MUST skip it instead of dispatching!
      await upsertManagedJobs(env, [
        {
          id: "daily",
          name: "Daily Ref Change",
          repo: "octo/new-repo",
          workflow: "daily.yml",
          ref: "release",
          cron: "0 23 * * *",
          keepAlive: false,
        },
      ]);
      await kv.put(
        KEEPALIVE_META_KV_KEY,
        JSON.stringify({
          lastChecked: {},
          sweepStateSaved: false,
          pendingRescuedNotices: [],
          deferredDispatches: [
            {
              jobId: "daily",
              matchedMinuteMs: t0 - 5_000,
              repo: "octo/new-repo",
              workflow: "daily.yml",
              ref: "main",
            },
          ],
          deferredOverflow: [
            ["daily", t0 - 65_000, "octo/new-repo", "daily.yml", "main"],
          ],
          keepAliveDeferredTicks: 0,
          tightTurn: 0,
          deliveryTurn: 0,
        }),
      );
      dispatchedTargets.length = 0;
      const tickSkip = await runScheduledTick(env, t0 + 10 * 60_000);
      expect(tickSkip.dispatchedJobs).toEqual([]);
      expect(dispatchedTargets.filter((u) => u.includes("/octo/new-repo/"))).toEqual([]);

      // Part B: Full JSON replacement via `wiz:import` (`replaceHubConfig`) cleans removed & retargeted job state!
      await saveHubState(
        env,
        {
          firedMap: { first: t0, daily: t0, [`${CRON_RECEIPT_PREFIX}${t0}:first`]: t0 },
          pausedJobs: ["first"],
          latestRuns: {
            first: { jobId: "first", runId: 101, status: "completed", conclusion: "success", finishedAt: new Date(t0).toISOString() },
            daily: { jobId: "daily", runId: 102, status: "completed", conclusion: "success", finishedAt: new Date(t0).toISOString() },
          },
          activeBatches: [],
        },
        t0,
      );
      await saveWizardSession(env, { step: "awaiting_import_json", expiresAtMs: t0 + 60_000 });
      const importEnv = createEnv(kv);
      vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true }));
      await sendWebhookUpdate(importEnv, {
        update_id: 9101,
        message: {
          message_id: 101,
          chat: { id: 777888, type: "private" },
          text: JSON.stringify({
            timezone: "Asia/Shanghai",
            jobs: [
              {
                id: "daily",
                name: "Daily Retargeted In Import",
                repo: "octo/new-repo",
                workflow: "daily.yml",
                ref: "v2",
                cron: "0 23 * * *",
              },
            ],
          }),
        },
      });
      const stateAfterImport = await loadHubState(env);
      expect(stateAfterImport.latestRuns.first).toBeUndefined();
      expect(stateAfterImport.latestRuns.daily).toBeUndefined();
      expect(stateAfterImport.pausedJobs).toEqual([]);
      expect(stateAfterImport.firedMap.first).toBeUndefined();
      expect(stateAfterImport.firedMap.daily).toBeUndefined();

      // Part C: AI `remove_job` retry on an UNPAUSED job completes full runtime cleanup after transient `hub:state` failure!
      await kv.put(
        DYNAMIC_JOBS_KV_KEY,
        JSON.stringify({
          timezone: "Asia/Shanghai",
          jobs: [
            { id: "ai-unpaused", name: "AI Unpaused", repo: "octo/ai", workflow: "ai.yml", cron: "0 8 * * *" },
          ],
        }),
      );
      await saveHubState(
        env,
        {
          firedMap: { "ai-unpaused": t0, [`${CRON_RECEIPT_PREFIX}${t0}:ai-unpaused`]: t0 },
          pausedJobs: [], // Explicitly NOT paused!
          latestRuns: {
            "ai-unpaused": {
              jobId: "ai-unpaused",
              runId: 303,
              status: "completed",
              conclusion: "success",
              finishedAt: new Date(t0).toISOString(),
            },
          },
          activeBatches: [],
        },
        t0,
      );
      await kv.put(
        KEEPALIVE_META_KV_KEY,
        JSON.stringify({
          lastChecked: {},
          sweepStateSaved: false,
          pendingRescuedNotices: [],
          deferredDispatches: [{ jobId: "ai-unpaused", matchedMinuteMs: t0 }],
          keepAliveDeferredTicks: 0,
          tightTurn: 0,
          deliveryTurn: 0,
        }),
      );
      const aiPlan: AiConfigPlan = {
        planId: "plan-r1-retry-cleanup",
        engine: "builtin-nlp",
        summary: "移除 ai-unpaused",
        actions: [{ type: "remove_job", jobId: "ai-unpaused", jobName: "AI Unpaused" }],
        createdAtMs: t0,
      };
      kv.failNextPutKey = HUB_STATE_KV_KEY;
      await expect(applyAiConfigPlan(env, aiPlan)).rejects.toThrow("Simulated KV write failure");
      const failedConfig = await loadHubConfig(env);
      expect(failedConfig.jobs).toEqual([]);
      expect(failedConfig.pendingCleanupJobIds).toEqual(["ai-unpaused"]);
      expect(kv.store.get(`${AI_DONE_KV_PREFIX}${aiPlan.planId}`)).toBeUndefined();
      expect((await loadHubState(env)).latestRuns["ai-unpaused"]).toBeDefined();

      // Retry completes hub:state cleanup and writes receipt even though job was unpaused & already removed from config!
      vi.setSystemTime(t0 + 1000);
      const retryApplied = await applyAiConfigPlan(env, aiPlan);
      expect(retryApplied.alreadyApplied).toBe(false);
      expect(retryApplied.appliedCount).toBe(1);
      expect(retryApplied.config.pendingCleanupJobIds).toBeUndefined();
      const stateAfterAiRetry = await loadHubState(env);
      expect(stateAfterAiRetry.latestRuns["ai-unpaused"]).toBeUndefined();
      expect(stateAfterAiRetry.firedMap["ai-unpaused"]).toBeUndefined();
      expect(stateAfterAiRetry.firedMap[`${CRON_RECEIPT_PREFIX}${t0}:ai-unpaused`]).toBeUndefined();
      expect(kv.store.get(`${AI_DONE_KV_PREFIX}${aiPlan.planId}`)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P1-3: aborts auto-retry and avoids restoring latestRuns/activeBatches when a job is deleted while a poll is in flight", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const t0 = Date.parse("2026-12-05T03:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    try {
      // Scenario A: Job deleted while `getWorkflowRun` is held open; GitHub then returns retriable failure!
      await kv.put(
        DYNAMIC_JOBS_KV_KEY,
        JSON.stringify({
          timezone: "Asia/Shanghai",
          jobs: [
            { id: "flaky", name: "Flaky", repo: "octo/flaky", workflow: "flaky.yml", ref: "main", cron: "0 8 * * *", maxRetries: 2, keepAlive: false },
          ],
        }),
      );
      await saveHubState(
        env,
        {
          firedMap: {},
          pausedJobs: [],
          latestRuns: {},
          activeBatches: [
            {
              batchId: "b-inflight-retry",
              source: "http",
              label: "inflight",
              createdAt: new Date(t0 - 30_000).toISOString(),
              items: [
                {
                  jobId: "flaky",
                  jobName: "Flaky",
                  repo: "octo/flaky",
                  workflow: "flaky.yml",
                  ref: "main",
                  dispatchedAt: new Date(t0 - 30_000).toISOString(),
                  status: "running",
                  conclusion: null,
                  runId: 901,
                  redeliverCount: 0,
                  retryCount: 0,
                  maxRetries: 2,
                  timeoutMinutes: 75,
                },
              ],
            },
          ],
        },
        t0,
      );

      let releaseRunLookup!: () => void;
      let runLookupStarted!: () => void;
      const runLookupReady = new Promise<void>((r) => { runLookupStarted = r; });
      const runLookupGate = new Promise<void>((r) => { releaseRunLookup = r; });
      let rerunCalls = 0;

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/actions/runs/901")) {
          runLookupStarted();
          await runLookupGate;
          return Response.json({
            id: 901,
            run_attempt: 1,
            head_branch: "main",
            event: "workflow_dispatch",
            status: "completed",
            conclusion: "failure",
            html_url: "https://github.com/octo/flaky/actions/runs/901",
            created_at: new Date(t0 - 25_000).toISOString(),
            updated_at: new Date(t0 - 2_000).toISOString(),
          });
        }
        if (url.endsWith("/rerun-failed-jobs")) {
          rerunCalls += 1;
          return new Response(null, { status: 201 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const syncPromise = syncActiveBatchesNow(env, t0);
      await runLookupReady;
      // Delete job concurrently while poll is waiting on GitHub!
      await removeManagedJob(env, "flaky");
      releaseRunLookup();
      const syncResA = await syncPromise;

      expect(rerunCalls).toBe(0);
      expect(syncResA).toEqual({ completedBatches: 0, activeRemaining: 0 });
      const afterA = await loadHubState(env);
      expect(afterA.latestRuns.flaky).toBeUndefined();
      expect(afterA.activeBatches).toEqual([]);
      expect(afterA.firedMap[`${RUN_CLAIM_PREFIX}901`]).toBeTypeOf("number");

      // Scenario B: Job deleted mid-log-fetch for a completed success run -> must NOT restore latestRuns or send digest!
      const envWithTg = createEnv(kv);
      await kv.put(
        DYNAMIC_JOBS_KV_KEY,
        JSON.stringify({
          timezone: "Asia/Shanghai",
          jobs: [
            { id: "finishing", name: "Finishing", repo: "octo/fin", workflow: "fin.yml", ref: "main", cron: "0 8 * * *", keepAlive: false },
          ],
        }),
      );
      await saveHubState(
        envWithTg,
        {
          firedMap: {},
          pausedJobs: [],
          latestRuns: {},
          activeBatches: [
            {
              batchId: "b-inflight-log",
              source: "http",
              label: "inflight-log",
              createdAt: new Date(t0 - 30_000).toISOString(),
              items: [
                {
                  jobId: "finishing",
                  jobName: "Finishing",
                  repo: "octo/fin",
                  workflow: "fin.yml",
                  ref: "main",
                  dispatchedAt: new Date(t0 - 30_000).toISOString(),
                  status: "running",
                  conclusion: null,
                  runId: 902,
                  redeliverCount: 0,
                  retryCount: 0,
                  maxRetries: 0,
                  timeoutMinutes: 75,
                },
              ],
            },
          ],
        },
        t0,
      );

      let releaseLogFetch!: () => void;
      let logFetchStarted!: () => void;
      const logFetchReady = new Promise<void>((r) => { logFetchStarted = r; });
      const logFetchGate = new Promise<void>((r) => { releaseLogFetch = r; });
      let tgSends = 0;

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/actions/runs/902")) {
          return Response.json({
            id: 902,
            run_attempt: 1,
            head_branch: "main",
            event: "workflow_dispatch",
            status: "completed",
            conclusion: "success",
            html_url: "https://github.com/octo/fin/actions/runs/902",
            created_at: new Date(t0 - 25_000).toISOString(),
            updated_at: new Date(t0 - 1_000).toISOString(),
          });
        }
        if (url.endsWith("/runs/902/attempts/1/jobs?per_page=10")) {
          logFetchStarted();
          await logFetchGate;
          return Response.json({ jobs: [] });
        }
        if (url.includes("api.telegram.org")) {
          tgSends += 1;
          return Response.json({ ok: true });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const syncB = syncActiveBatchesNow(envWithTg, t0);
      await logFetchReady;
      await removeManagedJob(envWithTg, "finishing");
      releaseLogFetch();
      const syncResB = await syncB;

      expect(syncResB).toEqual({ completedBatches: 0, activeRemaining: 0 });
      expect(tgSends).toBe(0);
      const afterB = await loadHubState(envWithTg);
      expect(afterB.latestRuns.finishing).toBeUndefined();
      expect(afterB.activeBatches).toEqual([]);
      expect(afterB.firedMap[`${RUN_CLAIM_PREFIX}902`]).toBeTypeOf("number");
    } finally {
      vi.useRealTimers();
    }
  });

  it("P1-4 & P2-1: counts indeterminate dispatches separately from confirmed accepted and returns unattempted job IDs honestly", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const t0 = Date.parse("2026-12-05T04:00:00Z");

    const jobs: JobConfig[] = [
      { id: "j-ok", name: "OK", repo: "octo/j1", workflow: "ok.yml", cron: "0 1 1 1 *", keepAlive: false },
      { id: "j-504", name: "Timeout", repo: "octo/j2", workflow: "slow.yml", cron: "0 1 1 1 *", keepAlive: false },
      { id: "j-403", name: "Denied", repo: "octo/j3", workflow: "fail.yml", cron: "0 1 1 1 *", keepAlive: false },
      { id: "j-cap-1", name: "Cap 1", repo: "octo/j4", workflow: "c1.yml", cron: "0 1 1 1 *", keepAlive: false },
      { id: "j-cap-2", name: "Cap 2", repo: "octo/j5", workflow: "c2.yml", cron: "0 1 1 1 *", keepAlive: false },
    ];
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs }));

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/ok.yml/dispatches")) return new Response(null, { status: 204 });
      if (url.includes("/slow.yml/dispatches")) return new Response("Gateway Timeout", { status: 504 });
      if (url.includes("/fail.yml/dispatches")) return new Response("Forbidden", { status: 403 });
      if (url.endsWith("/dispatches")) return new Response(null, { status: 204 });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const manual = await triggerManualBatch({
      env,
      jobs,
      source: "http",
      nowMs: t0,
      subrequestLimit: 3,
    });
    expect(manual.ok).toBe(true);
    expect(manual.accepted).toBe(1);
    expect(manual.indeterminate).toBe(1);
    expect(manual.failed).toBe(1);
    expect(manual.unattempted).toBe(2);
    expect(manual.unattemptedJobIds).toEqual(["j-cap-1", "j-cap-2"]);
    expect(manual.deferred).toBe(2);
    // Indeterminate item stays tracked as "dispatched" for reconciliation, while NOT counted in confirmed `accepted`.
    expect(manual.batch.items.find((i) => i.jobId === "j-504")?.status).toBe("dispatched");
    expect(manual.batch.items.find((i) => i.jobId === "j-403")?.status).toBe("dispatch_failed");

    // REST /api/trigger surfaces indeterminate & unattempted fields cleanly.
    const apiRes = await apiRequest(env, "/api/trigger", {
      method: "POST",
      body: JSON.stringify({}),
    });
    const apiBody = (await apiRes.json()) as {
      accepted: number;
      indeterminate: number;
      failed: number;
      unattempted: number;
      unattemptedJobIds: string[];
    };
    expect(apiBody).toMatchObject({
      accepted: 3,
      indeterminate: 1,
      failed: 1,
      unattempted: 0,
      unattemptedJobIds: [],
    });

    // Telegram `/run all` with 1 indeterminate (504) + 1 failed (403) reports 0 confirmed accepted & 1 待确认.
    const tgEnv = createEnv(kv);
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs: [jobs[1]!, jobs[2]!] }));
    const tgTexts: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/sendMessage")) {
        tgTexts.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (url.includes("/slow.yml/dispatches")) return new Response("Gateway Timeout", { status: 504 });
      if (url.includes("/fail.yml/dispatches")) return new Response("Forbidden", { status: 403 });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    await processTelegramCommand("/run all", "777888", tgEnv, undefined, t0);
    expect(tgTexts.at(-1)).toContain("已确认受理 <b>0/2</b>");
    expect(tgTexts.at(-1)).toContain("待确认 1 个");
    expect(tgTexts.at(-1)).toContain("失败 1 个");
    expect(tgTexts.at(-1)).not.toContain("配额延后");
  });

  it("P1-5: clears awaiting_custom_cron immediately when Cancel (wiz:scan) is clicked even while scan is pending or PAT is missing", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const t0 = Date.parse("2026-12-05T05:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    try {
      const cand: DiscoveredWorkflowCandidate = {
        repo: "octo/demo",
        repoPrivate: false,
        defaultBranch: "main",
        workflowFile: "daily.yml",
        workflowName: "Daily",
        alreadyManaged: false,
        likelyCi: false,
      };
      await kv.put(`${AI_PLAN_KV_PREFIX}keep-plan-1`, JSON.stringify({ planId: "keep-plan-1", actions: [] }));
      await saveWizardSession(env, {
        step: "awaiting_custom_cron",
        expiresAtMs: t0 + 10 * 60_000,
        selectedCandidate: cand,
        scanCandidates: [cand],
      });

      let releaseDiscovery!: () => void;
      let discoveryStarted!: () => void;
      const discoveryReady = new Promise<void>((r) => { discoveryStarted = r; });
      const discoveryGate = new Promise<void>((r) => { releaseDiscovery = r; });
      const tgReplies: string[] = [];

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes("/user/repos")) {
          discoveryStarted();
          await discoveryGate;
          return Response.json([]);
        }
        if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) {
          tgReplies.push((JSON.parse(String(init?.body)) as { text: string }).text);
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true });
      });

      const scanPromise = processTelegramCallback(
        {
          id: "cb-cancel-scan",
          from: { id: 777888 },
          data: "wiz:scan",
          message: { message_id: 10, chat: { id: 777888, type: "private" } },
        },
        env,
        "https://hub.example.com",
        t0,
      );
      await discoveryReady;

      // BEFORE GitHub discovery resolves, `session.step` is ALREADY cleared while scanCandidates & ai:plan:* survive!
      const midSession = await loadWizardSession(env);
      expect(midSession.step).toBeUndefined();
      expect(midSession.selectedCandidate).toBeUndefined();
      expect(midSession.scanCandidates).toEqual([cand]);
      expect(kv.store.get(`${AI_PLAN_KV_PREFIX}keep-plan-1`)).toBeTruthy();

      // Sending a valid cron via webhook while discovery is still in flight is NOT intercepted by awaiting_custom_cron!
      await sendWebhookUpdate(env, {
        update_id: 9201,
        message: {
          message_id: 102,
          chat: { id: 777888, type: "private" },
          text: "45 8 * * *",
        },
      });
      const createdPlanKeys = Array.from(kv.store.keys()).filter(
        (k) => k.startsWith(AI_PLAN_KV_PREFIX) && k !== `${AI_PLAN_KV_PREFIX}keep-plan-1`,
      );
      expect(createdPlanKeys).toEqual([]);

      releaseDiscovery();
      await scanPromise;

      // Also verify missing-PAT early exit on `wiz:scan` still clears `awaiting_custom_cron`!
      const envNoPat = createEnv(kv, { GITHUB_PAT: undefined });
      await saveWizardSession(envNoPat, {
        step: "awaiting_custom_cron",
        expiresAtMs: t0 + 10 * 60_000,
        selectedCandidate: cand,
        scanCandidates: [cand],
      });
      await processTelegramCallback(
        {
          id: "cb-cancel-nopat",
          from: { id: 777888 },
          data: "wiz:scan",
          message: { message_id: 11, chat: { id: 777888, type: "private" } },
        },
        envNoPat,
        "https://hub.example.com",
        t0 + 2000,
      );
      const afterNoPat = await loadWizardSession(envNoPat);
      expect(afterNoPat.step).toBeUndefined();
      expect(afterNoPat.scanCandidates).toEqual([cand]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-2 & P2-7: rejects ambiguous/conflicting canonical target writes and duplicate strict imports while returning deduplicated writtenCount", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);

    // Seed two legacy jobs sharing the same canonical target directly into KV.
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [
          { id: "hourly", name: "Hourly", repo: "octo/demo", workflow: "daily.yml", cron: "0 * * * *" },
          { id: "nightly", name: "Nightly", repo: "OCTO/DEMO", workflow: "daily.yml", cron: "0 23 * * *" },
          { id: "other", name: "Other", repo: "octo/other", workflow: "other.yml", cron: "0 9 * * *" },
        ],
      }),
    );

    // Lenient read still loads legacy duplicates without breaking.
    expect((await loadHubConfig(env)).jobs).toHaveLength(3);

    // Ambiguous non-targetId write with a new id MUST throw.
    await expect(
      upsertManagedJobs(env, [
        { id: "new-dup", name: "Dup", repo: "Octo/Demo", workflow: "daily.yml", cron: "0 8 * * *" },
      ]),
    ).rejects.toThrow(/Ambiguous workflow target/i);

    // Exact existing id resolves unambiguously.
    const exactUpdate = await upsertManagedJobs(env, [
      { id: "hourly", name: "Hourly Updated", repo: "octo/demo", workflow: "daily.yml", cron: "15 * * * *" },
    ]);
    expect(exactUpdate.finalId).toBe("hourly");
    expect(exactUpdate.writtenCount).toBe(1);

    // Explicit `targetId` retargeting onto an already-managed target MUST throw.
    await expect(
      upsertManagedJobs(
        env,
        [{ id: "other", name: "Steal", repo: "OCTO/DEMO", workflow: "daily.yml", cron: "0 7 * * *" }],
        { targetId: "other" },
      ),
    ).rejects.toThrow(/already managed/i);

    // Full strict JSON replacement rejects duplicate canonical targets.
    await expect(
      replaceHubConfig(env, {
        timezone: "Asia/Shanghai",
        jobs: [
          { id: "a", name: "A", repo: "Octo/App", workflow: "ci.yml", cron: "0 8 * * *" },
          { id: "b", name: "B", repo: "octo/app", workflow: "ci.yml", cron: "0 9 * * *" },
        ],
      }),
    ).rejects.toThrow(/Duplicate workflow target/i);

    // Equivalent case variants share one persisted job and one written count.
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs: [] }));
    const batchResp = await apiRequest(env, "/api/jobs/batch", {
      method: "POST",
      body: JSON.stringify({
        jobs: [
          { id: "case-1", name: "Case Batch", repo: "Octo/Batch", workflow: "run.yml", cron: "0 8 * * *" },
          { id: "case-2", name: "Case Batch", repo: "octo/batch", workflow: "run.yml", cron: "0 8 * * *" },
        ],
      }),
    });
    expect(batchResp.status).toBe(200);
    const batchBody = (await batchResp.json()) as {
      ok: boolean;
      importedCount: number;
      writtenCount: number;
      assignedIds: string[];
      config: HubConfig;
    };
    expect(batchBody.importedCount).toBe(1);
    expect(batchBody.writtenCount).toBe(1);
    expect(batchBody.assignedIds).toEqual(["case-1", "case-1"]);
    expect(batchBody.config.jobs).toHaveLength(1);
    expect(batchBody.config.jobs[0]!.cron).toBe("0 8 * * *");
  });

  it("P2-3: invalidates cached pendingDigestChunks on deletion so removed job logs never leak on retry delivery", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const t0 = Date.parse("2026-12-05T06:00:00Z");
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    try {
      await kv.put(
        DYNAMIC_JOBS_KV_KEY,
        JSON.stringify({
          timezone: "Asia/Shanghai",
          jobs: [
            { id: "secret-job", name: "Secret Job", repo: "octo/secret", workflow: "s.yml", cron: "0 8 * * *", keepAlive: false },
            { id: "public-job", name: "Public Job", repo: "octo/public", workflow: "p.yml", cron: "0 8 * * *", keepAlive: false },
          ],
        }),
      );

      await saveHubState(
        env,
        {
          firedMap: {},
          pausedJobs: [],
          latestRuns: {},
          activeBatches: [
            {
              batchId: "b-cached-chunks",
              source: "cron",
              label: "mixed-settled",
              createdAt: new Date(t0 - 60_000).toISOString(),
              notifyAttempts: 1,
              pendingDigestChunks: [
                "CACHED CHUNK LEAK: SECRET_TOKEN_LOG_LINE and PUBLIC_OK_LOG",
              ],
              items: [
                {
                  jobId: "secret-job",
                  jobName: "Secret Job",
                  repo: "octo/secret",
                  workflow: "s.yml",
                  ref: "main",
                  dispatchedAt: new Date(t0 - 60_000).toISOString(),
                  completedAt: new Date(t0 - 10_000).toISOString(),
                  status: "completed",
                  conclusion: "success",
                  runId: 801,
                  logSummary: "SECRET_TOKEN_LOG_LINE",
                  redeliverCount: 0,
                  retryCount: 0,
                  maxRetries: 0,
                  timeoutMinutes: 75,
                },
                {
                  jobId: "public-job",
                  jobName: "Public Job",
                  repo: "octo/public",
                  workflow: "p.yml",
                  ref: "main",
                  dispatchedAt: new Date(t0 - 60_000).toISOString(),
                  completedAt: new Date(t0 - 10_000).toISOString(),
                  status: "completed",
                  conclusion: "success",
                  runId: 802,
                  logSummary: "PUBLIC_OK_LOG",
                  redeliverCount: 0,
                  retryCount: 0,
                  maxRetries: 0,
                  timeoutMinutes: 75,
                },
              ],
            } as HubPersistedState["activeBatches"][number],
          ],
        },
        t0,
      );

      await removeManagedJob(env, "secret-job");
      const stateAfterDel = await loadHubState(env);
      const remainingBatch = stateAfterDel.activeBatches[0] as HubPersistedState["activeBatches"][number] & {
        pendingDigestChunks?: string[];
        notifyAttempts?: number;
      };
      expect(remainingBatch.items.map((i) => i.jobId)).toEqual(["public-job"]);
      expect(remainingBatch.pendingDigestChunks).toBeUndefined();
      expect(remainingBatch.notifyAttempts).toBe(1);

      const sentDigests: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/sendMessage")) {
          sentDigests.push((JSON.parse(String(init?.body)) as { text: string }).text);
          return Response.json({ ok: true });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const syncRes = await syncActiveBatchesNow(env, t0 + 1000);
      expect(syncRes).toEqual({ completedBatches: 1, activeRemaining: 0 });
      expect(sentDigests).toHaveLength(1);
      expect(sentDigests[0]).toContain("PUBLIC_OK_LOG");
      expect(sentDigests[0]).not.toContain("SECRET_TOKEN_LOG_LINE");
      expect(sentDigests[0]).not.toContain("Secret Job");
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-4: distinguishes workflow and ref boundaries without '#' delimiter collision", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const t0 = Date.parse("2026-12-05T07:00:00Z");

    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [
          {
            id: "boundary",
            name: "Boundary",
            repo: "octo/demo",
            workflow: "daily.yml#release.yml",
            ref: "main",
            cron: "0 8 * * *",
            keepAlive: false,
          },
        ],
      }),
    );

    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {},
        activeBatches: [
          {
            batchId: "b-boundary",
            source: "http",
            label: "boundary",
            createdAt: new Date(t0 - 30_000).toISOString(),
            items: [
              {
                jobId: "boundary",
                jobName: "Boundary",
                repo: "octo/demo",
                workflow: "daily.yml",
                ref: "release.yml#main",
                dispatchedAt: new Date(t0 - 30_000).toISOString(),
                status: "running",
                conclusion: null,
                runId: 777,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 1,
                timeoutMinutes: 75,
              },
            ],
          },
        ],
      },
      t0,
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      throw new Error(`Unexpected fetch for boundary-mismatched tracker: ${String(input)}`);
    });

    const syncRes = await syncActiveBatchesNow(env, t0);
    expect(syncRes).toEqual({ completedBatches: 0, activeRemaining: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    const state = await loadHubState(env);
    expect(state.activeBatches).toEqual([]);
    expect(state.firedMap[`${RUN_CLAIM_PREFIX}777`]).toBeTypeOf("number");
  });

  it("P2-5: prevents a late completed run poll from overwriting a newer dispatch_failed in latestRuns", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const tFail = Date.parse("2026-12-05T08:02:00Z");
    const tOldComplete = Date.parse("2026-12-05T08:01:00Z");
    const tNow = Date.parse("2026-12-05T08:03:00Z");

    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [
          { id: "late-job", name: "Late Job", repo: "octo/late", workflow: "late.yml", ref: "main", cron: "0 8 * * *", keepAlive: false },
        ],
      }),
    );

    const newerDispatchFailure = {
      jobId: "late-job",
      status: "dispatch_failed" as const,
      conclusion: null,
      finishedAt: new Date(tFail).toISOString(),
      summary: "触发请求失败: HTTP 403",
      runSource: "scheduler" as const,
      repo: "octo/late",
      workflow: "late.yml",
      ref: "main",
    };

    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: { "late-job": newerDispatchFailure },
        activeBatches: [
          {
            batchId: "b-late-poll",
            source: "http",
            label: "late",
            createdAt: new Date(tOldComplete - 30_000).toISOString(),
            items: [
              {
                jobId: "late-job",
                jobName: "Late Job",
                repo: "octo/late",
                workflow: "late.yml",
                ref: "main",
                dispatchedAt: new Date(tOldComplete - 30_000).toISOString(),
                status: "running",
                conclusion: null,
                runId: 707,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
              },
            ],
          },
        ],
      },
      tNow,
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/actions/runs/707")) {
        return Response.json({
          id: 707,
          run_attempt: 1,
          head_branch: "main",
          event: "workflow_dispatch",
          status: "completed",
          conclusion: "success",
          html_url: "https://github.com/octo/late/actions/runs/707",
          created_at: new Date(tOldComplete - 20_000).toISOString(),
          updated_at: new Date(tOldComplete).toISOString(),
        });
      }
      if (url.endsWith("/runs/707/attempts/1/jobs?per_page=10")) {
        return Response.json({ jobs: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const syncRes = await syncActiveBatchesNow(env, tNow);
    expect(syncRes).toEqual({ completedBatches: 1, activeRemaining: 0 });
    const afterState = await loadHubState(env);
    expect(afterState.latestRuns["late-job"]).toEqual(newerDispatchFailure);
    expect(afterState.firedMap[`${RUN_CLAIM_PREFIX}707`]).toBeTypeOf("number");
  });

  it("retires a legacy cron occurrence when separate AI plans remove and recreate its job", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const nowMs = Date.parse("2026-12-05T09:00:00Z");
    const job = hygieneJob("recreated-job");
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "UTC", jobs: [job] }));

    const journal = createHygieneGate();
    const put = kv.put.bind(kv);
    let held = false;
    vi.spyOn(kv, "put").mockImplementation(async (key, value) => {
      if (key === CRON_DISPATCH_JOURNAL_KEY && !held) {
        held = true;
        await journal.hold();
      }
      await put(key, value);
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));

    const tick = runScheduledTick(env, nowMs, { subrequestLimit: 1 });
    await journal.entered;
    try {
      await applyAiConfigPlan(env, {
        planId: "remove-fixture",
        engine: "builtin-nlp",
        summary: "Remove job",
        createdAtMs: Date.now(),
        actions: [{ type: "remove_job", jobId: job.id, jobName: job.name }],
      });
      const recreated = await applyAiConfigPlan(env, {
        planId: "recreate-fixture",
        engine: "builtin-nlp",
        summary: "Recreate job",
        createdAtMs: Date.now(),
        actions: [{
          type: "upsert_job",
          job: { ...job, cron: "0 10 * * *" },
          expected: { mode: "insert" },
        }],
      });
      expect(recreated.config.jobs[0]?.generation).toBeGreaterThan(0);
    } finally {
      journal.release();
    }
    expect((await tick).dispatchedJobs).toEqual([]);
    expect((await runScheduledTick(env, nowMs + 8 * 60_000)).dispatchedJobs).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps retry progress from a sync while a manual failure digest is in flight", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const nowMs = Date.parse("2026-12-05T09:00:00Z");
    const older = new Date(nowMs - 60_000).toISOString();
    const retryJob = hygieneJob("retry-job");
    const manualJob = hygieneJob("manual-failure");
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "UTC", jobs: [retryJob, manualJob] }));
    await saveHubState(env, {
      firedMap: {},
      pausedJobs: [],
      latestRuns: {},
      activeBatches: [{
        batchId: "retry-batch",
        source: "http",
        label: "Retry batch",
        createdAt: older,
        items: [{
          jobId: retryJob.id,
          jobName: retryJob.name,
          repo: retryJob.repo,
          workflow: retryJob.workflow,
          ref: "main",
          dispatchedAt: older,
          status: "running",
          conclusion: null,
          runId: 707,
          redeliverCount: 0,
          retryCount: 0,
          maxRetries: 1,
          timeoutMinutes: 75,
        }],
      }],
    }, nowMs);

    const digest = createHygieneGate();
    let reruns = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/dispatches")) return Response.json({ message: "Dispatch rejected" }, { status: 422 });
      if (url.endsWith("/sendMessage")) {
        await digest.hold();
        return Response.json({ ok: true });
      }
      if (url.endsWith("/actions/runs/707")) {
        return Response.json({
          id: 707,
          run_attempt: 1,
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/octo/retry-job/actions/runs/707",
          created_at: older,
          updated_at: older,
        });
      }
      if (url.endsWith("/actions/runs/707/rerun-failed-jobs")) {
        reruns += 1;
        return Response.json({}, { status: 201 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const manual = triggerManualBatch({ env, jobs: [manualJob], source: "http", nowMs });
    await digest.entered;
    let afterSync: HubPersistedState["activeBatches"][number] | undefined;
    try {
      await syncActiveBatchesNow(env, nowMs + 1_000, { subrequestLimit: 2 });
      afterSync = (await loadHubState(env)).activeBatches.find((batch) => batch.batchId === "retry-batch");
      expect(afterSync?.items[0]).toMatchObject({
        retryCount: 1,
        rerunFromAttempt: 1,
        highestObservedAttempt: 1,
        status: "running",
      });
    } finally {
      digest.release();
    }
    expect((await manual).failed).toBe(1);
    expect((await loadHubState(env)).activeBatches.find((batch) => batch.batchId === "retry-batch")).toEqual(afterSync);
    await syncActiveBatchesNow(env, nowMs + 2_000, { subrequestLimit: 2 });
    expect(reruns).toBe(1);
  });

  it("recovers only preflight-passed cron intents after a failed state commit", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    env.TRIGGER_SECRET = "test-trigger-key";
    const nowMs = Date.parse("2026-12-05T09:00:00Z");
    const first = hygieneJob("cron-first");
    const second = hygieneJob("cron-second");
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "UTC", jobs: [first, second] }));

    const dispatch = createHygieneGate();
    const posts: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/dispatches")) {
        posts.push(url);
        if (posts.length === 1) await dispatch.hold();
        return new Response(null, { status: 204 });
      }
      return Response.json({ workflow_runs: [] });
    });

    const tick = runScheduledTick(env, nowMs, { subrequestLimit: 2 });
    const failedCommit = expect(tick).rejects.toThrow(`Simulated KV write failure on ${HUB_STATE_KV_KEY}`);
    await dispatch.entered;
    try {
      const response = await hygieneWorkerRequest(env, "/api/toggle", { jobId: second.id });
      expect(await response.json()).toMatchObject({ paused: true });
      kv.failNextPutKey = HUB_STATE_KV_KEY;
    } finally {
      dispatch.release();
    }
    await failedCommit;
    expect(posts).toHaveLength(1);

    // Exercise intent recovery while the later checkpoint is unavailable.
    const get = kv.get.bind(kv);
    vi.spyOn(kv, "get").mockImplementation((key, type) =>
      key === "hub:cron_dispatch_journal" ? Promise.resolve(null) : get(key, type),
    );
    const resumed = await hygieneWorkerRequest(env, "/api/toggle", { jobId: second.id });
    expect(await resumed.json()).toMatchObject({ paused: false });
    await runScheduledTick(env, nowMs + 8 * 60_000, { subrequestLimit: 3 });
    expect(posts.some((url) => url.includes("/repos/octo/cron-second/"))).toBe(false);
    const state = await loadHubState(env);
    expect(state.firedMap[`${CRON_RECEIPT_PREFIX}${nowMs}:${first.id}`]).toBeTypeOf("number");
    expect(state.firedMap[`${CRON_RECEIPT_PREFIX}${nowMs}:${second.id}`]).toBeUndefined();
  });

  it("keeps a pause on a replacement job when scheduled cleanup retries", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    env.TRIGGER_SECRET = "test-trigger-key";
    const nowMs = Date.parse("2026-12-05T09:00:00Z");
    const job = hygieneJob("retargeted-job");
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "UTC", jobs: [job] }));
    await kv.put(HUB_STATE_KV_KEY, JSON.stringify({
      firedMap: {},
      pausedJobs: [job.id],
      activeBatches: [],
      latestRuns: {},
    }));

    kv.failNextPutKey = HUB_STATE_KV_KEY;
    await expect(upsertManagedJobs(env, [{ ...job, repo: "octo/replacement" }], { targetId: job.id }))
      .rejects.toThrow(`Simulated KV write failure on ${HUB_STATE_KV_KEY}`);
    const pending = await loadHubConfig(env);
    expect(pending.pendingCleanupJobIds).toEqual([job.id]);
    const generation = pending.jobs[0]?.generation;
    expect(generation).toBeGreaterThan(0);

    const paused = await hygieneWorkerRequest(env, "/api/toggle", { jobId: job.id });
    expect(await paused.json()).toMatchObject({ paused: true });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    expect((await runScheduledTick(env, nowMs)).dispatchedJobs).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await loadHubConfig(env)).pendingCleanupJobIds).toBeUndefined();
    const state = await loadHubState(env);
    expect(state.pausedJobs).toContain(job.id);
    expect(state.pausedJobGenerations?.[job.id]).toBe(generation);
  });

  it("merges imported wizard flags into the session with the latest input prompt", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "UTC", jobs: [] }));
    const candidate: DiscoveredWorkflowCandidate = {
      repo: "octo/imported",
      repoPrivate: false,
      workflowName: "Daily",
      workflowFile: "daily.yml",
      defaultBranch: "main",
      alreadyManaged: false,
    };
    await saveWizardSession(env, { scanCandidates: [candidate] });

    const configWrite = createHygieneGate();
    const put = kv.put.bind(kv);
    vi.spyOn(kv, "put").mockImplementation(async (key, value) => {
      if (key === DYNAMIC_JOBS_KV_KEY) await configWrite.hold();
      await put(key, value);
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true }));

    const nowMs = Date.now();
    const importing = processTelegramCallback(
      {
        id: "batch-import",
        from: { id: 777888 },
        data: "wiz:batchall:0 9 * * *",
        message: { message_id: 99, chat: { id: 777888, type: "private" } },
      },
      env,
      "https://hub.example.com",
      nowMs,
    );
    await configWrite.entered;
    const selectedCandidate = { ...candidate, repo: "octo/selected" };
    const expiresAtMs = nowMs + 60_000;
    try {
      const current = await loadWizardSession(env);
      await saveWizardSession(env, {
        ...current,
        step: "awaiting_expiry",
        expiresAtMs,
        scanCandidates: [selectedCandidate, candidate],
        selectedCandidate,
      });
    } finally {
      configWrite.release();
    }
    await importing;
    expect(await loadWizardSession(env)).toMatchObject({
      step: "awaiting_expiry",
      expiresAtMs,
      selectedCandidate,
      scanCandidates: [selectedCandidate, { ...candidate, alreadyManaged: true }],
    });
  });

  it("reports a manual preflight skip separately from quota exclusions in Web and Telegram", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    env.TRIGGER_SECRET = "test-trigger-key";
    const nowMs = Date.parse("2026-12-05T09:00:00Z");
    const first = hygieneJob("manual-first");
    const second = hygieneJob("manual-second");
    const messages: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    async function removeDuringDispatch<T>(invoke: () => Promise<T>): Promise<T> {
      await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "UTC", jobs: [first, second] }));
      const dispatch = createHygieneGate();
      const posts: string[] = [];
      fetchSpy.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/dispatches")) {
          posts.push(url);
          if (posts.length === 1) await dispatch.hold();
          return new Response(null, { status: 204 });
        }
        if (/\/(?:sendMessage|editMessageText|answerCallbackQuery)$/.test(url)) {
          const body = JSON.parse(String(init?.body)) as { text?: string };
          if (body.text) messages.push(body.text);
          return Response.json({ ok: true });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });
      const running = invoke();
      await dispatch.entered;
      try {
        expect((await removeManagedJob(env, second.id)).removed).toBe(true);
      } finally {
        dispatch.release();
      }
      const result = await running;
      expect(posts).toHaveLength(1);
      expect(posts[0]).toContain("/repos/octo/manual-first/");
      return result;
    }

    const expected = {
      accepted: 1,
      skipped: 1,
      skippedJobIds: [second.id],
      unattempted: 0,
      unattemptedJobIds: [],
      deferred: 0,
    };
    const manual = await removeDuringDispatch(() => triggerManualBatch({
      env, jobs: [first, second], source: "http", nowMs,
    }));
    expect(manual).toMatchObject(expected);

    const response = await removeDuringDispatch(() => hygieneWorkerRequest(env, "/api/trigger", {}));
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject(expected);

    const dashboard = await (await hygieneWorkerRequest(env, "/")).text();
    const start = dashboard.indexOf("    async function triggerJob(jobId) {");
    const end = dashboard.indexOf("    async function toggleJob(jobId) {", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const triggerJob = new Function(
      "apiFetch", "showToast", "loadDashboard", "confirm",
      `${dashboard.slice(start, end)}\nreturn triggerJob;`,
    )(
      async () => result,
      (text: string) => messages.push(text),
      () => undefined,
      () => true,
    ) as (jobId?: string) => Promise<void>;
    await triggerJob();
    expect(messages.join("\n")).toContain(`因配置变更跳过 1 个（${second.id}）`);
    expect(messages.join("\n")).not.toMatch(/配额|上限|重试/);

    messages.length = 0;
    await removeDuringDispatch(() => processTelegramCommand(
      "/run all", "777888", env, "https://hub.example.com", nowMs,
    ));
    expect(messages.join("\n")).toContain(`以下任务因配置变更已跳过：<code>${second.id}</code>`);
    expect(messages.join("\n")).not.toMatch(/配额|上限|重试/);

    messages.length = 0;
    await removeDuringDispatch(() => processTelegramCallback(
      {
        id: "manual-run-all",
        from: { id: 777888 },
        data: "act:runall",
        message: { message_id: 99, chat: { id: 777888, type: "private" } },
      },
      env,
      "https://hub.example.com",
      nowMs,
    ));
    expect(messages.join("\n")).toContain(`以下任务因配置变更已跳过：<code>${second.id}</code>`);
    expect(messages.join("\n")).not.toMatch(/配额|上限|重试/);
  });

  it("P2-6: bounds Telegram trigger ack size and reserves reply budget so 45-job /run all and act:runall stay within 40 subrequests", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const t0 = Date.parse("2026-12-05T09:00:00Z");

    const jobs: JobConfig[] = Array.from({ length: 45 }, (_, idx) => ({
      id: `bulk-job-${String(idx + 1).padStart(2, "0")}`,
      name: `Very Long <Job> & "Name" #${idx + 1} ${"X".repeat(100)}`,
      repo: `octo/bulk-${idx + 1}`,
      workflow: "daily.yml",
      ref: "main",
      cron: "0 1 1 1 *",
      keepAlive: false,
    }));
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs }));

    // Case 1: `/run all` with worst-case HTML-fail -> plaintext-fallback ack.
    let fetchCount = 0;
    let dispatchCount = 0;
    const sentMessages: Array<{ text: string; parseMode?: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      fetchCount += 1;
      const url = String(input);
      if (url.endsWith("/dispatches")) {
        dispatchCount += 1;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body)) as { text: string; parse_mode?: string };
        sentMessages.push({ text: body.text, parseMode: body.parse_mode });
        if (body.parse_mode === "HTML") {
          return Response.json({ ok: false, description: "Bad Request: simulated HTML fallback" }, { status: 400 });
        }
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await processTelegramCommand("/run all", "777888", env, "https://hub.example.com", t0);
    expect(dispatchCount).toBe(36);
    expect(fetchCount).toBeLessThanOrEqual(40);
    // 1 HTML attempt + 1 plaintext fallback = 1 single bounded Telegram message!
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0]!.text.length).toBeLessThan(2000);
    expect(sentMessages[0]!.text).toContain("未尝试 9 个");
    expect(sentMessages[0]!.text).toContain("bulk-job-37");
    expect(sentMessages[0]!.text).not.toContain("配额延后");

    // Case 2: `act:runall` callback with worst-case toast + failed editMessageText + HTML-fail -> plaintext-fallback (4 ack fetches).
    fetchCount = 0;
    dispatchCount = 0;
    sentMessages.length = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      fetchCount += 1;
      const url = String(input);
      if (url.endsWith("/dispatches")) {
        dispatchCount += 1;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/answerCallbackQuery")) {
        return Response.json({ ok: true });
      }
      if (url.endsWith("/editMessageText")) {
        return Response.json({ ok: false, description: "Bad Request: message to edit not found" }, { status: 400 });
      }
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body)) as { text: string; parse_mode?: string };
        sentMessages.push({ text: body.text, parseMode: body.parse_mode });
        if (body.parse_mode === "HTML") {
          return Response.json({ ok: false, description: "Bad Request: simulated HTML fallback" }, { status: 400 });
        }
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await processTelegramCallback(
      {
        id: "cb-runall-45",
        from: { id: 777888 },
        data: "act:runall",
        message: { message_id: 99, chat: { id: 777888, type: "private" } },
      },
      env,
      "https://hub.example.com",
      t0 + 60_000,
    );
    expect(dispatchCount).toBe(36);
    expect(fetchCount).toBe(40); // 36 dispatches + 1 toast + 1 failed edit + 2 fallback sendMessage = exact cap 40 (< 50!)
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0]!.text.length).toBeLessThan(2000);
    expect(sentMessages[0]!.text).toContain("未尝试 9 个");
    expect(sentMessages[0]!.text).toContain("bulk-job-37");
    expect(sentMessages[0]!.text).not.toContain("配额延后");
  });
});
