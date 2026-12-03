import { afterEach, describe, expect, it, vi } from "vitest";
import { parseNaturalTimeToCron, planConfigFromNaturalLanguage } from "../src/ai-config";
import { loadHubConfig } from "../src/config";
import worker from "../src/index";
import { decryptSecretValue, encryptSecretValue, resolveEffectiveEnv } from "../src/settings";
import type { AppEnv } from "../src/types";

class MemoryKV {
  public store = new Map<string, string>();

  async get(key: string, type?: string): Promise<unknown> {
    const raw = this.store.get(key);
    if (raw === undefined) return null;
    if (type === "json") return JSON.parse(raw) as unknown;
    return raw;
  }

  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }
}

function createEnv(kv: MemoryKV, overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    STATE_KV: kv as unknown as KVNamespace,
    DEFAULT_TIMEZONE: "Asia/Shanghai",
    LOG_TAIL_LINES: "4",
    PAT_EXPIRES_AT: "",
    TG_BOT_TOKEN: "123456:BOT_TOKEN",
    TG_CHAT_ID: "999999",
    TG_WEBHOOK_SECRET: "wh_secret_123",
    TRIGGER_SECRET: "trig_secret_456",
    ...overrides,
  };
}

function createCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const tasks: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(p: Promise<unknown>) {
        tasks.push(p);
      },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext,
    async flush() {
      await Promise.all(tasks);
    },
  };
}

