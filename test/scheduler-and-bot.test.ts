import { afterEach, describe, expect, it, vi } from "vitest";
import { DYNAMIC_JOBS_KV_KEY } from "../src/config";
import worker from "../src/index";
import { runScheduledTick } from "../src/scheduler";
import type { AppEnv, HubConfig } from "../src/types";

class MemoryKV {
  public store = new Map<string, string>();
  public writeCount = 0;

  async get(key: string, type?: string): Promise<unknown> {
    const raw = this.store.get(key);
    if (raw === undefined) return null;
    if (type === "json") return JSON.parse(raw) as unknown;
    return raw;
  }

  async put(key: string, value: string): Promise<void> {
    this.writeCount += 1;
    this.store.set(key, value);
  }
}

function createTestEnv(kv: MemoryKV, overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    STATE_KV: kv as unknown as KVNamespace,
    DEFAULT_TIMEZONE: "Asia/Shanghai",
    LOG_TAIL_LINES: "5",
    PAT_EXPIRES_AT: "2026-12-10",
    GITHUB_PAT: "github_pat_unit_test",
    TG_BOT_TOKEN: "123456:TEST_BOT_TOKEN",
    TG_CHAT_ID: "88888888",
    TG_WEBHOOK_SECRET: "top_secret_webhook_token",
    TRIGGER_SECRET: "top_secret_http_trigger",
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

describe("Scheduler State Machine & Telegram Interactive Console", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("performs zero KV writes on idle ticks and consolidates fast + slow jobs into 1 Telegram digest", async () => {
    const kv = new MemoryKV();
    const testConfig: HubConfig = {
      title: "📋 每日自动任务早报",
      timezone: "Asia/Shanghai",
      jobs: [
        {
          id: "fast-job",
          name: "极速签到",
          repo: "demo/fast-repo",
          workflow: "fast.yml",
          cron: "30 8 * * *",
          maxRetries: 1,
        },
        {
          id: "slow-job",
          name: "慢速阅读",
          repo: "demo/slow-repo",
          workflow: "slow.yml",
          cron: "30 8 * * *",
          maxRetries: 1,
        },
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(testConfig));

    const tgMessages: string[] = [];
    let slowCompleted = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("api.telegram.org")) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        tgMessages.push(body.text);
        return Response.json({ ok: true });
      }

      // Keepalive workflow info check
      if (method === "GET" && url.match(/\/actions\/workflows\/(fast|slow)\.yml$/)) {
        return Response.json({ id: 1, name: "wf", path: "wf.yml", state: "active" });
      }

      // Dispatch
      if (method === "POST" && url.endsWith("/dispatches")) {
        return new Response(null, { status: 204 });
      }

      // Find run
      if (url.includes("/workflows/fast.yml/runs")) {
        return Response.json({
          workflow_runs: [
            {
              id: 101,
              head_branch: "main",
              event: "workflow_dispatch",
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/demo/fast-repo/actions/runs/101",
              created_at: "2026-12-02T00:30:05Z",
              run_started_at: "2026-12-02T00:30:05Z",
              updated_at: "2026-12-02T00:30:23Z",
            },
          ],
        });
      }

      if (url.includes("/workflows/slow.yml/runs") || url.endsWith("/actions/runs/202")) {
        return Response.json(
          url.endsWith("/actions/runs/202")
            ? {
                id: 202,
                head_branch: "main",
                event: "workflow_dispatch",
                status: slowCompleted ? "completed" : "in_progress",
                conclusion: slowCompleted ? "success" : null,
                html_url: "https://github.com/demo/slow-repo/actions/runs/202",
                created_at: "2026-12-02T00:30:06Z",
                run_started_at: "2026-12-02T00:30:06Z",
                updated_at: "2026-12-02T01:15:06Z",
              }
            : {
                workflow_runs: [
                  {
                    id: 202,
                    head_branch: "main",
                    event: "workflow_dispatch",
                    status: "in_progress",
                    conclusion: null,
                    html_url: "https://github.com/demo/slow-repo/actions/runs/202",
                    created_at: "2026-12-02T00:30:06Z",
                    run_started_at: "2026-12-02T00:30:06Z",
                    updated_at: "2026-12-02T00:35:00Z",
                  },
                ],
              },
        );
      }

      if (url.includes("/runs/101/jobs")) {
        return Response.json({
          jobs: [{ id: 1001, name: "job", status: "completed", conclusion: "success" }],
        });
      }
      if (url.includes("/runs/202/jobs")) {
        return Response.json({
          jobs: [{ id: 2002, name: "job", status: "completed", conclusion: "success" }],
        });
      }
      if (url.endsWith("/jobs/1001/logs")) {
        return new Response("2026-12-02T00:30:20Z 🎉 极速签到 +10 积分\n", { status: 200 });
      }
      if (url.endsWith("/jobs/2002/logs")) {
        return new Response("2026-12-02T01:15:00Z 📚 阅读满 45 分钟，兑换 +1 书币\n", {
          status: 200,
        });
      }

      return new Response("Not Found", { status: 404 });
    });

    const env = createTestEnv(kv);

    // First idle tick at 08:00 Beijing initializes weekly keepalive timestamp
    await runScheduledTick(env, Date.parse("2026-12-02T00:00:00Z"));
    const writesAfterInit = kv.writeCount;

    // Second idle tick at 08:05 Beijing MUST perform ZERO KV writes!
    const idleRes = await runScheduledTick(env, Date.parse("2026-12-02T00:05:00Z"));
    expect(idleRes.kvWritten).toBe(false);
    expect(kv.writeCount).toBe(writesAfterInit);

    // 08:30 Beijing tick dispatches both fast-job and slow-job
    const dispatchRes = await runScheduledTick(env, Date.parse("2026-12-02T00:30:05Z"));
    expect(dispatchRes.dispatchedJobs).toEqual(["fast-job", "slow-job"]);
    expect(tgMessages).toHaveLength(0);

    // 08:35 Beijing tick: fast-job finishes, slow-job still in_progress -> NO premature message!
    const midRes = await runScheduledTick(env, Date.parse("2026-12-02T00:35:05Z"));
    expect(midRes.completedBatches).toBe(0);
    expect(midRes.activeBatchesRemaining).toBe(1);
    expect(tgMessages).toHaveLength(0);

    // 09:16 Beijing tick: slow-job finishes -> sends ONE consolidated 2-in-1 morning digest!
    slowCompleted = true;
    const finalRes = await runScheduledTick(env, Date.parse("2026-12-02T01:16:00Z"));
    expect(finalRes.completedBatches).toBe(1);
    expect(finalRes.activeBatchesRemaining).toBe(0);
    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]).toContain("成功 <b>2</b> / 共 <b>2</b> 项");
    expect(tgMessages[0]).toContain("极速签到 +10 积分");
    expect(tgMessages[0]).toContain("兑换 +1 书币");
    expect(tgMessages[0]).toContain("8 天后（2026-12-10）到期"); // PAT expiry warning!
  });

  it("redelivers dropped runs and auto-retries transient job failures via rerun-failed-jobs", async () => {
    const kv = new MemoryKV();
    const testConfig: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        {
          id: "flaky-job",
          name: "偶发抖动任务",
          repo: "demo/flaky-repo",
          workflow: "flaky.yml",
          cron: "0 9 * * *",
          maxRetries: 1,
        },
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(testConfig));

    let dispatchCount = 0;
    let rerunCount = 0;
    let phase: "missing" | "failed_once" | "recovered" = "missing";
    const tgMessages: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("api.telegram.org")) {
        tgMessages.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (method === "GET" && url.endsWith("/workflows/flaky.yml")) {
        return Response.json({ id: 1, name: "wf", path: "flaky.yml", state: "active" });
      }
      if (method === "POST" && url.endsWith("/dispatches")) {
        dispatchCount += 1;
        return new Response(null, { status: 204 });
      }
      if (url.includes("/workflows/flaky.yml/runs")) {
        if (phase === "missing") {
          return Response.json({ workflow_runs: [] });
        }
        return Response.json({
          workflow_runs: [
            {
              id: 777,
              head_branch: "main",
              event: "workflow_dispatch",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/demo/flaky-repo/actions/runs/777",
              created_at: "2026-12-02T01:04:10Z",
              updated_at: "2026-12-02T01:04:40Z",
            },
          ],
        });
      }
      if (method === "POST" && url.endsWith("/runs/777/rerun-failed-jobs")) {
        rerunCount += 1;
        phase = "recovered";
        return new Response(null, { status: 201 });
      }
      if (url.endsWith("/actions/runs/777")) {
        return Response.json({
          id: 777,
          head_branch: "main",
          event: "workflow_dispatch",
          status: "completed",
          conclusion: phase === "recovered" ? "success" : "failure",
          html_url: "https://github.com/demo/flaky-repo/actions/runs/777",
          created_at: "2026-12-02T01:04:10Z",
          updated_at: "2026-12-02T01:08:20Z",
        });
      }
      if (url.includes("/runs/777/jobs")) {
        return Response.json({
          jobs: [{ id: 7001, name: "job", status: "completed", conclusion: "success" }],
        });
      }
      if (url.endsWith("/jobs/7001/logs")) {
        return new Response("2026-12-02T01:08:19Z ✅ 重试后成功\n", { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const env = createTestEnv(kv, { PAT_EXPIRES_AT: "" });

    // 09:00 Beijing -> initial dispatch (#1)
    await runScheduledTick(env, Date.parse("2026-12-02T01:00:05Z"));
    expect(dispatchCount).toBe(1);

    // 09:04 Beijing -> GitHub dropped run -> auto redelivers (#2)!
    await runScheduledTick(env, Date.parse("2026-12-02T01:04:05Z"));
    expect(dispatchCount).toBe(2);

    // 09:05 Beijing -> run #777 appears with conclusion=failure -> triggers rerun-failed-jobs!
    phase = "failed_once";
    await runScheduledTick(env, Date.parse("2026-12-02T01:05:05Z"));
    expect(rerunCount).toBe(1);
    expect(tgMessages).toHaveLength(0);

    // 09:10 Beijing -> rerun succeeded -> sends digest with both badges!
    await runScheduledTick(env, Date.parse("2026-12-02T01:10:05Z"));
    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]).toContain("重试恢复");
    expect(tgMessages[0]).toContain("漏跑补发");
  });

  it("enforces constant-time webhook auth and handles /pause, /status, /run, and /logs commands", async () => {
    const kv = new MemoryKV();
    const testConfig: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        {
          id: "demo",
          name: "示例任务",
          repo: "octocat/demo",
          workflow: "demo.yml",
          cron: "30 8 * * *",
        },
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(testConfig));
    const env = createTestEnv(kv);

    const tgReplies: string[] = [];
    let dispatchedPayload: unknown = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        tgReplies.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/dispatches")) {
        dispatchedPayload = JSON.parse(String(init?.body));
        return new Response(null, { status: 204 });
      }
      if (url.includes("/workflows/demo.yml/runs?per_page=1")) {
        return Response.json({
          workflow_runs: [
            {
              id: 321,
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/octocat/demo/actions/runs/321",
              created_at: "2026-12-02T00:30:00Z",
              updated_at: "2026-12-02T00:30:20Z",
            },
          ],
        });
      }
      if (url.includes("/runs/321/jobs")) {
        return Response.json({
          jobs: [{ id: 3210, name: "run", status: "completed", conclusion: "success" }],
        });
      }
      if (url.endsWith("/jobs/3210/logs")) {
        return new Response("2026-12-02T00:30:18Z Hello from action log <ok>\n", { status: 200 });
      }
      return Response.json({ id: 1, name: "wf", path: "demo.yml", state: "active" });
    });

    // 1. Reject bad secret token with 401
    const { ctx: ctx1 } = createExecutionContext();
    const unauthResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong_secret" },
        body: JSON.stringify({ update_id: 1 }),
      }),
      env,
      ctx1,
    );
    expect(unauthResp.status).toBe(401);

    // 2. /pause demo prevents cron from firing
    const sendCmd = async (text: string) => {
      const { ctx, flush } = createExecutionContext();
      const resp = await worker.fetch(
        new Request("https://hub.example.workers.dev/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "top_secret_webhook_token",
          },
          body: JSON.stringify({
            update_id: 2,
            message: { message_id: 10, text, chat: { id: 88888888, type: "private" } },
          }),
        }),
        env,
        ctx,
      );
      expect(resp.status).toBe(200);
      await flush();
    };

    await sendCmd("/pause demo");
    expect(tgReplies.at(-1)).toContain("已暂停");

    const pausedTick = await runScheduledTick(env, Date.parse("2026-12-02T00:30:10Z"));
    expect(pausedTick.dispatchedJobs).toEqual([]);

    // 3. /status shows paused state
    await sendCmd("/status");
    expect(tgReplies.at(-1)).toContain("已暂停定时");

    // 4. /run demo target_minutes=15 dispatches with inputs
    await sendCmd("/run demo target_minutes=15");
    expect(dispatchedPayload).toEqual({
      ref: "main",
      inputs: { target_minutes: "15" },
    });
    expect(tgReplies.at(-1)).toContain("已触发 <b>1/1</b>");

    // 5. /logs demo escapes HTML entities safely
    await sendCmd("/logs demo 10");
    expect(tgReplies.at(-1)).toContain("Hello from action log &lt;ok&gt;");
  });

  it("serves Web UI + Recommended Check-in Catalog and handles Telegram inline button callbacks", async () => {
    const kv = new MemoryKV();
    const env = createTestEnv(kv);

    const editedPanels: string[] = [];
    const answeredCallbacks: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/editMessageText")) {
        editedPanels.push(String(init?.body));
        return Response.json({ ok: true });
      }
      if (url.endsWith("/answerCallbackQuery")) {
        const body = JSON.parse(String(init?.body)) as { text?: string };
        answeredCallbacks.push(body.text ?? "");
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    });

    // 1. GET / serves Web Console & Recommended Check-in Actions Marketplace HTML
    const { ctx: c1 } = createExecutionContext();
    const uiResp = await worker.fetch(new Request("https://hub.example.workers.dev/"), env, c1);
    expect(uiResp.status).toBe(200);
    const uiHtml = await uiResp.text();
    expect(uiHtml).toContain("推荐 Check-in 精选广场");
    expect(uiHtml).toContain("BiliBiliToolPro");

    // 2. GET /api/catalog returns curated check-in repositories publicly
    const { ctx: c2 } = createExecutionContext();
    const catResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/catalog"),
      env,
      c2,
    );
    const catData = (await catResp.json()) as { items: Array<{ id: string }> };
    expect(catData.items.length).toBeGreaterThanOrEqual(8);

    // 3. POST /api/jobs dynamically adds a new job via Bearer TRIGGER_SECRET
    const { ctx: c3 } = createExecutionContext();
    const addResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/jobs", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer top_secret_http_trigger",
        },
        body: JSON.stringify({
          id: "v2ex",
          name: "V2EX每日签到",
          repo: "octocat/v2ex-checkin",
          workflow: "checkin.yml",
          cron: "30 8 * * *",
        }),
      }),
      env,
      c3,
    );
    expect(addResp.status).toBe(200);

    // 4. Telegram Inline Button callback (`rec:item:bilitool` and `tog:v2ex`) edits panel in-place
    const sendCallback = async (data: string) => {
      const { ctx, flush } = createExecutionContext();
      const resp = await worker.fetch(
        new Request("https://hub.example.workers.dev/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "top_secret_webhook_token",
          },
          body: JSON.stringify({
            update_id: 99,
            callback_query: {
              id: "cb_1",
              data,
              from: { id: 88888888 },
              message: {
                message_id: 500,
                chat: { id: 88888888, type: "private" },
              },
            },
          }),
        }),
        env,
        ctx,
      );
      expect(resp.status).toBe(200);
      await flush();
    };

    await sendCallback("rec:item:bilitool");
    expect(editedPanels.at(-1)).toContain("RayWangQvQ/BiliBiliToolPro");

    await sendCallback("tog:v2ex");
    expect(answeredCallbacks.at(-1)).toContain("已暂停：V2EX每日签到");
    expect(editedPanels.at(-1)).toContain("⏸️ 已暂停 · V2EX每日签到");
  });
});
