import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AI_DONE_KV_PREFIX,
  AI_PLAN_KV_PREFIX,
  applyAiConfigPlan,
  classifyExplicitCron,
  parseNaturalTimeToCron,
  planConfigFromNaturalLanguage,
} from "../src/ai-config";
import { DYNAMIC_JOBS_KV_KEY, HUB_STATE_KV_KEY, loadHubConfig, loadHubState, saveHubState } from "../src/config";
import worker from "../src/index";
import {
  decryptSecretValue,
  encryptSecretValue,
  loadWizardSession,
  resolveEffectiveEnv,
  saveWizardSession,
  WIZARD_SESSION_KV_KEY,
} from "../src/settings";
import type { AiConfigPlan, AppEnv } from "../src/types";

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

function seedDemoJobs(kv: MemoryKV): MemoryKV {
  kv.store.set(
    DYNAMIC_JOBS_KV_KEY,
    JSON.stringify({
      title: "📋 GitHub Actions 定时任务日报",
      timezone: "Asia/Shanghai",
      jobs: [
        {
          id: "db-backup",
          name: "生产数据库每日快照",
          repo: "your-username/infra-backups",
          workflow: "daily_backup.yml",
          ref: "main",
          cron: "30 8 * * *",
          maxRetries: 1,
          timeoutMinutes: 30,
          keepAlive: true,
        },
        {
          id: "rss-digest",
          name: "早间科技资讯聚合",
          repo: "your-username/morning-rss-digest",
          workflow: "digest.yml",
          ref: "main",
          cron: "30 8 * * *",
          inputs: { max_items: "20" },
          maxRetries: 1,
          timeoutMinutes: 15,
          keepAlive: true,
        },
        {
          id: "weekly-audit",
          name: "每周依赖安全巡检",
          repo: "your-username/web-monorepo",
          workflow: "security_audit.yml",
          ref: "main",
          cron: "0 10 * * 1",
          timezone: "Asia/Shanghai",
          maxRetries: 0,
          timeoutMinutes: 45,
          keepAlive: true,
        },
      ],
    }),
  );
  return kv;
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
    let lastApplyCallback = "";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) {
        const body = JSON.parse(String(init?.body)) as {
          text: string;
          reply_markup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> };
        };
        sentMessages.push(body.text);
        const cbData = body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data;
        if (cbData?.startsWith("ai:apply:")) lastApplyCallback = cbData;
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
        data: lastApplyCallback,
        from: { id: 999999 },
        message: { message_id: 21, chat: { id: 999999, type: "private" } },
      },
    });

    const updated = await loadHubConfig(env);
    expect(updated.jobs.find((j) => j.id === "db-backup")?.cron).toBe("15 9 * * 1-5");
  });
});

function createStrictCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const queue: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil(p: Promise<unknown>) { queue.push(p); }, passThroughOnException() {}, props: {} } as unknown as ExecutionContext,
    async flush() {
      for (let rounds = 0; queue.length > 0; ) {
        if (++rounds > 50) throw new Error("waitUntil drain exceeded 50 rounds");
        await Promise.all(queue.splice(0, queue.length));
      }
    },
  };
}

