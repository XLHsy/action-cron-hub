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
import type { AppEnv, DiscoveredWorkflowCandidate } from "../src/types";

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
});
