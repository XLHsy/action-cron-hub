import { afterEach, describe, expect, it, vi } from "vitest";
import { processGuideMessage } from "../src/guide-bot";
import {
  bootstrapHubInstance,
  computeBootstrapStatus,
  loadDynamicSettings,
  resolveEffectiveEnv,
} from "../src/settings";
import { handleTelegramWebhook } from "../src/telegram";
import type { AppEnv } from "../src/types";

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

describe("Zero-CLI Bootstrap, Owner Auto-Claim & Public Guide Bot", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("bootstraps a brand-new Worker without CLI, auto-claims owner on /start, and permanently locks bootstrap", async () => {
    const { kv } = createMockKv();
    const rawEnv: AppEnv = {
      STATE_KV: kv,
      DEFAULT_TIMEZONE: "Asia/Shanghai",
    };

    const tgSent: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/getMe")) {
        return Response.json({ ok: true, result: { id: 123, username: "my_demo_hub_bot" } });
      }
      if (url.endsWith("/setWebhook") || url.endsWith("/setMyCommands")) {
        tgSent.push({
          endpoint: url.split("/").pop() || "",
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return Response.json({ ok: true, result: true });
      }
      if (url.endsWith("/sendMessage")) {
        tgSent.push({
          endpoint: "sendMessage",
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return Response.json({ ok: true, result: { message_id: 42 } });
      }
      return new Response("not found", { status: 404 });
    });

    // 1. Fresh instance needs bootstrap
    const initialStatus = computeBootstrapStatus(rawEnv, await loadDynamicSettings(rawEnv));
    expect(initialStatus.needsBootstrap).toBe(true);
    expect(initialStatus.initialized).toBe(false);

    // 2. User submits Bot Token via Web UI `/api/bootstrap`
    const boot = await bootstrapHubInstance({
      rawEnv,
      workerOrigin: "https://my-hub.example.workers.dev",
      botToken: "123456789:AAHdemoTokenValueWithEnoughCharacters12345",
    });
    expect(boot.ok).toBe(true);
    expect(boot.botUsername).toBe("my_demo_hub_bot");
    expect(boot.claimUrl).toMatch(/^https:\/\/t\.me\/my_demo_hub_bot\?start=claim_/);
    expect(tgSent.some((x) => x.endpoint === "setWebhook")).toBe(true);
    expect(tgSent.some((x) => x.endpoint === "setMyCommands")).toBe(true);

    // 3. User clicks claimUrl -> Telegram sends `/start claim_...` to webhook
    const claimCode = boot.claimUrl!.split("?start=")[1]!;
    const effectiveBeforeClaim = await resolveEffectiveEnv(rawEnv);
    expect(effectiveBeforeClaim.TG_WEBHOOK_SECRET).toBeTruthy();

    const pendingPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => pendingPromises.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    const req = new Request("https://my-hub.example.workers.dev/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": effectiveBeforeClaim.TG_WEBHOOK_SECRET!,
      },
      body: JSON.stringify({
        update_id: 1,
        message: {
          message_id: 10,
          chat: { id: 888777, type: "private" },
          text: `/start ${claimCode}`,
        },
      }),
    });

    const webhookResp = await handleTelegramWebhook(req, rawEnv, ctx);
    expect(webhookResp.status).toBe(200);
    await Promise.all(pendingPromises);

    // 4. Verify owner permanently bound and repeat bootstrap is blocked
    const afterStatus = computeBootstrapStatus(rawEnv, await loadDynamicSettings(rawEnv));
    expect(afterStatus.initialized).toBe(true);
    expect(afterStatus.hasOwner).toBe(true);
    expect(afterStatus.needsBootstrap).toBe(false);

    const effectiveAfter = await resolveEffectiveEnv(rawEnv);
    expect(effectiveAfter.TG_CHAT_ID).toBe("888777");
    expect(effectiveAfter.TG_BOT_TOKEN).toBe(
      "123456789:AAHdemoTokenValueWithEnoughCharacters12345",
    );

    const repeatBoot = await bootstrapHubInstance({
      rawEnv,
      workerOrigin: "https://my-hub.example.workers.dev",
      botToken: "999999999:AAHattackerTokenAttemptWithEnoughChars999",
    });
    expect(repeatBoot.ok).toBe(false);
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
        return Response.json({ ok: true, service: "action-cron-hub", version: "1.3.0" });
      }
      if (url === "https://user-hub.workers.dev/api/bootstrap/status") {
        return Response.json({ ok: true, initialized: false, hasBot: false, hasOwner: false });
      }
      return new Response("not found", { status: 404 });
    });

    // 1. Accidentally pasted PAT is deleted immediately and warned
    await processGuideMessage({
      text: "github_pat_11AAABBBCCCDDD1234567890_secret",
      messageId: 77,
      chatId: "555",
      env: guideEnv,
    });
    expect(deletedIds).toContain(77);
    expect(sentTexts[0]).toContain("绝不收集任何用户的 Bot Token、GitHub PAT");

    // 2. Natural-language Cron helper
    await processGuideMessage({
      text: "工作日早上 8 点半",
      messageId: 78,
      chatId: "555",
      env: guideEnv,
    });
    expect(sentTexts[1]).toContain("30 8 * * 1-5");

    // 3. Health probe of a freshly deployed public Worker URL
    await processGuideMessage({
      text: "https://user-hub.workers.dev",
      messageId: 79,
      chatId: "555",
      env: guideEnv,
    });
    expect(sentTexts[2]).toContain("Worker 部署体检通过");
    expect(sentTexts[2]).toContain("v1.3.0");
  });
});