function postApi(env: AppEnv, path: string, body: string) {
  return worker.fetch(
    new Request(`https://hub.example.workers.dev${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer trig_secret_456" },
      body,
    }),
    env,
    createStrictCtx().ctx,
  );
}

describe("PR #0: Cron Lexer, LLM Guards, Plan Lifecycle, Apply Idempotency & Web UI", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("classifies Cron expressions and checks planner limits, scheduling warnings, and intent", async () => {
    const longMins = `${Array.from({ length: 26 }, (_, i) => i).join(",")} * * * *`;
    for (const [input, expected] of [
      ["cron 30 8 * * *", "30 8 * * *"], ["30 8 * * * may work", "30 8 * * *"],
      ["every sun 30 8 * * *", "30 8 * * *"], ["0 9 * * MON-5", "0 9 * * MON-5"],
      ["任务1 30 8 * * *", "30 8 * * *"], ["30 8 * * * 8点半", "30 8 * * *"],
      ["30 8 * * * 08:30", "30 8 * * *"], ["把A改到 30 8 * * *, 谢谢", "30 8 * * *"],
      ["005 8 * * *", "005 8 * * *"], ["0 9 1 1 5", "0 9 1 1 5"], [longMins, longMins],
      ["30 8 * * *?", "30 8 * * *"], ["可以改到 30 8 * * *？", "30 8 * * *"],
    ] as const) {
      expect(parseNaturalTimeToCron(input), input).toBe(expected);
    }
    const t0 = performance.now();
    expect(parseNaturalTimeToCron(`${"1-".repeat(28)}1! 30 8 * * *`)).toBe("30 8 * * *");
    expect(performance.now() - t0).toBeLessThan(5);

    for (const bad of [
      "30 8 * * * and 0 22 * * *", "30 8 * * * 2026", "10 5 8 * * MON", "30 8 * * * 10000",
      "0 30 8 * * *", "30 8 * * * */x", "0 9 * * MON-FRI/x", "改成 0 9 1 *", "改成0 9 1 *",
      "改成 0 9 1 FOO MON", `改成 ${"0,".repeat(130)}1 * * * *`, "30 8 * *", "*/15 * *", "99 8 * * *",
      "30 8 * * *\n99 8 * * *", "版本 1 2 3 4 5", `${" ".repeat(4097)}每天早上8点半`,
    ]) {
      expect(parseNaturalTimeToCron(bad), bad).toBeNull();
    }

    const kv = seedDemoJobs(new MemoryKV());
    const env = createEnv(kv, { GITHUB_PAT: "github_pat_ok" });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Compare parsing time at two prompt lengths.
    for (const makePayload of [(n: number) => `改成${",".repeat(n)}!`, (n: number) => "a-".repeat(n / 2), (n: number) => " ".repeat(n)]) {
      const s2 = performance.now();
      await planConfigFromNaturalLanguage(makePayload(2000), env);
      const dt2 = performance.now() - s2;
      const s4 = performance.now();
      await planConfigFromNaturalLanguage(makePayload(4000), env);
      const dt4 = performance.now() - s4;
      expect(dt2).toBeLessThan(50);
      expect(dt4).toBeLessThan(50);
    }

    expect((await postApi(env, "/api/ai/plan", "{bad")).status).toBe(400);
    expect((await postApi(env, "/api/ai/plan", JSON.stringify({ prompt: 123 }))).status).toBe(400);
    const overResp = await postApi(env, "/api/ai/plan", JSON.stringify({ prompt: `${" ".repeat(4097)}30 8 * * *` }));
    expect(overResp.status).toBe(200);
    expect(((await overResp.json()) as { plan: AiConfigPlan }).plan.actions).toEqual([]);

    // Midnight wraparound & day-predicate high-freq check
    const hfWrap = await planConfigFromNaturalLanguage("把生产数据库每日快照改到 0,58 * * * *", env);
    expect(hfWrap.actions[0]).toMatchObject({ type: "update_cron", newCron: "0,58 * * * *" });
    expect(hfWrap.adviceHtml || "").toContain("5 分钟");
    expect((await planConfigFromNaturalLanguage("把生产数据库每日快照改到 0,58 8 * * *", env)).adviceHtml || "").not.toContain("5 分钟");
    expect((await planConfigFromNaturalLanguage("把生产数据库每日快照改到 0,58 0,23 * * MON", env)).adviceHtml || "").not.toContain("5 分钟");
    expect((await planConfigFromNaturalLanguage("把生产数据库每日快照改到 0,58 0,23 * * MON-TUE", env)).adviceHtml || "").toContain("5 分钟");
    expect((await planConfigFromNaturalLanguage("把 db-backup 改到 0,58 0,23 1,31 * *", env)).adviceHtml).toContain("5 分钟");
    expect((await planConfigFromNaturalLanguage("把 db-backup 改到 0,58 0,23 1,31 JAN *", env)).adviceHtml || "").not.toContain("5 分钟");

    // Repo extraction, URL punctuation, explicit URL mon/2026, managed vs unmanaged delete, malformed cron guard
    expect((await planConfigFromNaturalLanguage("把 2/3 任务改到早上9点", env)).actions).toEqual([]);
    expect((await planConfigFromNaturalLanguage("把 mon/2026 改到早上9点", env)).actions).toEqual([]);
    expect((await planConfigFromNaturalLanguage("把 octo/demo 的 daily.yml 加进来，改成 0 9 1 FOO MON", env)).actions).toEqual([]);
    expect((await planConfigFromNaturalLanguage("Add octo/demo.", env)).actions[0]).toMatchObject({ type: "upsert_job", job: { repo: "octo/demo" } });
    expect((await planConfigFromNaturalLanguage("添加octo/demo，每天9点", env)).actions[0]).toMatchObject({ type: "upsert_job", job: { repo: "octo/demo", cron: "0 9 * * *" } });
    expect((await planConfigFromNaturalLanguage("添加 https://example.com/octo/demo，每天9点", env)).actions).toEqual([]);
    expect((await planConfigFromNaturalLanguage("不要把 octo/demo 加进来", env)).actions).toEqual([]);
    expect((await planConfigFromNaturalLanguage("加入 https://github.com/octo/demo？", env)).actions[0]).toMatchObject({ type: "upsert_job", job: { repo: "octo/demo" } });
    const monPlan = await planConfigFromNaturalLanguage("加入 https://github.com/mon/2026", env);
    expect(monPlan.actions[0]).toMatchObject({ type: "upsert_job", job: { repo: "mon/2026" } });
    expect((await applyAiConfigPlan(env, monPlan)).config.jobs.some((j) => j.repo === "mon/2026")).toBe(true);
    expect((await planConfigFromNaturalLanguage("https://github.com/octo/demo 删除这个任务", env)).actions).toEqual([]);
    const demoPlan = await planConfigFromNaturalLanguage("把 https://github.com/octo/demo.git 加进来每天早上9点", env);
    expect(demoPlan.actions[0]).toMatchObject({ type: "upsert_job", job: { repo: "octo/demo", cron: "0 9 * * *" } });
    await applyAiConfigPlan(env, demoPlan);
    const demoConfig = await loadHubConfig(env);
    demoConfig.jobs.push({ id: "weekly-demo", name: "Weekly demo", repo: "octo/demo", workflow: "Weekly.yml", cron: "0 9 * * 1" });
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(demoConfig));
    expect((await planConfigFromNaturalLanguage("暂停 octo/demo missing.yml", env)).actions).toEqual([]);
    expect((await planConfigFromNaturalLanguage("暂停 octo/demo weekly.yml", env)).actions).toEqual([]);
    expect((await planConfigFromNaturalLanguage("暂停 octo/demo Weekly.yml", env)).actions)
      .toEqual([expect.objectContaining({ type: "pause_job", jobId: "weekly-demo" })]);
    expect((await planConfigFromNaturalLanguage("https://github.com/octo/demo 删除这个任务", env)).actions[0]).toMatchObject({ type: "remove_job", jobId: "demo" });
    expect((await planConfigFromNaturalLanguage("把 https://github.com/octo/a 和 https://github.com/octo/b 加进来", env)).actions).toEqual([]);

    // Negation safety, mixed-intent clarification, and 21-job bulk plan budget
    expect((await planConfigFromNaturalLanguage("把生产数据库每日快照改到 30 8 * * *，不要删除", env)).actions)
      .toEqual([expect.objectContaining({ type: "update_cron", jobId: "db-backup", newCron: "30 8 * * *" })]);
    expect((await planConfigFromNaturalLanguage("不要恢复 db-backup", env)).actions).toEqual([]);
    expect((await planConfigFromNaturalLanguage("不要改 db-backup 的时间到每天9点", env)).actions).toEqual([]);
    expect((await planConfigFromNaturalLanguage("删除 rss-digest，不要删除 db-backup", env)).actions)
      .toEqual([expect.objectContaining({ type: "remove_job", jobId: "rss-digest" })]);
    expect((await planConfigFromNaturalLanguage("把 db-backup 改到每天9点并暂停 rss-digest", env)).actions).toEqual([]);
    const bulkKv = new MemoryKV();
    const bulkEnv = createEnv(bulkKv, { GITHUB_PAT: "github_pat_ok" });
    await bulkKv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({
      timezone: "Asia/Shanghai",
      jobs: Array.from({ length: 21 }, (_, i) => ({ id: `job-${i}`, name: `Job ${i}`, repo: `octo/r${i}`, workflow: "w.yml", cron: "0 8 * * *" })),
    }));
    expect((await planConfigFromNaturalLanguage("暂停所有任务", bulkEnv)).actions).toEqual([]);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("keeps invalid leading Cron fields and recognizes numeric Cron in add schedule positions", async () => {
    const kv = new MemoryKV();
    const builtinEnv = createEnv(kv);
    const llm = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected LLM call"));
    for (const prompt of [
      "把 db-backup 改成 ? 0 9 * * MON",
      "把 db-backup 改成 # 0 9 * * MON",
      "把 db-backup 改成# 0 9 * * MON",
      "把db-backup改成# 0 9 * * MON",
      "把 db-backup 改成 # 9 * * MON",
      "把 db-backup 改成 foo 0 9 * * *",
      "把 db-backup 改成 ? 9 * * MON",
      "把 db-backup 改成? 0 9 * * MON",
      "add octo/demo daily.yml # 0 9 * * MON",
    ]) {
      expect(classifyExplicitCron(prompt), prompt).toEqual({ status: "malformed" });
      const plan = await planConfigFromNaturalLanguage(prompt, { ...builtinEnv, AI_API_KEY: "sk-test" });
      expect(plan.actions, prompt).toEqual([]);
    }
    expect(llm).not.toHaveBeenCalled();

    for (const prompt of [
      "把 octo/demo 加进来 0 9 1 1 5",
      "add octo/demo 0 9 1 1 5",
      "add octo/demo daily.yml 0 9 1 1 5",
      "添加 octo/demo daily.yml 0 9 1 1 5",
      "添加 octo/demo 的 daily.yml 0 9 1 1 5",
      "add https://github.com/octo/demo .github/workflows/daily.yml 0 9 1 1 5",
    ]) {
      expect(classifyExplicitCron(prompt), prompt).toEqual({ status: "valid", cron: "0 9 1 1 5" });
      expect((await planConfigFromNaturalLanguage(prompt, builtinEnv)).actions, prompt).toEqual([
        expect.objectContaining({ type: "upsert_job", job: expect.objectContaining({ workflow: "daily.yml", cron: "0 9 1 1 5" }) }),
      ]);
    }
    expect(classifyExplicitCron("版本 1 2 3 4 5")).toEqual({ status: "none" });
    expect(classifyExplicitCron("add octo/demo 版本 1 2 3 4 5")).toEqual({ status: "none" });
  });

  it("scales near the prompt cap for punctuation followed by prose", () => {
    const elapsed = (punctuation: string, length: number) => {
      const input = punctuation.repeat(length) + " prose";
      expect(classifyExplicitCron(input)).toEqual({ status: "none" });
      const start = performance.now();
      for (let i = 0; i < 64; i++) classifyExplicitCron(input);
      return performance.now() - start;
    };
    for (const punctuation of ["?", "."]) {
      elapsed(punctuation, 3800);
      const short = elapsed(punctuation, 1900);
      const nearCap = Math.min(elapsed(punctuation, 3800), elapsed(punctuation, 3800));
      expect(nearCap).toBeLessThan(short * 3 + 35);
    }
  });

  it("subtracts bulk exclusions in both planners and clarifies unknown exclusions", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const fixtures = [
      { id: "db-backup", name: "Database Backup", repo: "octo/db", workflow: "backup.yml", cron: "0 8 * * *" },
      { id: "rss-digest", name: "RSS Digest", repo: "octo/rss", workflow: "daily.yml", cron: "0 8 * * *" },
    ];
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: fixtures }));
    for (const prompt of [
      "删除所有任务，除了 db-backup",
      "删除所有任务（db-backup 除外）",
      "删除所有任务，db-backup 除外",
      "除了 db-backup，删除所有任务",
      "删除所有任务，排除 octo/db backup.yml",
      "删除所有任务，不含 db-backup",
      "删除所有任务，不包括 db-backup",
      "delete all jobs except db-backup",
      "delete all jobs excluding db-backup",
      "delete all jobs other than db-backup",
      "delete all jobs but not db-backup",
    ]) {
      expect((await planConfigFromNaturalLanguage(prompt, env)).actions, prompt).toEqual([
        { type: "remove_job", jobId: "rss-digest", jobName: "RSS Digest" },
      ]);
    }
    expect((await planConfigFromNaturalLanguage("暂停全部，除了 rss-digest", env)).actions).toEqual([
      { type: "pause_job", jobId: "db-backup", jobName: "Database Backup" },
    ]);
    expect((await planConfigFromNaturalLanguage("删除所有任务，除了 db-backup and rss-digest", env)).actions).toEqual([]);
    const unknown = "删除所有任务，除了 unknown-job";
    expect(await planConfigFromNaturalLanguage(unknown, env)).toMatchObject({
      actions: [], summary: expect.stringContaining("无法识别要排除的任务"),
    });

    let actions = [{ type: "remove_job", jobId: "rss-digest" }];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      choices: [{ message: { content: JSON.stringify({ actions }) } }],
    }));
    const llmEnv = { ...env, AI_API_KEY: "sk-test" };
    const prompt = "删除所有任务，除了 db-backup";
    expect(await planConfigFromNaturalLanguage(prompt, llmEnv)).toMatchObject({ engine: "llm", actions });
    actions = [...actions, { type: "remove_job", jobId: "db-backup" }];
    expect(await planConfigFromNaturalLanguage(prompt, llmEnv)).toMatchObject({
      engine: "builtin-nlp", actions: [{ type: "remove_job", jobId: "rss-digest" }],
    });
    expect(await planConfigFromNaturalLanguage(unknown, llmEnv)).toMatchObject({ engine: "builtin-nlp", actions: [] });

    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({
      jobs: [
        { id: "db-backup", name: "Database Backup", repo: "octo/db", workflow: "backup.yml", cron: "0 8 * * *" },
        { id: "rss-digest", name: "Daily Import", repo: "octo/rss", workflow: "daily.yml", cron: "0 8 * * *" },
        { id: "log-sync", name: "Log Sync", repo: "octo/log", workflow: "sync.yml", cron: "0 8 * * *" },
      ],
    }));
    for (const verbNamePrompt of [
      "delete all jobs except db-backup and Daily Import",
      "delete all jobs except Daily Import and db-backup",
      "删除所有任务，除了 db-backup 和 Daily Import",
      "删除所有任务（db-backup 和 Daily Import 除外）",
    ]) {
      expect((await planConfigFromNaturalLanguage(verbNamePrompt, env)).actions, verbNamePrompt).toEqual([
        { type: "remove_job", jobId: "log-sync", jobName: "Log Sync" },
      ]);
      actions = [{ type: "remove_job", jobId: "rss-digest" }, { type: "remove_job", jobId: "log-sync" }];
      expect(await planConfigFromNaturalLanguage(verbNamePrompt, llmEnv), verbNamePrompt).toMatchObject({
        engine: "builtin-nlp",
        actions: [{ type: "remove_job", jobId: "log-sync", jobName: "Log Sync" }],
      });
      actions = [{ type: "remove_job", jobId: "log-sync" }];
      expect(await planConfigFromNaturalLanguage(verbNamePrompt, llmEnv), verbNamePrompt).toMatchObject({
        engine: "llm",
        actions: [{ type: "remove_job", jobId: "log-sync", jobName: "Log Sync" }],
      });
    }
    for (const unresolvedCont of [
      "delete all jobs except db-backup and Unknown Job",
      "delete all jobs except db-backup and Daily Track",
      "删除所有任务，除了 db-backup 和 unknown-job",
    ]) {
      expect(await planConfigFromNaturalLanguage(unresolvedCont, env), unresolvedCont).toMatchObject({
        actions: [], summary: expect.stringContaining("无法识别要排除的任务"),
      });
      actions = [{ type: "remove_job", jobId: "log-sync" }];
      expect(await planConfigFromNaturalLanguage(unresolvedCont, llmEnv), unresolvedCont).toMatchObject({
        engine: "builtin-nlp", actions: [],
      });
    }
  });

  it("isolates option data spans, labeled timezones, existing job names, and renders full upsert names in Telegram", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { AI_API_KEY: "sk-test", AI_BASE_URL: "https://llm.test/v1" });
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({
      jobs: [{ id: "managed", name: "Managed", repo: "octo/demo", workflow: "daily.yml", cron: "0 8 * * *" }],
    }));
    const sent: Array<{ text: string }> = [];
    let actions: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "https://llm.test/v1/chat/completions") {
        return Response.json({ choices: [{ message: { content: JSON.stringify({ summary: "规划", actions }) } }] });
      }
      if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) {
        sent.push(JSON.parse(String(init?.body)) as { text: string });
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 1. Workflow inputs JSON and quoted option values cannot authorize unrelated removals or unrequested options
    for (const dataPrompt of [
      '添加 octo/new 的 daily.yml，inputs={"message":"删除所有任务"}',
      '添加 octo/new 的 daily.yml，extractRegex="ok；删除所有任务"',
      '添加 octo/new 的 daily.yml，名字叫 "删除所有任务"',
    ]) {
      actions = [{ type: "remove_job", jobId: "managed" }];
      const fallback = await planConfigFromNaturalLanguage(dataPrompt, env);
      expect(fallback.engine, dataPrompt).toBe("builtin-nlp");
      expect(fallback.actions, dataPrompt).toEqual([
        expect.objectContaining({ type: "upsert_job", job: expect.objectContaining({ repo: "octo/new", workflow: "daily.yml" }) }),
      ]);
    }
    actions = [{
      type: "upsert_job",
      job: { id: "new", repo: "octo/new", workflow: "daily.yml", cron: "30 8 * * *", inputs: { message: "删除所有任务" } },
    }];
    expect((await planConfigFromNaturalLanguage('添加 octo/new 的 daily.yml，inputs={"message":"删除所有任务"}', env)).engine).toBe("llm");

    for (const extra of [{ timezone: "UTC" }, { enabled: false }]) {
      actions = [{
        type: "upsert_job",
        job: { id: "new", repo: "octo/new", workflow: "daily.yml", cron: "30 8 * * *", inputs: { timezone: "UTC", message: "暂停" }, ...extra },
      }];
      expect((await planConfigFromNaturalLanguage('添加 octo/new 的 daily.yml，inputs={"timezone":"UTC","message":"暂停"}', env)).engine).toBe("builtin-nlp");
    }

    const tStart = performance.now();
    classifyExplicitCron(`${'name="unclosed '.repeat(120)}30 8 * * *`);
    expect(performance.now() - tStart).toBeLessThan(20);

    // 2. Labeled IANA timezones do not break clauseTime continuation or repo extraction
    for (const tzPrompt of [
      "把 octo/demo 的 daily.yml 加进来，每天9点 时区 Asia/Shanghai",
      "把 octo/demo 的 daily.yml 加进来 每天9点 timezone=Asia/Shanghai",
      "把 octo/demo 的 daily.yml 加进来，时区 Asia/Shanghai，每天9点",
    ]) {
      actions = [{ type: "upsert_job", job: { id: "managed", repo: "octo/demo", workflow: "daily.yml", cron: "0 14 * * *", timezone: "Asia/Shanghai" } }];
      const rejected = await planConfigFromNaturalLanguage(tzPrompt, env);
      expect(rejected, tzPrompt).toMatchObject({
        engine: "builtin-nlp",
        actions: [{ type: "upsert_job", job: { id: "managed", repo: "octo/demo", cron: "0 9 * * *" } }],
      });
      actions = [{ type: "upsert_job", job: { id: "managed", repo: "octo/demo", workflow: "daily.yml", cron: "0 9 * * *", timezone: "Asia/Shanghai" } }];
      const accepted = await planConfigFromNaturalLanguage(tzPrompt, env);
      expect(accepted, tzPrompt).toMatchObject({
        engine: "llm",
        actions: [{ type: "upsert_job", job: { id: "managed", cron: "0 9 * * *", timezone: "Asia/Shanghai" } }],
      });
    }

    // 3. Updating an existing job rejects unsolicited repo-basename / repo-slug renames unless explicitly requested
    const timeOnlyUpsert = "把 octo/demo 的 daily.yml 加进来每天9点";
    for (const unrequestedName of ["demo", "octo/demo", "managed", "   "]) {
      actions = [{ type: "upsert_job", job: { id: "managed", name: unrequestedName, repo: "octo/demo", workflow: "daily.yml", cron: "0 9 * * *" } }];
      const res = await planConfigFromNaturalLanguage(timeOnlyUpsert, env);
      expect(res.engine, unrequestedName).toBe("builtin-nlp");
      expect(res.actions[0]).toMatchObject({ type: "upsert_job", job: { id: "managed", cron: "0 9 * * *" } });
      expect((res.actions[0] as { job: { name?: string } }).job.name).toBeUndefined();
    }
    actions = [{ type: "upsert_job", job: { id: "managed", name: "Managed", repo: "octo/demo", workflow: "daily.yml", cron: "0 9 * * *" } }];
    expect((await planConfigFromNaturalLanguage(timeOnlyUpsert, env)).engine).toBe("llm");

    // 4. Explicit rename passes and Telegram upsert confirmation displays the full accepted name
    const fullAcceptedName = `${"Managed Display ".repeat(5)}<div class="x">raw</div> & "q"`;
    actions = [{ type: "upsert_job", job: { id: "managed", name: fullAcceptedName, repo: "octo/demo", workflow: "daily.yml", cron: "0 9 * * *" } }];
    const { ctx, flush } = createStrictCtx();
    const whResp = await worker.fetch(new Request("https://hub.example.workers.dev/telegram/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "wh_secret_123" },
      body: JSON.stringify({
        update_id: 901,
        message: {
          message_id: 901,
          text: `${timeOnlyUpsert}，名字叫 '${fullAcceptedName}'`,
          chat: { id: 999999, type: "private" },
        },
      }),
    }), env, ctx);
    expect(whResp.status).toBe(200);
    await flush();
    expect(sent.at(-1)?.text).toContain(
      `name=${"Managed Display ".repeat(5)}&lt;div class=&quot;x&quot;&gt;raw&lt;/div&gt; &amp; &quot;q&quot;`,
    );
  });

  it("requires the parsed natural time and grounds each optional LLM upsert field", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { AI_API_KEY: "sk-test" });
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({
      jobs: [{ id: "managed", name: "Managed", repo: "octo/demo", workflow: "daily.yml", cron: "0 8 * * *" }],
    }));
    let actions: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      choices: [{ message: { content: JSON.stringify({ actions }) } }],
    }));
    actions = [{ type: "update_cron", jobId: "managed", newCron: "0 14 * * *" }];
    expect(await planConfigFromNaturalLanguage("把 managed 改到每天9点", env)).toMatchObject({
      engine: "builtin-nlp", actions: [{ type: "update_cron", newCron: "0 9 * * *" }],
    });
    const job = { id: "managed", repo: "octo/demo", workflow: "daily.yml", cron: "0 9 * * *" };
    const add = "把 octo/demo 的 daily.yml 加进来每天9点";
    actions = [{ type: "upsert_job", job: { ...job, cron: "0 14 * * *" } }];
    expect(await planConfigFromNaturalLanguage(add, env)).toMatchObject({ engine: "builtin-nlp", actions: [{ job: { cron: job.cron } }] });

    const options = {
      ref: "develop", timezone: "UTC", enabled: false, keepAlive: false, maxRetries: 3,
      timeoutMinutes: 25, inputs: { mode: "daily", region: "east" }, extractRegex: "^summary",
    };
    for (const [key, value] of [...Object.entries(options), ["enabled", true], ["name", "Unrequested"]]) {
      actions = [{ type: "upsert_job", job: { ...job, [String(key)]: value } }];
      expect((await planConfigFromNaturalLanguage(add, env)).engine, String(key)).toBe("builtin-nlp");
    }
    actions = [{ type: "upsert_job", job: { ...job, name: "Digest", ...options } }];
    const named = await planConfigFromNaturalLanguage(
      `${add}，名字叫 Digest，分支 develop，时区 UTC，暂停，关闭保活，重试 3 次，超时 25 分钟，inputs={"mode": "daily", "region": "east"}，正则 "^summary"`,
      env,
    );
    expect(named).toMatchObject({
      engine: "llm",
      actions: [{
        type: "upsert_job", job: { ...job, name: "Digest", ...options },
        expected: {
          mode: "update", jobId: "managed",
          previous: { ...job, name: "Managed", cron: "0 8 * * *", ref: "main", timezone: "Asia/Shanghai", enabled: true, keepAlive: true, maxRetries: 1, timeoutMinutes: 75 },
        },
      }],
    });
    actions = [{ type: "upsert_job", job: { ...job, enabled: false } }];
    expect((await planConfigFromNaturalLanguage(`${add}，关闭保活`, env)).engine).toBe("builtin-nlp");
  });

  it("guards external LLM calls: short-circuits malformed/>4096, byte-caps responses, validates grounding/types/workflows/multi-upsert", async () => {
    const env = createEnv(seedDemoJobs(new MemoryKV()), { AI_API_KEY: "sk-test", AI_BASE_URL: "https://llm.test/v1" });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let llmCalls = 0;
    let nextResp: (() => Response) | null = null;
    let nextContent = "";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) !== "https://llm.test/v1/chat/completions") throw new Error(`Unexpected fetch: ${String(input)}`);
      llmCalls += 1;
      if (nextResp) { const fn = nextResp; nextResp = null; return fn(); }
      return Response.json({ choices: [{ message: { content: nextContent } }] });
    });

    expect((await planConfigFromNaturalLanguage("把 db-backup 改到 30 8 * * * 2026", env)).actions).toEqual([]);
    expect((await planConfigFromNaturalLanguage("a".repeat(4097), env)).actions).toEqual([]);
    const invalidField = "把 db-backup 改成 0 9 ? * * MON";
    expect(classifyExplicitCron(invalidField)).toEqual({ status: "malformed" });
    expect((await planConfigFromNaturalLanguage(invalidField, env)).actions).toEqual([]);
    expect(llmCalls).toBe(0);

    nextContent = "```json\n" + JSON.stringify({ summary: "改时", actions: [{ type: "update_cron", jobId: "db-backup", newCron: "0 9 * * *" }] }) + "\n```";
    const ok = await planConfigFromNaturalLanguage("把 db-backup 改到 0 9 * * *", env);
    expect(ok.engine).toBe("llm");
    expect(ok.actions[0]).toMatchObject({ type: "update_cron", jobId: "db-backup", newCron: "0 9 * * *" });

    // The plan preserves omission; insertion supplies the display name.
    nextContent = JSON.stringify({ summary: "纳管", actions: [{ type: "upsert_job", job: { id: "my-job", repo: "octo/a", workflow: "real.yml", cron: "30 8 * * *" } }] });
    const normUpsert = await planConfigFromNaturalLanguage("把 octo/a 的 real.yml 加进来 30 8 * * *", env);
    expect(normUpsert.engine).toBe("llm");
    expect(normUpsert.actions[0]).toEqual({
      type: "upsert_job",
      job: { id: "my-job", repo: "octo/a", workflow: "real.yml", cron: "30 8 * * *" },
      expected: { mode: "insert" },
    });
    const inserted = await applyAiConfigPlan(env, normUpsert);
    expect(inserted.config.jobs.find((job) => job.id === "my-job")).toMatchObject({ name: "my-job", ref: "main", enabled: true });

    // Oversized LLM response rejected (>65_536 bytes via Content-Length and streaming)
    const bigBody = JSON.stringify({ choices: [{ message: { content: "x".repeat(70_000) } }] });
    nextResp = () => new Response(bigBody, { status: 200, headers: { "Content-Length": String(bigBody.length) } });
    expect((await planConfigFromNaturalLanguage("把 db-backup 改到 0 9 * * *", env)).engine).toBe("builtin-nlp");
    nextResp = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(bigBody)); c.close(); } }), { status: 200 });
    expect((await planConfigFromNaturalLanguage("把 db-backup 改到 0 9 * * *", env)).engine).toBe("builtin-nlp");

    for (const [prompt, payload] of [
      ["你好", { summary: "x", actions: [{ type: "remove_job", jobId: "db-backup" }] }],
      ["不要删除 db-backup", { summary: "x", actions: [{ type: "remove_job", jobId: "db-backup" }] }],
      ["删除 rss-digest，不要删除 db-backup", { actions: [{ type: "remove_job", jobId: "db-backup" }] }],
      ["把 rss-digest 改到每天9点，不要改 db-backup 的时间", { actions: [{ type: "update_cron", jobId: "db-backup", newCron: "0 9 * * *" }] }],
      ["不要把 octo/no 加进来，添加 octo/yes", { actions: [{ type: "upsert_job", job: { id: "no", repo: "octo/no", workflow: "daily.yml", cron: "0 9 * * *" } }] }],
      ["添加 octo/a 的 Real.yml", { actions: [{ type: "upsert_job", job: { id: "a", repo: "octo/a", workflow: "real.yml", cron: "0 9 * * *" } }] }],
      ["添加 octo/a 的 real.yml", { actions: [{ type: "upsert_job", job: { id: "a", repo: "octo/a", workflow: "real.yml", cron: "0 9 * * *", enabled: null } }] }],
      ["把 db-backup 改到 0 9 * * *", { summary: 123, actions: [{ type: "update_cron", jobId: "db-backup", newCron: "0 9 * * *" }] }],
      ["把 db-backup 改到 0 9 * * *", { summary: "x", actions: [{ type: "update_cron", jobId: "db-backup", newCron: "30 8 * * *" }] }],
      ["把 db-backup 改到 0 9 * * *", { summary: "x", actions: [{ type: "update_cron", jobId: "rss-digest", newCron: "0 9 * * *" }] }],
      ["把生产改到每天早上9点", { summary: "x", actions: [{ type: "update_cron", jobId: "rss-digest", newCron: "0 9 * * *" }] }],
      ["把 db-backup 改到 0 9 * * *", { summary: "x", actions: [{ type: "update_cron", jobId: "db-backup", newCron: "0 9 * * *" }, { type: "pause_job", jobId: "rss-digest" }] }],
      ["加一个仓库", { summary: "x", actions: [{ type: "upsert_job", job: { id: "bad", name: "Bad", repo: "2/3", workflow: "a.yml", cron: "0 9 * * *" } }] }],
      ["加一个仓库", { summary: "x", actions: [{ type: "upsert_job", job: { id: "ghost", name: "Ghost", repo: "octo/unmentioned", workflow: "a.yml", cron: "0 9 * * *" } }] }],
      ["把 octo/a 的 real.yml 加进来 30 8 * * *", { summary: "x", actions: [{ type: "upsert_job", job: { id: "a", name: "A", repo: "octo/a", workflow: "other.yml", cron: "30 8 * * *" } }] }],
      ["把 octo/a 加进来 30 8 * * *，把 octo/b 加进来 0 22 * * *", { summary: "x", actions: [{ type: "upsert_job", job: { id: "a", name: "A", repo: "octo/a", workflow: "d.yml", cron: "0 22 * * *" } }, { type: "upsert_job", job: { id: "b", name: "B", repo: "octo/b", workflow: "d.yml", cron: "30 8 * * *" } }] }],
      ["批量改", { summary: "x", actions: Array.from({ length: 21 }, () => ({ type: "pause_job", jobId: "db-backup" })) }],
      ["把 db-backup 改到 30 8 * * * and 0 22 * * *", { summary: "x", actions: [{ type: "update_cron", jobId: "db-backup", newCron: "30 8 * * *" }] }],
      ["把 db-backup 改到 30 8 * * *，把 rss-digest 改到 0 22 * * *", { summary: "x", actions: [{ type: "update_cron", jobId: "db-backup", newCron: "0 22 * * *" }, { type: "update_cron", jobId: "rss-digest", newCron: "30 8 * * *" }] }],
    ] as Array<[string, unknown]>) {
      nextContent = JSON.stringify(payload);
      expect((await planConfigFromNaturalLanguage(prompt, env)).engine, prompt).toBe("builtin-nlp");
    }
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("preserves existing fields through an LLM upsert and accepts long Cron expressions", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { AI_API_KEY: "sk-test", AI_BASE_URL: "https://llm.test/v1" });
    const existing = {
      id: "managed", name: "Managed", repo: "octo/demo", workflow: "Daily.yml", cron: "30 8 * * *",
      ref: "develop", timezone: "UTC", enabled: false, keepAlive: false, maxRetries: 3, timeoutMinutes: 25,
      inputs: { mode: "daily" }, extractRegex: "^summary",
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [existing] }));

    const minutes = Array.from({ length: 60 }, (_, index) => index).join(",");
    const cron = `${minutes} 0,1,2,3,4,5,6,7 * * *`;
    const job = { id: "managed", repo: "octo/demo", workflow: "Daily.yml", cron };
    const llm = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      choices: [{ message: { content: JSON.stringify({ actions: [{ type: "upsert_job", job }] }) } }],
    }));
    const plan = await planConfigFromNaturalLanguage(`添加octo/demo 的 Daily.yml，改成 ${cron}`, env);
    expect(plan.engine).toBe("llm");
    expect(plan.actions).toEqual([{
      type: "upsert_job", job,
      expected: {
        mode: "update", jobId: "managed",
        previous: { id: "managed", name: "Managed", repo: "octo/demo", workflow: "Daily.yml", cron: "30 8 * * *" },
      },
    }]);
    expect((await applyAiConfigPlan(env, plan)).config.jobs).toEqual([{ ...existing, cron }]);
    llm.mockRestore();

    const builtinEnv = { ...env, AI_API_KEY: undefined };
    const longerOldCron = "0,".repeat(520) + "0 8 * * *";
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [{ ...existing, cron: longerOldCron }] }));
    const update = await planConfigFromNaturalLanguage(`把 managed 改到 ${cron}`, builtinEnv);
    expect(update.actions).toEqual([{
      type: "update_cron", jobId: "managed", jobName: "Managed", oldCron: longerOldCron, newCron: cron,
    }]);
    expect((await applyAiConfigPlan(builtinEnv, update)).config.jobs[0]?.cron).toBe(cron);
  });

  it("enforces immutable Telegram ai:plan/ai:done KV lifecycle, 429 retryability, 30-min TTL, 409 rejection, HTML escaping, /ai newlines, and wiz:cancel/wiz:scan cleanup", async () => {
    const kv = seedDemoJobs(new MemoryKV());
    const env = createEnv(kv, { GITHUB_PAT: "github_pat_ok", AI_API_KEY: "sk-test", AI_BASE_URL: "https://llm.test/v1" });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sent: Array<{ text: string; reply_markup?: { inline_keyboard: Array<Array<{ callback_data?: string }>> } }> = [];
    const toasts: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "https://llm.test/v1/chat/completions") {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
        const userText = body.messages[1]?.content || "";
        const targetId = userText.includes("rss-digest") ? "rss-digest" : "db-backup";
        const newCron = targetId === "rss-digest" ? "0 14 * * *" : "0 11 * * *";
        const sampleAdvice = '<div class="x">raw</div> & "q"';
        const advice = userText.includes("long-advice") ? sampleAdvice.repeat(200) : sampleAdvice;
        return Response.json({ choices: [{ message: { content: JSON.stringify({ summary: "改时", advice, actions: [{ type: "update_cron", jobId: targetId, newCron }] }) } }] });
      }
      if (url.includes("/user/repos")) return Response.json([]);
      if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) { sent.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }); }
      if (url.endsWith("/answerCallbackQuery")) { toasts.push((JSON.parse(String(init?.body)) as { text?: string }).text || ""); return Response.json({ ok: true }); }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const postWh = async (payload: unknown) => {
      const { ctx, flush } = createStrictCtx();
      const resp = await worker.fetch(new Request("https://hub.example.workers.dev/telegram/webhook", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "wh_secret_123" }, body: JSON.stringify(payload),
      }), env, ctx);
      expect(resp.status).toBe(200);
      await flush();
    };
    const msg = (text: string, id: number) => postWh({ update_id: id, message: { message_id: id, text, chat: { id: 999999, type: "private" } } });
    const cb = (data: string, id: number) => postWh({ update_id: id, callback_query: { id: `cb_${id}`, data, from: { id: 999999 }, message: { message_id: 50, chat: { id: 999999, type: "private" } } } });

    // Free-text previews store under immutable ai:plan:<id> without rewriting wizard:session
    await msg("把 db-backup 改到 0 11 * * *", 1);
    const applyCb1 = sent.at(-1)!.reply_markup?.inline_keyboard[0]?.[0]?.callback_data || "";
    const pid1 = applyCb1.slice(9);
    expect(sent.at(-1)!.text).toContain('&lt;div class=&quot;x&quot;&gt;raw&lt;/div&gt; &amp; &quot;q&quot;');
    expect(applyCb1).toMatch(/^ai:apply:[a-f0-9]+$/);
    expect(kv.store.has(`${AI_PLAN_KV_PREFIX}${pid1}`)).toBe(true);
    expect(kv.putKeys).not.toContain("wizard:session");
    await cb("ai:apply", 2);
    expect(toasts.at(-1)).toContain("旧版按钮已失效");

    // Preview B created; fast confirm A writes separate ai:done:<pid1> without rewriting ai:plan:<pid1> or clearing B!
    await msg("把 rss-digest 改到 0 14 * * *", 3);
    const applyCb2 = sent.at(-1)!.reply_markup?.inline_keyboard[0]?.[0]?.callback_data || "";
    const pid2 = applyCb2.slice(9);
    expect(pid2).not.toBe(pid1);
    const keysBeforeApply1 = kv.putKeys.length;
    await cb(applyCb1, 4);
    const writtenFor1 = kv.putKeys.slice(keysBeforeApply1);
    expect(writtenFor1).toContain(`${AI_DONE_KV_PREFIX}${pid1}`);
    expect(writtenFor1).not.toContain(`${AI_PLAN_KV_PREFIX}${pid1}`);
    expect(writtenFor1).not.toContain("wizard:session");
    expect(kv.store.has(`${AI_PLAN_KV_PREFIX}${pid2}`)).toBe(true);
    expect((await loadHubConfig(env)).jobs.find((j) => j.id === "db-backup")?.cron).toBe("0 11 * * *");

    // Simulated 429 KV error keeps plan B retryable without marking ai:done:<pid2>, and retry succeeds
    kv.failNextPutKey = DYNAMIC_JOBS_KV_KEY;
    await cb(applyCb2, 5);
    expect(toasts.at(-1)).toContain("重试");
    expect(kv.store.has(`${AI_DONE_KV_PREFIX}${pid2}`)).toBe(false);
    await cb(applyCb2, 6);
    expect((await loadHubConfig(env)).jobs.find((j) => j.id === "rss-digest")?.cron).toBe("0 14 * * *");
    expect(kv.store.has(`${AI_DONE_KV_PREFIX}${pid2}`)).toBe(true);

    // 30-min TTL expiration on ai:plan:<id>
    await msg("把 db-backup 改到 0 11 * * *", 7);
    const applyCb3 = sent.at(-1)!.reply_markup?.inline_keyboard[0]?.[0]?.callback_data || "";
    const pid3 = applyCb3.slice(9);
    const stored3 = JSON.parse(kv.store.get(`${AI_PLAN_KV_PREFIX}${pid3}`)!) as AiConfigPlan;
    stored3.createdAtMs = Date.now() - 31 * 60_000;
    await kv.put(`${AI_PLAN_KV_PREFIX}${pid3}`, JSON.stringify(stored3));
    await cb(applyCb3, 8);
    expect(toasts.at(-1)).toContain("30 分钟");

    // 409 conflict marks ai:done:<id> rejected and leaves config untouched
    await msg("把 db-backup 改到 0 11 * * *", 9);
    const applyCb4 = sent.at(-1)!.reply_markup?.inline_keyboard[0]?.[0]?.callback_data || "";
    const pid4 = applyCb4.slice(9);
    const curCfg = await loadHubConfig(env);
    curCfg.jobs[0]!.cron = "0 12 * * *";
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(curCfg));
    await cb(applyCb4, 10);
    expect(JSON.parse(kv.store.get(`${AI_DONE_KV_PREFIX}${pid4}`)!)).toMatchObject({ status: "rejected" });
    expect((await loadHubConfig(env)).jobs[0]!.cron).toBe("0 12 * * *");

    // /ai preserves newlines & bounded Telegram card stays <= 3800 chars with intact HTML escaping
    await msg("/ai 30 8 * * *\n99 8 * * *", 11);
    expect(sent.at(-1)!.reply_markup?.inline_keyboard[0]?.[0]?.callback_data).toBe("panel:home");
    await msg("把 db-backup 改到 0 11 * * * long-advice", 16);
    expect(sent.at(-1)!.text.length).toBeLessThanOrEqual(3800);
    expect(sent.at(-1)!.text).toContain('&lt;div class=&quot;x&quot;&gt;raw&lt;/div&gt; &amp; &quot;q&quot;');

    // awaiting_custom_cron: invalid cron keeps step + wiz:cancel & wiz:scan clear step/candidate + valid cron locks target
    const cand = { repo: "octo/good", repoPrivate: false, workflowName: "Good", workflowFile: "run.yml", defaultBranch: "main", alreadyManaged: false };
    await saveWizardSession(env, { step: "awaiting_custom_cron", selectedCandidate: cand });
    await msg("30 8 * * * 2026", 12);
    expect((await loadWizardSession(env)).step).toBe("awaiting_custom_cron");
    expect(sent.at(-1)!.reply_markup?.inline_keyboard[0]?.[0]?.callback_data).toBe("wiz:cancel");
    await cb("wiz:cancel", 13);
    expect((await loadWizardSession(env)).step).toBeUndefined();
    expect((await loadWizardSession(env)).selectedCandidate).toBeUndefined();
    await saveWizardSession(env, { step: "awaiting_custom_cron", selectedCandidate: cand });
    await cb("wiz:scan", 14);
    expect((await loadWizardSession(env)).step).toBeUndefined();
    expect((await loadWizardSession(env)).selectedCandidate).toBeUndefined();
    await saveWizardSession(env, { step: "awaiting_custom_cron", selectedCandidate: cand });
    const put = vi.spyOn(kv, "put").mockImplementationOnce(async (key) => {
      expect(key).toMatch(/^ai:plan:/);
      throw new Error("Simulated plan save failure");
    });
    await msg("把 octo/other 加进来 45 8 * * *", 15);
    expect(put).toHaveBeenCalledTimes(1);
    put.mockRestore();
    expect((await loadWizardSession(env))).toMatchObject({ step: "awaiting_custom_cron", selectedCandidate: cand });
    expect(sent.at(-1)!.text).toContain("重试");

    const writesBeforeSessionFailure = kv.putKeys.length;
    kv.failNextPutKey = WIZARD_SESSION_KV_KEY;
    await msg("把 octo/other 加进来 45 8 * * *", 25);
    const savedBeforeSessionFailure = kv.putKeys.slice(writesBeforeSessionFailure);
    expect(savedBeforeSessionFailure).toEqual([expect.stringMatching(/^ai:plan:/)]);
    expect(await loadWizardSession(env)).toMatchObject({ step: "awaiting_custom_cron", selectedCandidate: cand });
    expect(sent.at(-1)!.text).toContain("请重新发送定时以重试");
    expect(sent.at(-1)!.reply_markup?.inline_keyboard.flat().some((button) => button.callback_data?.startsWith("ai:apply:"))).toBeFalsy();

    await msg("把 octo/other 加进来 45 8 * * *", 17);
    expect((await loadWizardSession(env)).step).toBeUndefined();
    const lockedPid = (sent.at(-1)!.reply_markup?.inline_keyboard[0]?.[0]?.callback_data || "").slice(9);
    const lockedPlan = JSON.parse(kv.store.get(`${AI_PLAN_KV_PREFIX}${lockedPid}`)!) as AiConfigPlan;
    expect(lockedPlan.actions[0]).toMatchObject({
      type: "upsert_job", job: { repo: "octo/good", workflow: "run.yml", cron: "45 8 * * *" },
      expected: { mode: "insert" },
    });

    const jobs = Array.from({ length: 20 }, (_, index) => ({
      id: `bulk-${index}`, name: `Job ${index} `.padEnd(250, "&"),
      repo: `octo/bulk-${index}`, workflow: "daily.yml", cron: "0 9 * * *",
    }));
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs }));
    await msg("删除所有任务", 18);
    const bulkCard = sent.at(-1)!;
    expect(bulkCard.text.length).toBeLessThanOrEqual(3800);
    expect(bulkCard.text.match(/• 🗑️ 移除任务/g)).toHaveLength(20);
    for (const job of jobs) expect(bulkCard.text).toContain(`[${job.id}]`);
    expect(bulkCard.reply_markup?.inline_keyboard[0]?.[0]?.callback_data).toMatch(/^ai:apply:/);
    expect(bulkCard.reply_markup?.inline_keyboard[0]?.[1]?.callback_data).toMatch(/^ai:cancel:/);

    const backups = jobs.map((job, index) => ({
      ...job, name: "Backup",
      id: index === 0 ? "production-database-backup-east"
        : index === 1 ? "production-database-backup-west" : `backup-${index}`,
    }));
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: backups }));
    await msg("删除所有任务", 19);
    const backupCard = sent.at(-1)!;
    expect(backupCard.text.length).toBeLessThanOrEqual(3800);
    expect(backupCard.text.match(/• 🗑️ 移除任务/g)).toHaveLength(20);
    for (const job of backups) expect(backupCard.text).toContain(`<b>Backup</b> [${job.id}]`);
    expect(backupCard.reply_markup?.inline_keyboard[0]?.[0]?.callback_data).toMatch(/^ai:apply:/);

    const longIds = jobs.map((job, index) => ({ ...job, name: "Backup", id: `${"production-backup-".repeat(15)}${index}` }));
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: longIds }));
    await msg("删除所有任务", 20);
    const callbacks = () => sent.at(-1)!.reply_markup?.inline_keyboard.flat()
      .map((button) => button.callback_data || "") ?? [];
    const next = callbacks().find((data) => data.startsWith("ai:page:"))!;
    expect(next).toMatch(/^ai:page:[a-f0-9]+:1$/);
    const pid = next.split(":")[2]!;
    const planKey = `${AI_PLAN_KV_PREFIX}${pid}`;
    const snapshot = kv.store.get(planKey);
    const writesBeforePaging = kv.putCount;
    const pages: string[] = [];
    for (let index = 0; index < 20; index++) {
      const card = sent.at(-1)!;
      expect(card.text.length).toBeLessThanOrEqual(3800);
      expect(card.text).toContain(`第 ${index + 1}/`);
      expect(callbacks()).toContain(`ai:cancel:${pid}`);
      pages.push(card.text);
      const more = `ai:page:${pid}:${index + 1}`;
      if (!callbacks().includes(more)) {
        expect(callbacks()).toContain(`ai:apply:${pid}`);
        expect(callbacks()).toContain(`ai:page:${pid}:${index - 1}`);
        break;
      }
      expect(callbacks()).not.toContain(`ai:apply:${pid}`);
      await cb(more, 30 + index);
    }
    expect(pages.length).toBeGreaterThan(1);
    for (const job of longIds) expect(pages.filter((page) => page.includes(`[${job.id}]`))).toHaveLength(1);
    expect(pages.join("\n").match(/• 🗑️ 移除任务/g)).toHaveLength(20);
    await cb(`ai:page:${pid}:${pages.length - 2}`, 60);
    expect(sent.at(-1)!.text).toBe(pages.at(-2));
    expect(kv.putCount).toBe(writesBeforePaging);
    expect(kv.store.get(planKey)).toBe(snapshot);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("records a recovery receipt and enforces the apply confirmation window", async () => {
    const kv = seedDemoJobs(new MemoryKV());
    const env = createEnv(kv);
    const plan: AiConfigPlan = {
      planId: "pause-retry", createdAtMs: Date.now(), engine: "builtin-nlp", summary: "Pause",
      actions: [{ type: "pause_job", jobId: "db-backup", jobName: "Database backup" }],
    };
    const post = (payload: unknown) => postApi(env, "/api/ai/apply", JSON.stringify({ plan: payload }));
    expect((await post({ ...plan, planId: undefined })).status).toBe(400);
    expect((await post({ ...plan, planId: "too!" })).status).toBe(400);
    expect((await post({ ...plan, createdAtMs: undefined })).status).toBe(400);
    expect((await post({ ...plan, createdAtMs: "today" })).status).toBe(400);
    expect((await post({ ...plan, createdAtMs: Date.now() - 31 * 60_000 })).status).toBe(409);
    expect((await post({ ...plan, createdAtMs: Date.now() + 6 * 60_000 })).status).toBe(409);
    expect(kv.putCount).toBe(0);

    const key = `${AI_DONE_KV_PREFIX}${plan.planId}`;
    kv.failNextPutKey = key;
    await expect(applyAiConfigPlan(env, plan)).rejects.toThrow("Simulated KV write failure");
    expect((await loadHubState(env)).pausedJobs).toContain("db-backup");
    const writesBeforeRetry = kv.putKeys.length;
    expect(await applyAiConfigPlan(env, plan)).toMatchObject({ alreadyApplied: true, appliedCount: 0 });
    expect(kv.putKeys.slice(writesBeforeRetry)).toEqual([key]);

    const state = await loadHubState(env);
    state.pausedJobs = [];
    await saveHubState(env, state);
    const writesBeforeReplay = kv.putCount;
    const stale = { ...plan, createdAtMs: Date.now() - 25 * 3600_000 };
    expect(await applyAiConfigPlan(env, stale)).toMatchObject({ alreadyApplied: true, appliedCount: 0 });
    kv.store.delete(key);
    expect((await post(stale)).status).toBe(409);
    expect(kv.putCount).toBe(writesBeforeReplay);
    expect((await loadHubState(env)).pausedJobs).toEqual([]);
  });

  it("loads disabled legacy jobs with empty workflows and still validates new AI upserts strictly", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const job = { id: "legacy", name: "Legacy", repo: "octo/legacy", workflow: "", cron: "0 8 * * *", enabled: false };
    const other = { ...job, id: "working", repo: "octo/working", workflow: "daily.yml", enabled: true };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [job, other] }));
    expect((await loadHubConfig(env)).jobs).toMatchObject([job, other]);
    const plan = await planConfigFromNaturalLanguage("把 working 改到每天9点", env);
    expect((await applyAiConfigPlan(env, plan)).config.jobs).toMatchObject([job, { ...other, cron: "0 9 * * *" }]);
    const invalid = { ...plan, planId: "empty-workflow", actions: [{ type: "upsert_job", job }] };
    expect((await postApi(env, "/api/ai/apply", JSON.stringify({ plan: invalid }))).status).toBe(400);
  });

  it("returns 409 for stale upsert inserts and updates, and recovers a config write before its receipt", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const apply = (plan: unknown) => postApi(env, "/api/ai/apply", JSON.stringify({ plan }));
    const preview = async (prompt: string) => {
      const response = await postApi(env, "/api/ai/plan", JSON.stringify({ prompt }));
      expect(response.status).toBe(200);
      return ((await response.json()) as { plan: AiConfigPlan }).plan;
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [] }));
    const insert = await preview("把 octo/demo 的 daily.yml 加进来");
    expect(insert.actions).toMatchObject([{ type: "upsert_job", expected: { mode: "insert" } }]);

    const manual = { id: "manual-demo", name: "Manual", repo: "OCTO/demo", workflow: "daily.yml", cron: "0 17 * * *" };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [manual] }));
    const writesAfterManualInsert = kv.putCount;
    expect((await apply(insert)).status).toBe(409);
    expect(kv.putCount).toBe(writesAfterManualInsert);
    expect((await loadHubConfig(env)).jobs).toMatchObject([manual]);

    const update = await preview("把 octo/demo 的 daily.yml 加进来每天9点");
    const action = update.actions[0]!;
    expect(action).toMatchObject({
      type: "upsert_job", job: { id: manual.id, cron: "0 9 * * *" },
      expected: { mode: "update", jobId: manual.id, previous: manual },
    });
    for (const expected of [
      null, { mode: "insert", jobId: manual.id },
      { mode: "update", jobId: manual.id, previous: {} },
      { mode: "update", jobId: manual.id, previous: { ...manual, enabled: "false" } },
      { mode: "update", jobId: "wrong-id", previous: manual },
    ]) {
      expect((await apply({ ...update, actions: [{ ...action, expected }] })).status).toBe(400);
    }

    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [{ ...manual, name: "Renamed" }] }));
    const writesAfterRename = kv.putCount;
    expect((await apply(update)).status).toBe(409);
    expect(kv.putCount).toBe(writesAfterRename);
    expect((await loadHubConfig(env)).jobs).toMatchObject([{ ...manual, name: "Renamed" }]);

    const retryUpdate = await preview("把 octo/demo 的 daily.yml 加进来每天9点");
    for (const plan of [retryUpdate, await preview("把 octo/new-demo 的 daily.yml 加进来")]) {
      const receipt = `${AI_DONE_KV_PREFIX}${plan.planId}`;
      kv.failNextPutKey = receipt;
      await expect(applyAiConfigPlan(env, plan)).rejects.toThrow("Simulated KV write failure");
      expect(kv.store.has(receipt)).toBe(false);
      const beforeRetry = kv.putKeys.length;
      expect(await applyAiConfigPlan(env, plan)).toMatchObject({ alreadyApplied: true, appliedCount: 0 });
      expect(kv.putKeys.slice(beforeRetry)).toEqual([receipt]);
      const beforeReplay = kv.putCount;
      expect(await applyAiConfigPlan(env, plan)).toMatchObject({ alreadyApplied: true, appliedCount: 0 });
      expect(kv.putCount).toBe(beforeReplay);
    }
    expect((await loadHubConfig(env)).jobs).toMatchObject([
      { ...manual, repo: "octo/demo", name: "Renamed", cron: "0 9 * * *" },
      { id: "new-demo", repo: "octo/new-demo", cron: "30 8 * * *" },
    ]);
  });

  it("resolves duplicate canonical workflows by exact job ID", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const job = { id: "hourly", name: "Hourly", repo: "octo/demo", workflow: "daily.yml", cron: "0 * * * *" };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [job, { ...job, id: "nightly", name: "Nightly" }] }));
    expect((await planConfigFromNaturalLanguage("暂停 octo/demo daily.yml", env)).actions).toEqual([]);

    const plan: AiConfigPlan = {
      planId: "dupe-canonical", createdAtMs: Date.now(), engine: "builtin-nlp", summary: "Update",
      actions: [{ type: "upsert_job", job: { id: "nightly", repo: "OCTO/demo", workflow: "daily.yml", cron: "0 23 * * *" } }],
    };
    const puts = kv.putCount;
    const ambiguous = {
      ...plan,
      actions: [{ type: "upsert_job", job: { ...job, id: "other" } }],
    };
    expect((await postApi(env, "/api/ai/apply", JSON.stringify({ plan: ambiguous }))).status).toBe(409);
    expect(kv.putCount).toBe(puts);
    const applied = await applyAiConfigPlan(env, plan);
    expect(applied.config.jobs.map(({ id, cron }) => [id, cron]))
      .toEqual([["hourly", "0 * * * *"], ["nightly", "0 23 * * *"]]);
  });

  it("validates /api/ai/apply (400/409/500), delayed replay receipt, required oldCron, canonical replan preserving fields, legacy null KV, and cross-key retry", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { GITHUB_PAT: "github_pat_ok" });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const mkPlan = (actions: AiConfigPlan["actions"], planId = crypto.randomUUID() as string): AiConfigPlan =>
      ({ planId, engine: "builtin-nlp", summary: "t", actions, createdAtMs: Date.now() });

    // Legacy KV config with null optional fields loads cleanly with defaults
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({
      timezone: "Asia/Shanghai",
      jobs: [{ id: "legacy", name: null, repo: "octo/leg", workflow: "l.yml", cron: "0 8 * * *", ref: null, timezone: null, inputs: null, maxRetries: null, timeoutMinutes: 0, keepAlive: null, enabled: null }],
    }));
    expect((await loadHubConfig(env)).jobs[0]).toMatchObject({ id: "legacy", name: "legacy", ref: "main", maxRetries: 1, timeoutMinutes: 0, keepAlive: true, enabled: true });
    seedDemoJobs(kv);

    expect((await postApi(env, "/api/ai/apply", "{bad")).status).toBe(400);
    expect((await postApi(env, "/api/ai/apply", "[]")).status).toBe(400);
    expect((await postApi(env, "/api/ai/apply", JSON.stringify({ plan: mkPlan([]) }))).status).toBe(400);
    for (const badActions of [
      [{ type: "pause_job", jobId: 123 }],
      [{ type: "update_cron", jobId: "db-backup", newCron: "0 9 * * *" }],
      [{ type: "update_cron", jobId: "db-backup", oldCron: "", newCron: "0 9 * * *" }],
      [{ type: "update_cron", jobId: "db-backup", oldCron: 123, newCron: "0 9 * * *" }],
      [{ type: "upsert_job", job: { id: "b1", name: "B", repo: "a/b", workflow: "a.yml", cron: "0 9 * * *", timezone: "Mars/Bad" } }],
      [{ type: "upsert_job", job: { id: "b2", name: "B", repo: "a/b", workflow: "a.yml", cron: "0 9 * * *", ref: 123 } }],
      [{ type: "upsert_job", job: { id: "b3", name: "B", repo: "a/b", workflow: "a.yml", cron: "0 9 * * *", inputs: ["bad"] } }],
      [{ type: "upsert_job", job: { id: "b4", name: "B", repo: "a/b", workflow: "a.yml", cron: "0 9 * * *", keepAlive: null } }],
      [{ type: "remove_job", jobId: "db-backup", jobName: "db" }, { type: "update_cron", jobId: "db-backup", jobName: "db", oldCron: "30 8 * * *", newCron: "0 9 * * *" }],
      [{ type: "upsert_job", job: { id: "dup", name: "D", repo: "a/b", workflow: "a.yml", cron: "0 9 * * *" } }, { type: "update_cron", jobId: "dup", jobName: "D", oldCron: "0 9 * * *", newCron: "0 10 * * *" }],
      [{ type: "upsert_job", job: { id: "dup", name: "D", repo: "a/b", workflow: "a.yml", cron: "0 9 * * *" } }, { type: "upsert_job", job: { id: "dup", name: "D2", repo: "a/b", workflow: "a.yml", cron: "0 10 * * *" } }],
    ]) {
      expect((await postApi(env, "/api/ai/apply", JSON.stringify({ plan: { ...mkPlan([]), actions: badActions } }))).status).toBe(400);
    }
    expect((await postApi(env, "/api/ai/apply", JSON.stringify({ plan: mkPlan([{ type: "update_cron", jobId: "db-backup", jobName: "db", oldCron: "0 1 * * *", newCron: "0 9 * * *" }]) }))).status).toBe(409);
    expect((await postApi(env, "/api/ai/apply", JSON.stringify({ plan: mkPlan([{ type: "pause_job", jobId: "ghost", jobName: "g" }]) }))).status).toBe(409);

    // Delayed replay with planId: apply pause -> manually resume -> replay same planId -> 0 KV puts & stays resumed!
    const pausePlan = mkPlan([{ type: "pause_job", jobId: "db-backup", jobName: "db" }], "plan-replay-1");
    expect((await applyAiConfigPlan(env, pausePlan)).alreadyApplied).toBe(false);
    expect((await loadHubState(env)).pausedJobs).toContain("db-backup");
    const st = await loadHubState(env);
    st.pausedJobs = st.pausedJobs.filter((id) => id !== "db-backup");
    await saveHubState(env, st);
    const putsBeforeReplay = kv.putCount;
    expect(await applyAiConfigPlan(env, pausePlan)).toMatchObject({ appliedCount: 0, alreadyApplied: true });
    expect(kv.putCount).toBe(putsBeforeReplay);
    expect((await loadHubState(env)).pausedJobs).not.toContain("db-backup");

    const rssPlan = mkPlan([{ type: "update_cron", jobId: " rss-digest ", jobName: "rss", oldCron: "30 8 * * *", newCron: "0   9 * * *" }]);
    const updRss = await applyAiConfigPlan(env, rssPlan);
    expect(updRss.config.jobs.find((j) => j.id === "rss-digest")).toMatchObject({ cron: "0 9 * * *", inputs: { max_items: "20" }, timeoutMinutes: 15, ref: "main" });
    const putsAfterRss = kv.putCount;
    expect(await applyAiConfigPlan(env, rssPlan)).toMatchObject({ appliedCount: 0, alreadyApplied: true });
    expect(kv.putCount).toBe(putsAfterRss);

    // Collision allocation (foo -> foo-2), canonical (repo.toLowerCase(), workflow) replan updates foo-2 without creating foo-3 & preserves fields, plan-wide resolved-ID conflict -> 400
    const baseCfg = await loadHubConfig(env);
    baseCfg.jobs.push({ id: "foo", name: "Existing", repo: "a/old", workflow: "old.yml", cron: "0 7 * * *" });
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(baseCfg));
    const collidePlan = mkPlan([{ type: "upsert_job", job: { id: "foo", name: "   ", repo: "b/new", workflow: "new.yml", ref: "develop", timeoutMinutes: 30, inputs: { k: "v" }, cron: "30 8 * * *", ...({ extraField: "drop" } as Record<string, unknown>) } }]);
    const firstCollide = await applyAiConfigPlan(env, collidePlan);
    expect(firstCollide.config.jobs.some((j) => j.id === "foo-2" && j.repo === "b/new" && !("extraField" in j))).toBe(true);
    const putsBefore = kv.putCount;
    expect(await applyAiConfigPlan(env, collidePlan)).toMatchObject({ appliedCount: 0, alreadyApplied: true });
    expect(kv.putCount).toBe(putsBefore);
    const replan = await applyAiConfigPlan(env, mkPlan([{ type: "upsert_job", job: { id: "foo", name: "Updated", repo: "B/New", workflow: "new.yml", cron: "0 9 * * *" } }]));
    expect(replan.config.jobs.filter((j) => j.id.startsWith("foo"))).toHaveLength(2);
    expect(replan.config.jobs.find((j) => j.id === "foo-2")).toMatchObject({ name: "Updated", cron: "0 9 * * *", ref: "develop", timeoutMinutes: 30, inputs: { k: "v" } });
    expect((await postApi(env, "/api/ai/apply", JSON.stringify({ plan: mkPlan([
      { type: "upsert_job", job: { id: "foo", name: "X", repo: "b/new", workflow: "new.yml", cron: "15 9 * * *" } },
      { type: "update_cron", jobId: "foo-2", jobName: "foo-2", oldCron: "0 9 * * *", newCron: "20 9 * * *" },
    ]) }))).status).toBe(400);

    const longId = await applyAiConfigPlan(env, mkPlan([{ type: "upsert_job", job: { id: "z".repeat(75), name: "Long", repo: "c/long", workflow: "l.yml", cron: "30 8 * * *" } }]));
    expect(longId.config.jobs.at(-1)!.id.length).toBeLessThanOrEqual(60);

    const crossPlan = mkPlan([
      { type: "update_cron", jobId: "db-backup", jobName: "db", oldCron: "30 8 * * *", newCron: "15 10 * * *" },
      { type: "pause_job", jobId: "db-backup", jobName: "db" },
    ], "plan-cross-1");
    kv.failNextPutKey = HUB_STATE_KV_KEY;
    expect((await postApi(env, "/api/ai/apply", JSON.stringify({ plan: crossPlan }))).status).toBe(500);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect((await postApi(env, "/api/ai/apply", JSON.stringify({ plan: crossPlan }))).status).toBe(200);
    expect((await loadHubState(env)).pausedJobs).toContain("db-backup");
    expect((await loadHubConfig(env)).jobs.find((j) => j.id === "db-backup")?.cron).toBe("15 10 * * *");
  });
});
