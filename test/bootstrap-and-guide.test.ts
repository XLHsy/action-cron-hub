import { afterEach, describe, expect, it, vi } from "vitest";
import { loadHubConfig } from "../src/config";
import { processGuideMessage } from "../src/guide-bot";
import { buildJobFromCandidate, upsertManagedJobsBatch } from "../src/job-store";
import {
  bindOrRotateTelegramBot,
  bootstrapHubInstance,
  computeBootstrapStatus,
  loadDynamicSettings,
  resolveEffectiveEnv,
} from "../src/settings";
import { handleTelegramWebhook, processTelegramCallback } from "../src/telegram";
import type { AiConfigPlan, AppEnv, DiscoveredWorkflowCandidate } from "../src/types";
import { renderWebAppHtml } from "../src/ui";

function createMockKv() {
  const store = new Map<string, string>();
  const kv = {
    get: async (key: string, type?: string) => {
      const val = store.get(key);
      if (val === undefined) return null;
      return type === "json" ? JSON.parse(val) : val;
    },
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  };
  return { kv: kv as unknown as KVNamespace, store };
}

describe("Zero-CLI Bootstrap (Web-First & TG-First), Batch Import & Public Guide Bot", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("supports PAT-only Web bootstrap (skipping TG), batch-imports repos without ID collisions, and allows binding TG later", async () => {
    const { kv } = createMockKv();
    const rawEnv: AppEnv = {
      STATE_KV: kv,
      DEFAULT_TIMEZONE: "Asia/Shanghai",
      SETUP_TOKEN: "setup_test_token",
      ENC_KEY: "test_enc_key_0123456789abcdef0123456789abcdef",
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/user") {
        return Response.json({ login: "demo-owner" });
      }
      if (url.endsWith("/getMe")) {
        return Response.json({ ok: true, result: { id: 99, username: "later_bound_bot" } });
      }
      if (url.endsWith("/setWebhook") || url.endsWith("/setMyCommands") || url.endsWith("/sendMessage")) {
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      return new Response("not found", { status: 404 });
    });

    // 1. Initialize with GitHub PAT ONLY (skipping Telegram)
    const boot = await bootstrapHubInstance({
      rawEnv,
      workerOrigin: "https://web-first.example.workers.dev",
      setupToken: "setup_test_token",
      githubPat: "github_pat_11AAABBBCCCDDD1234567890_valid",
    });
    expect(boot.ok).toBe(true);
    expect(boot.githubLogin).toBe("demo-owner");
    expect(boot.claimUrl).toBeUndefined();
    expect(boot.triggerSecret).toBeTruthy();

    // Bootstrap is immediately locked once PAT is bound
    const st = computeBootstrapStatus(rawEnv, await loadDynamicSettings(rawEnv));
    expect(st.initialized).toBe(true);
    expect(st.hasPat).toBe(true);
    expect(st.hasBot).toBe(false);

    // 2. Batch import multiple workflows (including 2 from the same repo!) replacing sample placeholders
    const effectiveEnv = await resolveEffectiveEnv(rawEnv);
    const cands: DiscoveredWorkflowCandidate[] = [
      {
        repo: "demo-owner/quark-checkin",
        repoPrivate: true,
        workflowName: "Quark Signin",
        workflowFile: "quark_signin.yml",
        defaultBranch: "main",
        alreadyManaged: false,
      },
      {
        repo: "demo-owner/quark-checkin",
        repoPrivate: true,
        workflowName: "Quark Backup",
        workflowFile: "backup.yml",
        defaultBranch: "main",
        alreadyManaged: false,
      },
    ];
    const usedIds = new Set<string>();
    const jobs = cands.map((c) => buildJobFromCandidate(c, "30 8 * * *", usedIds));
    expect(jobs[0]!.id).not.toBe(jobs[1]!.id);

    const nextCfg = await upsertManagedJobsBatch(effectiveEnv, jobs);
    expect(nextCfg.jobs.map((j) => j.repo)).toEqual([
      "demo-owner/quark-checkin",
      "demo-owner/quark-checkin",
    ]);

    // 3. Bind Telegram Bot later from Web Console and claim via `/start claim_...`
    const bindRes = await bindOrRotateTelegramBot({
      rawEnv,
      effectiveEnv,
      workerOrigin: "https://web-first.example.workers.dev",
      botToken: "123456789:AAHlaterTelegramBotTokenValue123456789",
    });
    expect(bindRes.ok).toBe(true);
    expect(bindRes.claimUrl).toMatch(/^https:\/\/t\.me\/later_bound_bot\?start=claim_/);

    const claimCode = bindRes.claimUrl!.split("?start=")[1]!;
    const effectiveWithBot = await resolveEffectiveEnv(rawEnv);
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    const req = new Request("https://web-first.example.workers.dev/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": effectiveWithBot.TG_WEBHOOK_SECRET!,
      },
      body: JSON.stringify({
        update_id: 2,
        message: {
          message_id: 11,
          chat: { id: 666888, type: "private" },
          text: `/start ${claimCode}`,
        },
      }),
    });
    await handleTelegramWebhook(req, rawEnv, ctx);
    await Promise.all(pending);

    const finalEnv = await resolveEffectiveEnv(rawEnv);
    expect(finalEnv.TG_CHAT_ID).toBe("666888");
  });

  it("supports Telegram-first bootstrap and 1-tap wiz:batchall importing non-CI workflows", async () => {
    const { kv } = createMockKv();
    const rawEnv: AppEnv = {
      STATE_KV: kv,
      DEFAULT_TIMEZONE: "Asia/Shanghai",
      SETUP_TOKEN: "setup_test_token",
      ENC_KEY: "test_enc_key_0123456789abcdef0123456789abcdef",
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/getMe")) {
        return Response.json({ ok: true, result: { id: 123, username: "my_demo_hub_bot" } });
      }
      if (
        url.endsWith("/setWebhook") ||
        url.endsWith("/setMyCommands") ||
        url.endsWith("/sendMessage") ||
        url.endsWith("/editMessageText") ||
        url.endsWith("/answerCallbackQuery")
      ) {
        return Response.json({ ok: true, result: { message_id: 42 } });
      }
      if (url.includes("/user/repos")) {
        return Response.json([
          { full_name: "demo/bili-daily-checkin", private: true, default_branch: "main" },
          { full_name: "demo/web-app", private: false, default_branch: "main" },
        ]);
      }
      if (url.includes("/repos/demo/bili-daily-checkin/actions/workflows")) {
        return Response.json({
          workflows: [{ id: 1, name: "Bili Daily", path: ".github/workflows/daily.yml", state: "active" }],
        });
      }
      if (url.includes("/repos/demo/web-app/actions/workflows")) {
        return Response.json({
          workflows: [{ id: 2, name: "CI", path: ".github/workflows/ci.yml", state: "active" }],
        });
      }
      return new Response("not found", { status: 404 });
    });

    const boot = await bootstrapHubInstance({
      rawEnv,
      workerOrigin: "https://my-hub.example.workers.dev",
      setupToken: "setup_test_token",
      botToken: "123456789:AAHdemoTokenValueWithEnoughCharacters12345",
    });
    expect(boot.ok).toBe(true);

    const claimCode = boot.claimUrl!.split("?start=")[1]!;
    const effectiveBeforeClaim = await resolveEffectiveEnv(rawEnv);
    const pendingPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => pendingPromises.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    await handleTelegramWebhook(
      new Request("https://my-hub.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": effectiveBeforeClaim.TG_WEBHOOK_SECRET!,
        },
        body: JSON.stringify({
          update_id: 1,
          message: { message_id: 10, chat: { id: 888777, type: "private" }, text: `/start ${claimCode}` },
        }),
      }),
      rawEnv,
      ctx,
    );
    await Promise.all(pendingPromises);

    // Repeat bootstrap must be blocked after claim
    const repeatBoot = await bootstrapHubInstance({
      rawEnv,
      workerOrigin: "https://my-hub.example.workers.dev",
      setupToken: "setup_test_token",
      botToken: "999999999:AAHattackerTokenAttemptWithEnoughChars999",
    });
    expect(repeatBoot.ok).toBe(false);

    // Test Telegram 1-tap `wiz:scan` -> `wiz:batchall:30 8 * * *` (skips ci.yml automatically!)
    const envWithPat: AppEnv = { ...(await resolveEffectiveEnv(rawEnv)), GITHUB_PAT: "github_pat_test" };
    await processTelegramCallback(
      {
        id: "cb1",
        data: "wiz:scan",
        from: { id: 888777 },
        message: { message_id: 50, chat: { id: 888777, type: "private" } },
      },
      envWithPat,
      "https://my-hub.example.workers.dev",
    );
    await processTelegramCallback(
      {
        id: "cb2",
        data: "wiz:batchall:30 8 * * *",
        from: { id: 888777 },
        message: { message_id: 50, chat: { id: 888777, type: "private" } },
      },
      envWithPat,
      "https://my-hub.example.workers.dev",
    );

    const cfgAfterBatch = await loadHubConfig(envWithPat);
    expect(cfgAfterBatch.jobs.map((j) => j.repo)).toEqual(["demo/bili-daily-checkin"]);
  });

  it("runs public Guide Bot: translates Cron, probes deployed Worker URLs, and auto-deletes accidentally pasted secrets", async () => {
    const { kv } = createMockKv();
    const guideEnv: AppEnv = {
      STATE_KV: kv,
      BOT_MODE: "guide",
      TG_BOT_TOKEN: "111222:guide_token",
      PUBLIC_REPO_URL: "https://github.com/XLHsy/action-cron-hub",
    };

    const deletedIds: number[] = [];
    const sentTexts: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/deleteMessage")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { message_id: number };
        deletedIds.push(body.message_id);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text: string };
        sentTexts.push(body.text);
        return Response.json({ ok: true });
      }
      if (url === "https://user-hub.workers.dev/health") {
        return Response.json({ ok: true, service: "action-cron-hub", version: "1.4.0" });
      }
      if (url === "https://user-hub.workers.dev/api/bootstrap/status") {
        return Response.json({ ok: true, initialized: false, hasBot: false, hasOwner: false });
      }
      return new Response("not found", { status: 404 });
    });

    await processGuideMessage({
      text: "github_pat_11AAABBBCCCDDD1234567890_secret",
      messageId: 77,
      chatId: "555",
      env: guideEnv,
    });
    expect(deletedIds).toContain(77);
    expect(sentTexts[0]).toContain("绝不收集任何用户的 Bot Token、GitHub PAT");

    await processGuideMessage({
      text: "工作日早上 8 点半",
      messageId: 78,
      chatId: "555",
      env: guideEnv,
    });
    expect(sentTexts[1]).toContain("30 8 * * 1-5");

    await processGuideMessage({
      text: "https://user-hub.workers.dev",
      messageId: 79,
      chatId: "555",
      env: guideEnv,
    });
    expect(sentTexts[2]).toContain("Worker 部署体检通过");
    expect(sentTexts[2]).toContain("v1.4.0");
  });

  it("parses Cron after a repetitive prefix and rejects malformed Cron in Guide Bot", async () => {
    const { kv } = createMockKv();
    const guideEnv: AppEnv = {
      STATE_KV: kv,
      BOT_MODE: "guide",
      TG_BOT_TOKEN: "111222:guide_token",
    };
    const sentTexts: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/sendMessage")) {
        sentTexts.push((JSON.parse(String(init?.body ?? "{}")) as { text: string }).text);
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const prefixPayload = `${"1-".repeat(28)}1! 30 8 * * *`;
    const t0 = performance.now();
    await processGuideMessage({ text: prefixPayload, messageId: 80, chatId: "555", env: guideEnv });
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(5);
    expect(sentTexts[0]).toContain("30 8 * * *");

    await processGuideMessage({ text: "30 8 * * * 2026", messageId: 81, chatId: "555", env: guideEnv });
    expect(sentTexts[1]).not.toContain("Cron 表达式生成结果");

    await processGuideMessage({ text: "/cron 30 8 * * * 2026", messageId: 82, chatId: "555", env: guideEnv });
    expect(sentTexts[2]).toContain("未能从");

    await processGuideMessage({ text: "/cron 0 9 1 1 5", messageId: 83, chatId: "555", env: guideEnv });
    expect(sentTexts[3]).toContain("0 9 1 1 5");
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("renders valid Web UI script with race-safe async AI plan/apply lifecycle, modal isolation, O'Brien log click, and escapes LLM adviceHtml", async () => {
    const html = renderWebAppHtml();
    for (const id of ["textModal", "textModalHtml", "textModalTitle", "textModalPre", "aiPromptInput", "toast"]) {
      expect(html).toContain(`id="${id}"`);
    }
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] || "";
    expect(() => new Function(script)).not.toThrow();

    const deferred = <T,>() => { let resolve!: (v: T) => void; return { promise: new Promise<T>((r) => { resolve = r; }), resolve }; };
    const els = new Map<string, ReturnType<typeof makeEl>>();
    type FakeEl = {
      id: string; value: string; textContent: string; innerText: string; disabled: boolean; style: Record<string, string>;
      innerHTML: string; classList: { add(c: string): void; remove(c: string): void; toggle(c: string, f?: boolean): void; contains(c: string): boolean };
      addEventListener(ev: string, fn: (e?: unknown) => void): void; emit(ev: string, e?: unknown): void; click(e?: unknown): void;
      getAttribute(k: string): string | null; setAttribute(k: string, v: string): void; closest(sel: string): FakeEl | null;
    };
    function makeEl(id: string): FakeEl {
      const cls = new Set<string>(), listeners = new Map<string, Array<(e?: unknown) => void>>(), attrs = new Map<string, string>();
      let h = "";
      const self: FakeEl = {
        id, value: "", textContent: "", innerText: "", disabled: false, style: {},
        get innerHTML() { return h; },
        set innerHTML(v: string) {
          h = v;
          const m = /id="webAiApplyBtn"[^>]*data-plan-id="([^"]*)"/.exec(v);
          if (m) { const b = makeEl("webAiApplyBtn"); b.setAttribute("data-plan-id", m[1]!); els.set("webAiApplyBtn", b); }
          else if (id === "textModalHtml") els.delete("webAiApplyBtn");
        },
        classList: { add: (c) => { cls.add(c); }, remove: (c) => { cls.delete(c); }, toggle: (c, f) => { if (f) cls.add(c); else cls.delete(c); }, contains: (c) => cls.has(c) },
        addEventListener: (event, fn) => {
          const handlers = listeners.get(event) ?? [];
          handlers.push(fn);
          listeners.set(event, handlers);
        },
        emit: (event, e) => listeners.get(event)?.forEach((fn) => fn(e)),
        click: (e) => self.emit("click", e),
        getAttribute: (k) => attrs.get(k) ?? null, setAttribute: (k, v) => { attrs.set(k, v); },
        closest: (sel) => (sel === "[data-job-action]" && attrs.has("data-job-action") ? self : null),
      };
      return self;
    }
    for (const id of ["bootstrapBox", "authGate", "dashContent", "textModal", "textModalTitle", "textModalHtml", "textModalPre", "aiPromptInput", "toast", "kpiTotal", "kpiOk", "kpiRun", "kpiOther", "jobsGrid"]) els.set(id, makeEl(id));
    const planQ: Array<ReturnType<typeof deferred<Response>>> = [], applyQ: Array<ReturnType<typeof deferred<Response>>> = [];
    const logUrls: string[] = [];
    const fetchMock = async (url: string) => {
      if (url === "/api/bootstrap/status") return Response.json({ needsBootstrap: false });
      if (url.startsWith("/api/dashboard")) return Response.json({ config: { jobs: [] }, state: {} });
      if (url === "/api/ai/plan") { const d = deferred<Response>(); planQ.push(d); return d.promise; }
      if (url === "/api/ai/apply") { const d = deferred<Response>(); applyQ.push(d); return d.promise; }
      if (url.startsWith("/api/logs")) { logUrls.push(url); return Response.json({ ok: true, runId: 42, log: "line1" }); }
      throw new Error(`Unexpected UI fetch: ${url}`);
    };
    const api = new Function("document", "window", "location", "history", "localStorage", "fetch", "setTimeout", "clearTimeout",
      `${script}\nreturn { submitAiPrompt, applyWebAiPlan, openTextModal, closeModal, renderJobs, getPending: () => pendingWebAiPlan };`)(
      { getElementById: (id: string) => els.get(id) || null, querySelectorAll: () => [] }, {}, { hash: "", pathname: "/", search: "" }, { replaceState() {} },
      { getItem: () => "k", setItem() {}, removeItem() {} }, fetchMock, () => 1, () => {},
    ) as {
      submitAiPrompt: () => Promise<void>; applyWebAiPlan: (pid?: string) => Promise<void>;
      openTextModal: (t: string, h: string, p: string) => void; closeModal: (id: string) => void;
      renderJobs: (config: { jobs: Array<Record<string, string>> }, state: Record<string, unknown>) => void;
      getPending: () => { plan?: AiConfigPlan; draft?: string } | null;
    };

    // 1. closeModal cancels in-flight /api/ai/plan
    els.get("aiPromptInput")!.value = "cancel";
    const p0 = api.submitAiPrompt();
    api.closeModal("textModal");
    planQ.shift()!.resolve(Response.json({ ok: true, plan: { planId: "p0", engine: "builtin-nlp", summary: "x", actions: [], createdAtMs: 1 } }));
    await p0;
    expect(els.get("textModal")!.classList.contains("open")).toBe(false);
    expect(api.getPending()).toBeNull();

    // 2. Shared-modal race during in-flight /api/ai/plan (openTextModal wins)
    els.get("aiPromptInput")!.value = "scan-race";
    const pScanRace = api.submitAiPrompt();
    api.openTextModal("🔍 Scan Modal", "<b>Repos</b>", "");
    planQ.shift()!.resolve(Response.json({ ok: true, plan: { planId: "pLate", engine: "builtin-nlp", summary: "Late", actions: [{ type: "pause_job", jobId: "a", jobName: "A" }], createdAtMs: 1 } }));
    await pScanRace;
    expect(els.get("textModalTitle")!.textContent).toBe("🔍 Scan Modal");
    expect(api.getPending()).toBeNull();

    // 3. Out-of-order /api/ai/plan A/B keeps B & escapes LLM adviceHtml
    els.get("aiPromptInput")!.value = "A"; const pA = api.submitAiPrompt();
    els.get("aiPromptInput")!.value = "B"; const pB = api.submitAiPrompt();
    const dA = planQ.shift()!, dB = planQ.shift()!;
    dB.resolve(Response.json({ ok: true, plan: { planId: "planB", engine: "llm", summary: "Plan B", adviceHtml: '<div class="x">raw</div> & "q"', actions: [{ type: "pause_job", jobId: "a", jobName: "A" }], createdAtMs: 2 } }));
    await pB;
    dA.resolve(Response.json({ ok: true, plan: { planId: "planA", engine: "builtin-nlp", summary: "Plan A", actions: [{ type: "pause_job", jobId: "a", jobName: "A" }], createdAtMs: 1 } }));
    await pA;
    expect(els.get("textModalHtml")!.innerHTML).toContain("Plan B");
    expect(els.get("textModalHtml")!.innerHTML).toContain('&lt;div class=&quot;x&quot;&gt;raw&lt;/div&gt; &amp; &quot;q&quot;');
    expect(els.get("textModalHtml")!.innerHTML).not.toContain("onclick=");

    // 4. Serialized global apply + shared modal & draft preservation (awaiting actual apply promise!)
    const applyPromiseB = api.applyWebAiPlan("planB");
    const applyB = applyQ.shift()!;
    api.closeModal("textModal");
    const pC = api.submitAiPrompt();
    planQ.shift()!.resolve(Response.json({ ok: true, plan: { planId: "planC", engine: "builtin-nlp", summary: "Plan C", actions: [{ type: "pause_job", jobId: "a", jobName: "A" }], createdAtMs: 3 } }));
    await pC;
    await api.applyWebAiPlan("planC"); // blocked by global webAiApplyBusy lock!
    expect(applyQ.length).toBe(0);
    applyB.resolve(Response.json({ ok: true, appliedCount: 1, alreadyApplied: false }));
    await applyPromiseB;
    expect(els.get("textModal")!.classList.contains("open")).toBe(true);
    expect(els.get("aiPromptInput")!.value).toBe("B");
    expect(api.getPending()?.plan?.planId).toBe("planC");

    // 5. Repo scan replacing modal during in-flight apply C does NOT close scan modal
    const applyPromiseC = api.applyWebAiPlan("planC");
    const applyC = applyQ.shift()!;
    api.openTextModal("🔍 Scan After Apply", "<b>Scanned</b>", "");
    const draft = els.get("aiPromptInput")!;
    draft.value = "edited";
    draft.emit("input");
    draft.value = "B";
    draft.emit("input");
    applyC.resolve(Response.json({ ok: true, appliedCount: 1, alreadyApplied: false }));
    await applyPromiseC;
    expect(els.get("textModal")!.classList.contains("open")).toBe(true);
    expect(els.get("textModalTitle")!.textContent).toBe("🔍 Scan After Apply");
    expect(draft.value).toBe("B");

    // 6. O'Brien job card log button uses delegated listener (no broken inline onclick)
    api.renderJobs({ jobs: [{ id: "obrien", name: "O'Brien's Job", repo: "octo/o", workflow: "w.yml", cron: "0 9 * * *" }] }, { pausedJobs: [], latestRuns: {} });
    const gridHtml = els.get("jobsGrid")!.innerHTML;
    expect(gridHtml).toContain('data-job-action="logs"');
    expect(gridHtml).toContain('data-job-id="obrien"');
    expect(gridHtml).not.toContain("viewJobLog(");
    const logBtn = makeEl("fakeLogBtn");
    logBtn.setAttribute("data-job-action", "logs");
    logBtn.setAttribute("data-job-id", "obrien");
    logBtn.setAttribute("data-job-name", "O'Brien's Job");
    els.get("jobsGrid")!.click({ target: logBtn });
    await new Promise((r) => setTimeout(r, 0));
    expect(logUrls[0]).toBe("/api/logs?jobId=obrien&lines=35");
    expect(els.get("textModalTitle")!.textContent).toContain("O'Brien's Job");

    const pFields = api.submitAiPrompt();
    const raw = '<div class="x">raw</div> & "q"';
    planQ.shift()!.resolve(Response.json({
      ok: true,
      plan: {
        planId: "field-preview", engine: "llm", summary: "Upsert", createdAtMs: 4,
        actions: [{
          type: "upsert_job",
          job: {
            id: "demo", repo: "octo/demo", workflow: "daily.yml", cron: "0 9 * * *",
            ref: "develop", timezone: "UTC", enabled: false, keepAlive: false,
            maxRetries: 0, timeoutMinutes: 25, inputs: { mode: "daily" }, extractRegex: raw,
          },
        }],
      },
    }));
    await pFields;
    const fields = els.get("textModalHtml")!.innerHTML;
    for (const detail of [
      "ref=develop", "timezone=UTC", "enabled=false", "keepAlive=false", "maxRetries=0",
      "timeoutMinutes=25", "inputs={&quot;mode&quot;:&quot;daily&quot;}",
      'extractRegex=&lt;div class=&quot;x&quot;&gt;raw&lt;/div&gt; &amp; &quot;q&quot;',
    ]) expect(fields).toContain(`<code>${detail}</code>`);
  });
});