describe("Three-Mode Configuration: TG Setup Wizard, Auto-Scan, and AI NLP/LLM", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("encrypts secrets with AES-256-GCM and guides a zero-PAT user through /setup + repo auto-scan in Telegram", async () => {
    const kv = new MemoryKV();
    // Notice: GITHUB_PAT is intentionally omitted to simulate a brand-new user configuring via Telegram!
    const env = createEnv(kv);

    const deletedMessageIds: number[] = [];
    const sentMessages: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/deleteMessage")) {
        const body = JSON.parse(String(init?.body)) as { message_id: number };
        deletedMessageIds.push(body.message_id);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        sentMessages.push(body.text);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/answerCallbackQuery")) {
        return Response.json({ ok: true });
      }
      if (url === "https://api.github.com/user") {
        return Response.json({ login: "newbie-dev" });
      }
      if (url.includes("/user/repos?")) {
        return Response.json([
          { full_name: "newbie-dev/quark-daily-checkin", private: true, default_branch: "main" },
        ]);
      }
      if (url.includes("/repos/newbie-dev/quark-daily-checkin/actions/workflows")) {
        return Response.json({
          workflows: [
            {
              id: 1,
              name: "夸克网盘每日签到",
              path: ".github/workflows/quark.yml",
              state: "active",
            },
          ],
        });
      }
      return Response.json({ ok: true });
    });

    // Verify AES-256-GCM roundtrip directly
    const enc = await encryptSecretValue(env, "github_pat_super_secret");
    expect(enc.cipher).not.toContain("github_pat");
    expect(await decryptSecretValue(env, enc)).toBe("github_pat_super_secret");

    const postWebhook = async (payload: unknown) => {
      const { ctx, flush } = createCtx();
      const resp = await worker.fetch(
        new Request("https://hub.example.workers.dev/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "wh_secret_123",
          },
          body: JSON.stringify(payload),
        }),
        env,
        ctx,
      );
      expect(resp.status).toBe(200);
      await flush();
    };

    // 1. /start with no GITHUB_PAT opens the onboarding wizard automatically
    await postWebhook({
      update_id: 1,
      message: { message_id: 10, text: "/start", chat: { id: 999999, type: "private" } },
    });
    expect(sentMessages.at(-1)).toContain("一站式配置与接入向导");

    // 2. Click `wiz:set_pat` and paste token -> auto-deletes message #11 & encrypts PAT in KV
    await postWebhook({
      update_id: 2,
      callback_query: {
        id: "cb1",
        data: "wiz:set_pat",
        from: { id: 999999 },
        message: { message_id: 12, chat: { id: 999999, type: "private" } },
      },
    });
    await postWebhook({
      update_id: 3,
      message: {
        message_id: 11,
        text: "github_pat_live_token_abc",
        chat: { id: 999999, type: "private" },
      },
    });
    expect(deletedMessageIds).toContain(11);
    expect(sentMessages.at(-1)).toContain("@newbie-dev");

    const resolved = await resolveEffectiveEnv(env);
    expect(resolved.GITHUB_PAT).toBe("github_pat_live_token_abc");

    // 3. Click `wiz:scan` -> `wiz:pick:0` -> `wiz:addcron:30 8 * * *` imports repo in 3 taps!
    await postWebhook({
      update_id: 4,
      callback_query: {
        id: "cb2",
        data: "wiz:scan",
        from: { id: 999999 },
        message: { message_id: 13, chat: { id: 999999, type: "private" } },
      },
    });
    expect(sentMessages.at(-1)).toContain("发现 <b>1</b> 个 Actions 工作流");

    await postWebhook({
      update_id: 5,
      callback_query: {
        id: "cb3",
        data: "wiz:pick:0",
        from: { id: 999999 },
        message: { message_id: 13, chat: { id: 999999, type: "private" } },
      },
    });
    await postWebhook({
      update_id: 6,
      callback_query: {
        id: "cb4",
        data: "wiz:addcron:30 8 * * *",
        from: { id: 999999 },
        message: { message_id: 13, chat: { id: 999999, type: "private" } },
      },
    });

    const finalCfg = await loadHubConfig(resolved);
    expect(finalCfg.jobs.some((j) => j.repo === "newbie-dev/quark-daily-checkin")).toBe(true);
  });

  it("parses natural-language schedules and applies conversational AI changes after confirmation", async () => {
    expect(parseNaturalTimeToCron("每天早上8点半")).toBe("30 8 * * *");
    expect(parseNaturalTimeToCron("每周一到周五晚上9点15")).toBe("15 21 * * 1-5");
    expect(parseNaturalTimeToCron("每30分钟")).toBe("*/30 * * * *");

    const kv = new MemoryKV();
    // The shipped `jobs.config.json` is intentionally empty, so seed a job to edit via NLP.
    await kv.put(
      "config:jobs",
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [
          {
            id: "db-backup",
            name: "生产数据库每日快照",
            repo: "octocat/infra-backups",
            workflow: "daily_backup.yml",
            cron: "30 8 * * *",
          },
        ],
      }),
    );
    const env = createEnv(kv, { GITHUB_PAT: "github_pat_ok" });
    const sentMessages: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) {
        sentMessages.push((JSON.parse(String(init?.body)) as { text: string }).text);
      }
      return Response.json({ ok: true });
    });

    // Built-in zero-key NLP adds a new repo from plain Chinese sentence
    const addPlan = await planConfigFromNaturalLanguage(
      "帮我把 octocat/v2ex-bot 的 daily.yml 加进来，每晚 10 点半跑，名字叫V2EX签到",
      env,
    );
    expect(addPlan.actions).toHaveLength(1);
    expect(addPlan.actions[0]).toMatchObject({
      type: "upsert_job",
      job: {
        repo: "octocat/v2ex-bot",
        workflow: "daily.yml",
        cron: "30 22 * * *",
        name: "V2EX签到",
      },
    });

    // Conversational plain text inside Telegram creates preview -> `ai:apply` commits to KV
    const post = async (payload: unknown) => {
      const { ctx, flush } = createCtx();
      await worker.fetch(
        new Request("https://hub.example.workers.dev/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "wh_secret_123",
          },
          body: JSON.stringify(payload),
        }),
        env,
        ctx,
      );
      await flush();
    };

    await post({
      update_id: 10,
      message: {
        message_id: 20,
        text: "把生产数据库每日快照改到工作日早上9点一刻",
        chat: { id: 999999, type: "private" },
      },
    });
    expect(sentMessages.at(-1)).toContain("15 9 * * 1-5");

    await post({
      update_id: 11,
      callback_query: {
        id: "cb_apply",
        data: "ai:apply",
        from: { id: 999999 },
        message: { message_id: 21, chat: { id: 999999, type: "private" } },
      },
    });

    const updated = await loadHubConfig(env);
    expect(updated.jobs.find((j) => j.id === "db-backup")?.cron).toBe("15 9 * * 1-5");
  });
});
