import { afterEach, describe, expect, it, vi } from "vitest";
import { DYNAMIC_JOBS_KV_KEY, HUB_STATE_KV_KEY, loadHubState, saveHubState } from "../src/config";
import {
  dispatchWorkflowDetailed,
  ensureWorkflowActive,
  fetchRunLogTailDetailed,
  findMatchingWorkflowRun,
  getLatestWorkflowRun,
  getWorkflowRun,
} from "../src/github";
import {
  createSubrequestBudget,
  generateLiveDigestHtml,
  MAX_SUBREQUESTS_PER_INVOCATION,
  runKeepAliveSweep,
  runScheduledTick,
  syncActiveBatchesNow,
  triggerManualBatch,
} from "../src/scheduler";
import type { AppEnv, HubConfig, HubPersistedState, JobConfig } from "../src/types";

class MemoryKV {
  public store = new Map<string, string>();
  public writeCount = 0;

  async get(key: string, type?: string): Promise<unknown> {
    const raw = this.store.get(key);
    if (raw === undefined) return null;
    return type === "json" ? (JSON.parse(raw) as unknown) : raw;
  }

  async put(key: string, value: string): Promise<void> {
    this.writeCount += 1;
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

function createEnv(kv: MemoryKV, overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    STATE_KV: kv as unknown as KVNamespace,
    GITHUB_PAT: "github_pat_pr2b_test",
    TG_BOT_TOKEN: "123456:PR2B_BOT_TOKEN",
    TG_CHAT_ID: "777777",
    DEFAULT_TIMEZONE: "Asia/Shanghai",
    LOG_TAIL_LINES: "4",
    ...overrides,
  };
}

function makeJob(id: string, overrides: Partial<JobConfig> = {}): JobConfig {
  return {
    id,
    name: `Job ${id}`,
    repo: `demo/${id}`,
    workflow: `${id}.yml`,
    cron: "0 3 1 1 *",
    keepAlive: true,
    enabled: true,
    ...overrides,
  };
}

describe("PR #2B: Strict pre-send subrequest budget enforcement", () => {
  afterEach(() => vi.restoreAllMocks());

  it("never exceeds the configured subrequest ceiling across an overloaded tick (redirects, reruns, redeliveries, keepalive, Telegram fallback)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);

    const dueJobs: JobConfig[] = Array.from({ length: 35 }, (_, idx) =>
      makeJob(`due-${idx + 1}`, { cron: "*/5 * * * *" }),
    );
    const config: HubConfig = {
      title: "Overloaded Fleet",
      timezone: "Asia/Shanghai",
      jobs: [
        makeJob("redirect-done", { cron: "0 1 1 1 *" }),
        makeJob("retry-me", { cron: "0 1 1 1 *", maxRetries: 1 }),
        makeJob("missed-redeliver", { cron: "0 1 1 1 *" }),
        ...dueJobs,
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const tNow = Date.parse("2026-12-10T01:00:05Z");
    const seededState: HubPersistedState = {
      firedMap: {},
      pausedJobs: [],
      latestRuns: {},
      // Make keepalive overdue (> 7 days ago) so keepalive competes in the exact same tick
      lastKeepAliveAt: new Date(tNow - 9 * 24 * 3600_000).toISOString(),
      activeBatches: [
        {
          batchId: "b-settled-pending",
          source: "cron",
          label: "already settled",
          createdAt: new Date(tNow - 10 * 60_000).toISOString(),
          items: [
            {
              jobId: "redirect-done",
              jobName: "Settled Prior",
              repo: "demo/redirect-done",
              workflow: "redirect-done.yml",
              ref: "main",
              dispatchedAt: new Date(tNow - 10 * 60_000).toISOString(),
              status: "completed",
              conclusion: "success",
              runId: 100,
              redeliverCount: 0,
              retryCount: 0,
              maxRetries: 0,
              timeoutMinutes: 75,
              logSummary: "prior ok",
            },
          ],
        },
        {
          batchId: "b-redirect",
          source: "cron",
          label: "redirect batch",
          createdAt: new Date(tNow - 4 * 60_000).toISOString(),
          items: [
            {
              jobId: "redirect-done",
              jobName: "Redirect Done",
              repo: "demo/redirect-done",
              workflow: "redirect-done.yml",
              ref: "main",
              dispatchedAt: new Date(tNow - 4 * 60_000).toISOString(),
              status: "running",
              conclusion: null,
              runId: 201,
              redeliverCount: 0,
              retryCount: 0,
              maxRetries: 0,
              timeoutMinutes: 75,
            },
          ],
        },
        {
          batchId: "b-retry",
          source: "cron",
          label: "retry batch",
          createdAt: new Date(tNow - 4 * 60_000).toISOString(),
          items: [
            {
              jobId: "retry-me",
              jobName: "Retry Me",
              repo: "demo/retry-me",
              workflow: "retry-me.yml",
              ref: "main",
              dispatchedAt: new Date(tNow - 4 * 60_000).toISOString(),
              status: "running",
              conclusion: null,
              runId: 202,
              redeliverCount: 0,
              retryCount: 0,
              maxRetries: 1,
              timeoutMinutes: 75,
            },
          ],
        },
        {
          batchId: "b-redeliver",
          source: "cron",
          label: "redeliver batch",
          createdAt: new Date(tNow - 4 * 60_000).toISOString(),
          items: [
            {
              jobId: "missed-redeliver",
              jobName: "Missed Redeliver",
              repo: "demo/missed-redeliver",
              workflow: "missed-redeliver.yml",
              ref: "main",
              dispatchedAt: new Date(tNow - 4 * 60_000).toISOString(),
              status: "dispatched",
              conclusion: null,
              redeliverCount: 0,
              retryCount: 0,
              maxRetries: 0,
              timeoutMinutes: 75,
            },
          ],
        },
      ],
    };
    await saveHubState(env, seededState, tNow);

    let actualFetchCount = 0;
    let tgHtmlRejectFirst = true;
    let tgFetchCount = 0;
    let redirectBlobFetchCount = 0;
    let rerunFetchCount = 0;
    let redeliverFetchCount = 0;
    let keepAliveEnableCount = 0;
    let dueDispatchCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      actualFetchCount += 1;
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("api.telegram.org")) {
        tgFetchCount += 1;
        // Trigger plaintext fallback (2 fetches per send) on first Telegram message
        const body = JSON.parse(String(init?.body)) as { parse_mode?: string };
        if (tgHtmlRejectFirst && body.parse_mode === "HTML") {
          tgHtmlRejectFirst = false;
          return new Response("Bad Request: can't parse entities", { status: 400 });
        }
        return Response.json({ ok: true });
      }
      if (method === "POST" && url.endsWith("/dispatches")) {
        if (url.includes("/missed-redeliver.yml/dispatches")) {
          redeliverFetchCount += 1;
        } else {
          dueDispatchCount += 1;
        }
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/runs/201")) {
        return Response.json({
          id: 201,
          run_attempt: 1,
          status: "completed",
          conclusion: "success",
          html_url: "https://github.com/demo/redirect-done/actions/runs/201",
          created_at: new Date(tNow - 4 * 60_000).toISOString(),
          updated_at: new Date(tNow - 60_000).toISOString(),
        });
      }
      if (url.endsWith("/runs/201/attempts/1/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 2010, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/jobs/2010/logs")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://pipelinesghubeus.blob.core.windows.net/logs/2010?sig=ok" },
        });
      }
      if (url.startsWith("https://pipelinesghubeus.blob.core.windows.net/")) {
        redirectBlobFetchCount += 1;
        return new Response("2026-12-10T00:59:00Z redirect ok\n", { status: 200 });
      }
      if (url.endsWith("/runs/202")) {
        return Response.json({
          id: 202,
          run_attempt: 1,
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/demo/retry-me/actions/runs/202",
          created_at: new Date(tNow - 4 * 60_000).toISOString(),
          updated_at: new Date(tNow - 60_000).toISOString(),
        });
      }
      if (method === "POST" && url.endsWith("/runs/202/rerun-failed-jobs")) {
        rerunFetchCount += 1;
        return new Response(null, { status: 201 });
      }
      if (url.includes("/workflows/missed-redeliver.yml/runs")) {
        return Response.json({ workflow_runs: [] });
      }
      if (method === "GET" && /\/actions\/workflows\/[^/?]+$/.test(url)) {
        return Response.json({ id: 1, name: "wf", path: "wf.yml", state: "disabled_inactivity" });
      }
      if (method === "PUT" && url.endsWith("/enable")) {
        keepAliveEnableCount += 1;
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const limit = MAX_SUBREQUESTS_PER_INVOCATION;
    const tick = await runScheduledTick(env, tNow, { subrequestLimit: limit, keepAliveBatchSize: 5 });

    expect(tick.ok).toBe(true);
    // Verify EVERY overloaded subsystem actually executed in the same tick
    expect(tgFetchCount).toBeGreaterThanOrEqual(3); // 2 (fallback) + 1 (redirect batch digest)
    expect(redirectBlobFetchCount).toBe(1);
    expect(rerunFetchCount).toBe(1);
    expect(redeliverFetchCount).toBe(1);
    expect(keepAliveEnableCount).toBeGreaterThanOrEqual(1);
    expect(dueDispatchCount).toBeGreaterThanOrEqual(1);
    expect(dueDispatchCount).toBeLessThan(dueJobs.length); // overflow deferred
    // Hard invariant: actual outbound fetches NEVER exceed configured ceiling or accounted budget
    expect(actualFetchCount).toBeLessThanOrEqual(limit);
    expect(tick.subrequestsUsed).toBeLessThanOrEqual(limit);
    expect(actualFetchCount).toBeLessThanOrEqual(tick.subrequestsUsed ?? 0);
  });

  it("blocks Telegram batch notification before fetch when budget is exhausted, preserving and delivering it on the next tick", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [makeJob("job-a", { keepAlive: false })],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const t0 = Date.parse("2026-12-10T02:00:00Z");
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {},
        activeBatches: [
          {
            batchId: "b-tight",
            source: "cron",
            label: "tight-budget",
            createdAt: new Date(t0 - 60_000).toISOString(),
            items: [
              {
                jobId: "job-a",
                jobName: "Job A",
                repo: "demo/job-a",
                workflow: "job-a.yml",
                ref: "main",
                dispatchedAt: new Date(t0 - 60_000).toISOString(),
                status: "running",
                conclusion: null,
                runId: 301,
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

    let fetchCount = 0;
    const tgMessages: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      fetchCount += 1;
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        tgMessages.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/runs/301")) {
        return Response.json({
          id: 301,
          run_attempt: 1,
          status: "completed",
          conclusion: "success",
          html_url: "https://github.com/demo/job-a/actions/runs/301",
          created_at: new Date(t0 - 60_000).toISOString(),
          updated_at: new Date(t0 - 10_000).toISOString(),
        });
      }
      if (url.endsWith("/runs/301/attempts/1/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 3010, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/jobs/3010/logs")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://pipelinesghubeus.blob.core.windows.net/logs/3010?sig=ok" },
        });
      }
      if (url.startsWith("https://pipelinesghubeus.blob.core.windows.net/")) {
        return new Response("2026-12-10T01:59:50Z ✅ all good\n", { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Budget = 4: 1 (getWorkflowRun) + 3 (3-hop redirect log) = 4 -> 0 left right before Telegram!
    const tick1 = await runScheduledTick(env, t0, { subrequestLimit: 4 });
    expect(fetchCount).toBe(4);
    expect(tick1.subrequestsUsed).toBe(4);
    expect(tgMessages).toHaveLength(0);
    expect(tick1.completedBatches).toBe(0);
    expect(tick1.activeBatchesRemaining).toBe(1);

    // Item is already settled in KV, waiting purely for Telegram delivery.
    const stateMid = await loadHubState(env);
    expect(stateMid.activeBatches[0]?.items[0]?.status).toBe("completed");
    expect(stateMid.activeBatches[0]?.items[0]?.logSummary).toContain("all good");

    // Next tick: delivers preserved Telegram digest without re-fetching GitHub!
    fetchCount = 0;
    const tick2 = await runScheduledTick(env, t0 + 5 * 60_000, { subrequestLimit: 4 });
    expect(fetchCount).toBe(1);
    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]).toContain("all good");
    expect(tick2.completedBatches).toBe(1);
    expect(tick2.activeBatchesRemaining).toBe(0);
  });

  it("enforces pre-send Telegram budget gate on keepalive rescue alerts and triggerManualBatch dispatch_failed digests", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        makeJob("ka-1", { cron: "0 3 1 1 *" }),
        makeJob("ka-2", { cron: "0 3 1 1 *" }),
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    let fetchCount = 0;
    const tgMessages: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      fetchCount += 1;
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("api.telegram.org")) {
        tgMessages.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (method === "GET" && url.endsWith("/actions/workflows/ka-1.yml")) {
        return Response.json({ id: 1, name: "ka-1", path: "ka-1.yml", state: "disabled_inactivity" });
      }
      if (method === "PUT" && url.endsWith("/actions/workflows/ka-1.yml/enable")) {
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && url.endsWith("/dispatches")) {
        return new Response("Forbidden", { status: 403 });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const t0 = Date.parse("2026-12-10T03:00:00Z");
    // Budget = 2: rescues ka-1 (GET + PUT = 2) -> 0 left for Telegram rescue notice!
    const kaTick1 = await runScheduledTick(env, t0, { subrequestLimit: 2, keepAliveBatchSize: 1 });
    expect(fetchCount).toBe(2);
    expect(kaTick1.subrequestsUsed).toBe(2);
    expect(tgMessages).toHaveLength(0);

    // Next tick delivers the preserved keepalive rescue notification first!
    fetchCount = 0;
    const kaTick2 = await runScheduledTick(env, t0 + 5 * 60_000, {
      subrequestLimit: 2,
      keepAliveBatchSize: 1,
    });
    expect(fetchCount).toBe(1);
    expect(kaTick2.subrequestsUsed).toBeLessThanOrEqual(2);
    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]).toContain("60 天防休眠保活通知");
    expect(tgMessages[0]).toContain("demo/ka-1");

    // triggerManualBatch: 2 jobs fail dispatch (HTTP 403) with subrequestLimit=2 -> no Telegram overflow
    fetchCount = 0;
    tgMessages.length = 0;
    const manual = await triggerManualBatch({
      env,
      jobs: config.jobs,
      source: "http",
      nowMs: t0 + 10 * 60_000,
      subrequestLimit: 2,
    });
    expect(manual.ok).toBe(true);
    expect(fetchCount).toBe(2);
    expect(tgMessages).toHaveLength(0);
    expect((await loadHubState(env)).activeBatches).toHaveLength(1);

    // syncActiveBatchesNow delivers that deferred manual failure digest cleanly
    fetchCount = 0;
    const syncRes = await syncActiveBatchesNow(env, t0 + 10 * 60_000 + 1000, { subrequestLimit: 2 });
    expect(fetchCount).toBe(1);
    expect(syncRes).toEqual({ completedBatches: 1, activeRemaining: 0 });
    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]).toContain("触发请求失败");
  });

  it("accounts accurately for 1-hop failure, 2-hop no-redirect, and 3-hop redirect log downloads", async () => {
    // 1-hop failure (/jobs returns 500)
    let hops = 0;
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("err", { status: 500 }));
    const fail1 = await fetchRunLogTailDetailed({
      pat: "pat",
      repo: "demo/a",
      runId: 1,
      maxLines: 5,
      onSubrequest: () => {
        hops += 1;
      },
    });
    expect(fail1.failed).toBe(true);
    expect(hops).toBe(1);
    vi.restoreAllMocks();

    // 2-hop direct 200 log response (no redirect)
    hops = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/runs/2/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 20, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/jobs/20/logs")) {
        return new Response("2026-12-10T00:00:01Z direct log line\n", { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const direct2 = await fetchRunLogTailDetailed({
      pat: "pat",
      repo: "demo/a",
      runId: 2,
      maxLines: 5,
      onSubrequest: () => {
        hops += 1;
      },
    });
    expect(direct2.failed).toBe(false);
    expect(direct2.log).toBe("direct log line");
    expect(hops).toBe(2);
    vi.restoreAllMocks();

    // 3-hop redirect log response (jobs -> 302 -> signed blob)
    hops = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/runs/3/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 30, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/jobs/30/logs")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://pipelinesghubeus.blob.core.windows.net/logs/30?sig=ok" },
        });
      }
      if (url.startsWith("https://pipelinesghubeus.blob.core.windows.net/")) {
        return new Response("2026-12-10T00:00:01Z redirected log line\n", { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const redirect3 = await fetchRunLogTailDetailed({
      pat: "pat",
      repo: "demo/a",
      runId: 3,
      maxLines: 5,
      onSubrequest: () => {
        hops += 1;
      },
    });
    expect(redirect3.failed).toBe(false);
    expect(redirect3.log).toBe("redirected log line");
    expect(hops).toBe(3);
  });

  it("matches exact 1-hop, 2-hop, and 3-hop log subrequest accounting inside runScheduledTick", async () => {
    const scenarios = [
      { name: "1-hop failure", expectedLogHops: 1, mode: "fail1" as const },
      { name: "2-hop direct", expectedLogHops: 2, mode: "direct2" as const },
      { name: "3-hop redirect", expectedLogHops: 3, mode: "redirect3" as const },
    ];

    for (const sc of scenarios) {
      const kv = new MemoryKV();
      const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
      await kv.put(
        DYNAMIC_JOBS_KV_KEY,
        JSON.stringify({ timezone: "Asia/Shanghai", jobs: [makeJob("j-hop", { keepAlive: false })] }),
      );
      const t0 = Date.parse("2026-12-10T03:30:00Z");
      await saveHubState(
        env,
        {
          firedMap: {},
          pausedJobs: [],
          latestRuns: {},
          activeBatches: [
            {
              batchId: `b-${sc.mode}`,
              source: "cron",
              label: sc.name,
              createdAt: new Date(t0 - 60_000).toISOString(),
              items: [
                {
                  jobId: "j-hop",
                  jobName: "Hop",
                  repo: "demo/j-hop",
                  workflow: "j-hop.yml",
                  ref: "main",
                  dispatchedAt: new Date(t0 - 60_000).toISOString(),
                  status: "running",
                  conclusion: null,
                  runId: 77,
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

      let actualFetches = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        actualFetches += 1;
        const url = String(input);
        if (url.endsWith("/runs/77")) {
          return Response.json({
            id: 77,
            run_attempt: 1,
            status: "completed",
            conclusion: "success",
            html_url: "https://github.com/demo/j-hop/actions/runs/77",
            created_at: new Date(t0 - 60_000).toISOString(),
            updated_at: new Date(t0 - 10_000).toISOString(),
          });
        }
        if (url.endsWith("/runs/77/attempts/1/jobs?per_page=10")) {
          if (sc.mode === "fail1") return new Response("err", { status: 503 });
          return Response.json({ jobs: [{ id: 770, name: "j", status: "completed", conclusion: "success" }] });
        }
        if (url.endsWith("/jobs/770/logs")) {
          if (sc.mode === "direct2") return new Response("2026-12-10T03:29:50Z ok\n", { status: 200 });
          return new Response(null, {
            status: 302,
            headers: { Location: "https://pipelinesghubeus.blob.core.windows.net/logs/770?sig=ok" },
          });
        }
        if (url.startsWith("https://pipelinesghubeus.blob.core.windows.net/")) {
          return new Response("2026-12-10T03:29:50Z ok redirect\n", { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const tick = await runScheduledTick(env, t0, { subrequestLimit: 10 });
      expect(tick.completedBatches, sc.name).toBe(1);
      // 1 (getWorkflowRun) + exact log hops (1, 2, or 3)
      expect(actualFetches, sc.name).toBe(1 + sc.expectedLogHops);
      expect(tick.subrequestsUsed, sc.name).toBe(1 + sc.expectedLogHops);
      vi.restoreAllMocks();
    }
  });
});

describe("PR #2B: Polling-first scheduling fairness and multi-batch anti-starvation", () => {
  afterEach(() => vi.restoreAllMocks());

  it("polls, settles, and notifies an existing in-flight batch despite continuous due dispatches exceeding the budget", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const frequentJobs: JobConfig[] = Array.from({ length: 12 }, (_, idx) =>
      makeJob(`freq-${idx + 1}`, { cron: "*/5 * * * *", keepAlive: false }),
    );
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [makeJob("active-job", { cron: "0 1 1 1 *", keepAlive: false }), ...frequentJobs],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const t0 = Date.parse("2026-12-10T04:00:05Z");
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {},
        activeBatches: [
          {
            batchId: "b-existing",
            source: "cron",
            label: "existing-batch",
            createdAt: new Date(t0 - 2 * 60_000).toISOString(),
            items: [
              {
                jobId: "active-job",
                jobName: "Active Job",
                repo: "demo/active-job",
                workflow: "active-job.yml",
                ref: "main",
                dispatchedAt: new Date(t0 - 2 * 60_000).toISOString(),
                status: "running",
                conclusion: null,
                runId: 401,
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

    const tgMessages: string[] = [];
    const fetchCountsPerTick: number[] = [];
    let currentTickFetches = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      currentTickFetches += 1;
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("api.telegram.org")) {
        tgMessages.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (method === "POST" && url.endsWith("/dispatches")) {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/runs/401")) {
        return Response.json({
          id: 401,
          run_attempt: 1,
          status: "completed",
          conclusion: "success",
          html_url: "https://github.com/demo/active-job/actions/runs/401",
          created_at: new Date(t0 - 2 * 60_000).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
        });
      }
      if (url.endsWith("/runs/401/attempts/1/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 4010, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/jobs/4010/logs")) {
        return new Response("2026-12-10T03:59:20Z ✅ active batch finished\n", { status: 200 });
      }
      if (url.includes("/runs?")) {
        return Response.json({ workflow_runs: [] });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    // Even with a tight limit of 10 while 12 jobs are due every 5 minutes,
    // b-existing makes steady progress (status -> logs -> Telegram) without ever being starved.
    for (let step = 0; step < 3; step++) {
      currentTickFetches = 0;
      const tick = await runScheduledTick(env, t0 + step * 5 * 60_000, { subrequestLimit: 10 });
      fetchCountsPerTick.push(currentTickFetches);
      expect(currentTickFetches).toBeLessThanOrEqual(10);
      expect(tick.subrequestsUsed).toBeLessThanOrEqual(10);
      if (step === 0) {
        // Deferred due jobs must NOT be marked in firedMap
        const st = await loadHubState(env);
        const dispatchedSet = new Set(tick.dispatchedJobs);
        for (const job of frequentJobs) {
          if (dispatchedSet.has(job.id)) {
            expect(st.firedMap[job.id]).toBeDefined();
          } else {
            expect(st.firedMap[job.id]).toBeUndefined();
          }
        }
      }
    }

    expect(tgMessages.some((m) => m.includes("active batch finished"))).toBe(true);
    const finalState = await loadHubState(env);
    expect(finalState.activeBatches.some((b) => b.batchId === "b-existing")).toBe(false);
    expect(finalState.latestRuns["active-job"]?.conclusion).toBe("success");
    expect(fetchCountsPerTick.every((n) => n <= 10)).toBe(true);
  });

  it("round-robins across active batches and rotates within large batches so a stalled front batch never starves later batches", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        ...Array.from({ length: 6 }, (_, i) => makeJob(`slow-${i + 1}`, { keepAlive: false })),
        makeJob("quick", { keepAlive: false }),
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const t0 = Date.parse("2026-12-10T05:00:00Z");
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {},
        activeBatches: [
          {
            batchId: "b-stalled-large",
            source: "cron",
            label: "stalled large",
            createdAt: new Date(t0 - 5 * 60_000).toISOString(),
            items: Array.from({ length: 6 }, (_, i) => ({
              jobId: `slow-${i + 1}`,
              jobName: `Slow ${i + 1}`,
              repo: `demo/slow-${i + 1}`,
              workflow: `slow-${i + 1}.yml`,
              ref: "main",
              dispatchedAt: new Date(t0 - 5 * 60_000).toISOString(),
              status: "running" as const,
              conclusion: null,
              runId: 501 + i,
              redeliverCount: 0,
              retryCount: 0,
              maxRetries: 0,
              timeoutMinutes: 75,
            })),
          },
          {
            batchId: "b-quick",
            source: "cron",
            label: "quick second",
            createdAt: new Date(t0 - 4 * 60_000).toISOString(),
            items: [
              {
                jobId: "quick",
                jobName: "Quick",
                repo: "demo/quick",
                workflow: "quick.yml",
                ref: "main",
                dispatchedAt: new Date(t0 - 4 * 60_000).toISOString(),
                status: "running",
                conclusion: null,
                runId: 600,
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

    const polledSlowRunIds: number[] = [];
    const tgMessages: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        tgMessages.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      const slowMatch = /\/runs\/(50[1-6])$/.exec(url);
      if (slowMatch) {
        const id = Number(slowMatch[1]);
        polledSlowRunIds.push(id);
        return Response.json({
          id,
          status: "in_progress",
          conclusion: null,
          html_url: `https://github.com/demo/slow/actions/runs/${id}`,
          created_at: new Date(t0 - 5 * 60_000).toISOString(),
          updated_at: new Date(t0 - 60_000).toISOString(),
        });
      }
      if (url.endsWith("/runs/600")) {
        return Response.json({
          id: 600,
          run_attempt: 1,
          status: "completed",
          conclusion: "success",
          html_url: "https://github.com/demo/quick/actions/runs/600",
          created_at: new Date(t0 - 4 * 60_000).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
        });
      }
      if (url.endsWith("/runs/600/attempts/1/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 6000, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/jobs/6000/logs")) {
        return new Response("2026-12-10T04:59:20Z ⚡ quick done\n", { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Tight limit=6: if we drained b-stalled-large sequentially, all 6 fetches would hit slow-1..6
    // and b-quick would NEVER be polled. With round-robin, b-quick completes & notifies in tick 1!
    const tick1 = await runScheduledTick(env, t0, { subrequestLimit: 6 });
    expect(tick1.completedBatches).toBe(1);
    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]).toContain("quick done");

    // On subsequent ticks with limit=2, b-stalled-large rotates across slow-1..slow-6 (never stuck on slow-1..2)
    await runScheduledTick(env, t0 + 5 * 60_000, { subrequestLimit: 2 });
    await runScheduledTick(env, t0 + 10 * 60_000, { subrequestLimit: 2 });
    await runScheduledTick(env, t0 + 15 * 60_000, { subrequestLimit: 2 });
    expect(new Set(polledSlowRunIds)).toEqual(new Set([501, 502, 503, 504, 505, 506]));
  });
});

describe("PR #2B: Keepalive anti-starvation and Live Digest budget exhaustion banner", () => {
  afterEach(() => vi.restoreAllMocks());

  it("rotates past failing front targets (both 404 per-target errors and systemic outages) so later targets are never starved", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        makeJob("broken-1"),
        makeJob("broken-2"),
        makeJob("healthy-3"),
        makeJob("healthy-4"),
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const checked: string[] = [];
    let failMode: "404" | "503" = "404";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const m = /\/actions\/workflows\/([^/?]+)$/.exec(url);
      if (method === "GET" && m) {
        const wf = m[1]!;
        checked.push(wf);
        if (wf.startsWith("broken-")) {
          return new Response("not found", { status: failMode === "404" ? 404 : 503 });
        }
        return Response.json({ id: 1, name: wf, path: wf, state: "disabled_inactivity" });
      }
      if (method === "PUT" && url.endsWith("/enable")) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const t0 = Date.parse("2026-12-10T06:00:00Z");
    // Tick 1: front two targets return HTTP 404 -> cursor advances instead of resetting to 0!
    await runScheduledTick(env, t0, { keepAliveBatchSize: 2 });
    expect(checked).toEqual(["broken-1.yml", "broken-2.yml"]);
    expect((await loadHubState(env)).keepAliveCursor).toBe(2);

    // Tick 2 (5 min later): checks and rescues healthy-3 and healthy-4 immediately!
    await runScheduledTick(env, t0 + 5 * 60_000, { keepAliveBatchSize: 2 });
    expect(checked).toEqual(["broken-1.yml", "broken-2.yml", "healthy-3.yml", "healthy-4.yml"]);
    expect((await loadHubState(env)).keepAliveCursor).toBeUndefined();

    // Now test systemic outage (503) at the front on a fresh KV:
    const kv2 = new MemoryKV();
    const env2 = createEnv(kv2, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    await kv2.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));
    checked.length = 0;
    failMode = "503";

    // Sweep 1 hits 503 on broken-1 & broken-2 -> clears cursor (prevents 5-min storm) but records lastChecked
    const s1 = await runKeepAliveSweep(env2, config, t0, { batchSize: 2 });
    expect(s1.failedCount).toBe(2);
    expect(checked).toEqual(["broken-1.yml", "broken-2.yml"]);
    expect((await loadHubState(env2)).keepAliveCursor).toBeUndefined();

    // Next weekly sweep (t0 + 7d): unchecked healthy-3 and healthy-4 MUST go first (not starved by broken-1/2!)
    checked.length = 0;
    const tNextWeek = t0 + 7 * 24 * 3600_000;
    await runScheduledTick(env2, tNextWeek, { keepAliveBatchSize: 2 });
    expect(checked).toEqual(["healthy-3.yml", "healthy-4.yml"]);
  });

  it("advances overdue keepalive under continuous job dispatch load without exceeding subrequestLimit", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const jobs: JobConfig[] = Array.from({ length: 8 }, (_, idx) =>
      makeJob(`busy-${idx + 1}`, { cron: "*/5 * * * *", keepAlive: true }),
    );
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs }));

    const t0 = Date.parse("2026-12-10T07:00:05Z");
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        activeBatches: [],
        latestRuns: {},
        // Keepalive is 8 days overdue
        lastKeepAliveAt: new Date(t0 - 8 * 24 * 3600_000).toISOString(),
      },
      t0,
    );

    const keepAliveChecked: string[] = [];
    let fetchCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      fetchCount += 1;
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && url.endsWith("/dispatches")) {
        return new Response(null, { status: 204 });
      }
      const m = /\/actions\/workflows\/([^/?]+)$/.exec(url);
      if (method === "GET" && m) {
        keepAliveChecked.push(m[1]!);
        return Response.json({ id: 1, name: m[1], path: m[1], state: "active" });
      }
      if (url.includes("/runs?")) {
        return Response.json({ workflow_runs: [] });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    // Budget = 6 while 8 jobs are due -> overdue keepalive still reserves a slot and checks targets!
    const tick = await runScheduledTick(env, t0, { subrequestLimit: 6, keepAliveBatchSize: 2 });
    expect(fetchCount).toBeLessThanOrEqual(6);
    expect(tick.subrequestsUsed).toBeLessThanOrEqual(6);
    expect(keepAliveChecked.length).toBeGreaterThanOrEqual(1);
    expect(tick.dispatchedJobs.length).toBeGreaterThanOrEqual(1);
  });

  it("stops fetching in generateLiveDigestHtml once budget is exhausted, displays cached snapshots, and appends the quota notice", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const config: HubConfig = {
      title: "Digest Quota Test",
      timezone: "Asia/Shanghai",
      jobs: [
        makeJob("j1"),
        makeJob("j2"),
        makeJob("j3"),
        makeJob("j4"),
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const t0 = Date.parse("2026-12-10T08:00:00Z");
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        activeBatches: [],
        latestRuns: {
          j1: {
            jobId: "j1",
            runId: 10,
            status: "completed",
            conclusion: "success",
            finishedAt: "2026-12-09T08:00:30.000Z",
            durationSeconds: 30,
            summary: "cached-j1",
          },
          j2: {
            jobId: "j2",
            runId: 20,
            status: "completed",
            conclusion: "success",
            finishedAt: "2026-12-09T08:00:30.000Z",
            durationSeconds: 30,
            summary: "cached-j2",
          },
          j3: {
            jobId: "j3",
            runId: 30,
            status: "completed",
            conclusion: "success",
            finishedAt: "2026-12-09T08:00:30.000Z",
            durationSeconds: 30,
            summary: "cached-j3-snapshot",
          },
          j4: {
            jobId: "j4",
            runId: 40,
            status: "completed",
            conclusion: "success",
            finishedAt: "2026-12-09T08:00:30.000Z",
            durationSeconds: 30,
            summary: "cached-j4-snapshot",
          },
        },
      },
      t0,
    );

    const queriedRepos: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      queriedRepos.push(url);
      const m = /\/repos\/demo\/(j\d)\/actions\/workflows\/(j\d)\.yml\/runs/.exec(url);
      if (m) {
        const idx = Number(m[1]!.slice(1));
        return Response.json({
          workflow_runs: [
            {
              id: idx * 10,
              status: "completed",
              conclusion: "success",
              html_url: `https://github.com/demo/j${idx}/actions/runs/${idx * 10}`,
              created_at: "2026-12-09T08:00:00.000Z",
              updated_at: "2026-12-09T08:00:30.000Z",
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Limit = 2: queries j1 and j2 only; j3 and j4 render cached snapshots with quota notice at bottom.
    const exhaustedHtml = await generateLiveDigestHtml(env, t0, false, { subrequestLimit: 2 });
    expect(queriedRepos).toHaveLength(2);
    expect(queriedRepos.some((u) => u.includes("demo/j3"))).toBe(false);
    expect(queriedRepos.some((u) => u.includes("demo/j4"))).toBe(false);
    expect(exhaustedHtml).toContain("cached-j3-snapshot");
    expect(exhaustedHtml).toContain("cached-j4-snapshot");
    expect(exhaustedHtml).toContain("受单次请求子请求配额限制");
    expect(exhaustedHtml).toContain("历史快照");
    expect(exhaustedHtml.trimEnd().endsWith("历史快照。</b>")).toBe(true);

    // When budget is ample (default MAX_SUBREQUESTS_PER_INVOCATION), notice must NOT appear.
    queriedRepos.length = 0;
    const fullHtml = await generateLiveDigestHtml(env, t0, false, {
      subrequestLimit: MAX_SUBREQUESTS_PER_INVOCATION,
    });
    expect(queriedRepos).toHaveLength(4);
    expect(fullHtml).not.toContain("受单次请求子请求配额限制");
  });
});

describe("PR #2B: Expanded run attribution exclusion set (state.latestRuns)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("excludes already-settled latestRuns runIds within the clock-skew window and picks the truly new run", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [makeJob("fast", { cron: "0 1 1 1 *", keepAlive: false })],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const dispatchedIso = "2026-12-10T09:00:01.000Z";
    const tPoll = Date.parse("2026-12-10T09:00:30.000Z");

    // Run 800 was already settled right before our dispatch (within the 2s clock-skew window).
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {
          fast: {
            jobId: "fast",
            runId: 800,
            status: "completed",
            conclusion: "success",
            finishedAt: "2026-12-10T09:00:00.800Z",
            summary: "old settled run 800",
          },
        },
        activeBatches: [
          {
            batchId: "b-new",
            source: "http",
            label: "new manual",
            createdAt: dispatchedIso,
            items: [
              {
                jobId: "fast",
                jobName: "Fast",
                repo: "demo/fast",
                workflow: "fast.yml",
                ref: "main",
                dispatchedAt: dispatchedIso,
                status: "dispatched",
                conclusion: null,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
              },
            ],
          },
        ],
      },
      tPoll,
    );

    let newRunVisible = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/workflows/fast.yml/runs")) {
        const runs = [
          // Already-settled run 800 inside [dispatchedAt - 2s, dispatchedAt]
          {
            id: 800,
            head_branch: "main",
            event: "workflow_dispatch",
            status: "completed",
            conclusion: "success",
            html_url: "https://github.com/demo/fast/actions/runs/800",
            created_at: "2026-12-10T09:00:00.000Z",
            updated_at: "2026-12-10T09:00:00.800Z",
          },
          ...(newRunVisible
            ? [
                {
                  id: 801,
                  head_branch: "main",
                  event: "workflow_dispatch",
                  status: "completed",
                  conclusion: "success",
                  html_url: "https://github.com/demo/fast/actions/runs/801",
                  created_at: "2026-12-10T09:00:02.000Z",
                  updated_at: "2026-12-10T09:00:25.000Z",
                },
              ]
            : []),
        ];
        return Response.json({ workflow_runs: runs });
      }
      if (url.endsWith("/runs/801/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 8010, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/jobs/8010/logs")) {
        return new Response("2026-12-10T09:00:24Z ✅ brand new run 801\n", { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Before run 801 appears: MUST reject already-settled run 800 and remain dispatched!
    const tick1 = await runScheduledTick(env, tPoll);
    expect(tick1.completedBatches).toBe(0);
    expect((await loadHubState(env)).activeBatches[0]?.items[0]?.runId).toBeUndefined();

    // Once run 801 appears: rejects 800 and attaches cleanly to 801!
    newRunVisible = true;
    const tick2 = await runScheduledTick(env, tPoll + 30_000);
    expect(tick2.completedBatches).toBe(1);
    const finalState = await loadHubState(env);
    expect(finalState.latestRuns.fast?.runId).toBe(801);
    expect(finalState.latestRuns.fast?.summary).toContain("brand new run 801");
  });

  it("does not falsely exclude an in-flight dispatch's own run when live digest caches it before the tracker polls", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [makeJob("race", { cron: "0 1 1 1 *", keepAlive: false })],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const dispatchedIso = "2026-12-10T10:00:00.000Z";
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {},
        activeBatches: [
          {
            batchId: "b-race",
            source: "cron",
            label: "race",
            createdAt: dispatchedIso,
            items: [
              {
                jobId: "race",
                jobName: "Race",
                repo: "demo/race",
                workflow: "race.yml",
                ref: "main",
                dispatchedAt: dispatchedIso,
                status: "dispatched",
                conclusion: null,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
              },
            ],
          },
        ],
      },
      Date.parse(dispatchedIso),
    );

    const ownRun = {
      id: 909,
      head_branch: "main",
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
      html_url: "https://github.com/demo/race/actions/runs/909",
      created_at: "2026-12-10T10:00:01.000Z",
      updated_at: "2026-12-10T10:00:08.000Z",
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/workflows/race.yml/runs")) {
        return Response.json({ workflow_runs: [ownRun] });
      }
      if (url.endsWith("/runs/909/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 9090, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/jobs/9090/logs")) {
        return new Response("2026-12-10T10:00:07Z own run log\n", { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // User triggers live digest 10s after dispatch -> caches run 909 while tracker is still unclaimed
    const digestAt = Date.parse("2026-12-10T10:00:10.000Z");
    vi.spyOn(Date, "now").mockReturnValue(digestAt);
    await generateLiveDigestHtml(env, digestAt);
    expect((await loadHubState(env)).latestRuns.race?.runId).toBe(909);

    // 20s after dispatch -> scheduler poll MUST still claim its own run 909 and settle the batch!
    const tick = await runScheduledTick(env, Date.parse("2026-12-10T10:00:20.000Z"));
    expect(tick.completedBatches).toBe(1);
    expect(tick.activeBatchesRemaining).toBe(0);
    expect((await loadHubState(env)).latestRuns.race?.runId).toBe(909);
  });
});

describe("PR #2B: Codex R1 review regressions (P1-1..P1-8 & P2-2..P2-6)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("clamps oversized subrequestLimit overrides below Free Tier cap and enforces redirect: manual on GitHub API fetches (P1-1)", async () => {
    expect(createSubrequestBudget(60).limit).toBeLessThan(50);
    expect(createSubrequestBudget(999).limit).toBeLessThan(50);
    expect(createSubrequestBudget(-5).limit).toBe(0);
    expect(createSubrequestBudget(Number.NaN).limit).toBe(MAX_SUBREQUESTS_PER_INVOCATION);

    // Oversized subrequestLimit=60 in runScheduledTick must still clamp below 50 actual fetches
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const jobs = Array.from({ length: 60 }, (_, idx) =>
      makeJob(`cap-${idx + 1}`, { cron: "*/5 * * * *", keepAlive: false }),
    );
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs }));

    let totalFetches = 0;
    const redirectModes: Array<string | undefined> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      totalFetches += 1;
      redirectModes.push(init?.redirect);
      return new Response(null, { status: 204 });
    });

    const tick = await runScheduledTick(env, Date.parse("2026-12-10T11:00:05Z"), {
      subrequestLimit: 60,
    });
    expect(totalFetches).toBeLessThan(50);
    expect(tick.subrequestsUsed).toBeLessThan(50);
    expect(redirectModes.every((m) => m === "manual")).toBe(true);
    vi.restoreAllMocks();

    // Every budgeted GitHub API helper must pass redirect: "manual" and NOT auto-follow 3xx redirects
    const seenRedirects: Array<{ url: string; redirect?: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      seenRedirects.push({ url: String(input), redirect: init?.redirect });
      return new Response(null, {
        status: 301,
        headers: { Location: "https://api.github.com/repos/moved/repo/actions/workflows/a.yml" },
      });
    });

    expect(
      await dispatchWorkflowDetailed({ pat: "pat", repo: "demo/r", workflow: "a.yml", ref: "main" }),
    ).toMatchObject({ outcome: "rejected" });
    expect(
      await findMatchingWorkflowRun({
        pat: "pat",
        repo: "demo/r",
        workflow: "a.yml",
        ref: "main",
        dispatchedAtIso: "2026-12-10T11:00:00Z",
      }),
    ).toEqual({ kind: "error", status: 301 });
    expect(await getLatestWorkflowRun({ pat: "pat", repo: "demo/r", workflow: "a.yml" })).toBeNull();
    expect(await getWorkflowRun({ pat: "pat", repo: "demo/r", runId: 1 })).toBeNull();
    expect(
      await ensureWorkflowActive({ pat: "pat", repo: "demo/r", workflow: "a.yml" }),
    ).toMatchObject({ failed: true, previousState: "http_301", subrequestsUsed: 1 });
    expect(seenRedirects).toHaveLength(5);
    expect(seenRedirects.every((r) => r.redirect === "manual")).toBe(true);
  });

  it("drains pending log completions and settled digests under limit=5 even with continuous HTTP 403 due dispatches (P1-2)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const shortDueJobs = Array.from({ length: 4 }, (_, idx) =>
      makeJob(`err403-${idx + 1}`, { cron: "*/5 * * * *", keepAlive: false }),
    );
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [makeJob("pending-log", { keepAlive: false }), ...shortDueJobs],
      }),
    );

    const t0 = Date.parse("2026-12-10T12:00:05Z");
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {},
        activeBatches: [
          {
            batchId: "b-settled-old",
            source: "cron",
            label: "old settled",
            createdAt: new Date(t0 - 10 * 60_000).toISOString(),
            items: [
              {
                jobId: "err403-1",
                jobName: "Old 403",
                repo: "demo/err403-1",
                workflow: "err403-1.yml",
                ref: "main",
                dispatchedAt: new Date(t0 - 10 * 60_000).toISOString(),
                status: "dispatch_failed",
                conclusion: null,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
                errorDetail: "HTTP 403",
              },
            ],
          },
          {
            batchId: "b-pending-completion",
            source: "cron",
            label: "pending completion",
            createdAt: new Date(t0 - 5 * 60_000).toISOString(),
            items: [
              {
                jobId: "pending-log",
                jobName: "Pending Log",
                repo: "demo/pending-log",
                workflow: "pending-log.yml",
                ref: "main",
                dispatchedAt: new Date(t0 - 5 * 60_000).toISOString(),
                status: "running",
                conclusion: null,
                runId: 1201,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
                pendingCompletion: {
                  conclusion: "success",
                  completedAt: new Date(t0 - 60_000).toISOString(),
                  runAttempt: 1,
                },
              } as HubPersistedState["activeBatches"][number]["items"][number],
            ],
          },
        ],
      },
      t0,
    );

    const tgMessages: string[] = [];
    let tickFetches = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      tickFetches += 1;
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        tgMessages.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/dispatches")) {
        return new Response("Forbidden", { status: 403 });
      }
      if (url.endsWith("/runs/1201/attempts/1/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 12010, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/jobs/12010/logs")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://pipelinesghubeus.blob.core.windows.net/logs/12010?sig=ok" },
        });
      }
      if (url.startsWith("https://pipelinesghubeus.blob.core.windows.net/")) {
        return new Response("2026-12-10T11:59:00Z ✅ pending completion log fetched\n", { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Tick 1 (limit=5): delivers b-settled-old (2 budget) AND completes b-pending-completion's 3-hop log (3 budget)!
    tickFetches = 0;
    const tick1 = await runScheduledTick(env, t0, { subrequestLimit: 5 });
    expect(tickFetches).toBeLessThanOrEqual(5);
    expect(tick1.subrequestsUsed).toBeLessThanOrEqual(5);
    const midState = await loadHubState(env);
    expect(midState.latestRuns["pending-log"]?.summary).toContain("pending completion log fetched");

    // Tick 2 (limit=5): delivers b-pending-completion's Telegram digest!
    tickFetches = 0;
    const tick2 = await runScheduledTick(env, t0 + 5 * 60_000, { subrequestLimit: 5 });
    expect(tickFetches).toBeLessThanOrEqual(5);
    expect(tick2.subrequestsUsed).toBeLessThanOrEqual(5);
    expect(tgMessages.some((m) => m.includes("pending completion log fetched"))).toBe(true);
    expect(
      (await loadHubState(env)).activeBatches.some((b) => b.batchId === "b-pending-completion"),
    ).toBe(false);
  });

  it("reserves keepalive on a fresh deployment even under continuous 40-job dispatch saturation (P1-3)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const jobs = Array.from({ length: 40 }, (_, idx) =>
      makeJob(`fresh-${idx + 1}`, { cron: "*/5 * * * *", keepAlive: true }),
    );
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs }));

    const checkedKeepAlive: string[] = [];
    let fetchCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      fetchCount += 1;
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && url.endsWith("/dispatches")) {
        return new Response(null, { status: 204 });
      }
      const m = /\/actions\/workflows\/([^/?]+)$/.exec(url);
      if (method === "GET" && m) {
        checkedKeepAlive.push(m[1]!);
        return Response.json({ id: 1, name: m[1], path: m[1], state: "active" });
      }
      if (url.includes("/runs?")) {
        return Response.json({ workflow_runs: [] });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const t0 = Date.parse("2026-12-10T13:00:05Z");
    const tick1 = await runScheduledTick(env, t0);
    expect(fetchCount).toBeLessThanOrEqual(MAX_SUBREQUESTS_PER_INVOCATION);
    expect(tick1.subrequestsUsed).toBeLessThanOrEqual(MAX_SUBREQUESTS_PER_INVOCATION);
    // Keepalive MUST execute on tick 1 of a fresh deployment (not starved by 40 due jobs!)
    expect(checkedKeepAlive.length).toBeGreaterThanOrEqual(1);
    const st1 = await loadHubState(env);
    expect(st1.lastKeepAliveAt).toBe(new Date(t0).toISOString());
    expect(st1.keepAliveCursor).toBeGreaterThan(0);

    // Also verify fresh tiny-limit deployment (limit=5) doesn't starve keepalive permanently
    const kvSmall = new MemoryKV();
    const envSmall = createEnv(kvSmall, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    await kvSmall.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({ timezone: "Asia/Shanghai", jobs: jobs.slice(0, 10) }),
    );
    checkedKeepAlive.length = 0;
    for (let step = 0; step < 3; step++) {
      fetchCount = 0;
      await runScheduledTick(envSmall, t0 + step * 5 * 60_000, { subrequestLimit: 5 });
      expect(fetchCount).toBeLessThanOrEqual(5);
    }
    expect(checkedKeepAlive.length).toBeGreaterThanOrEqual(1);
  });

  it("persists budget-deferred cron occurrences past the 6-minute lookback window without duplicate dispatches (P1-4)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const jobs = [
      makeJob("hourly-1", { cron: "0 8 * * *", keepAlive: false }),
      makeJob("hourly-2", { cron: "0 8 * * *", keepAlive: false }),
      makeJob("hourly-3", { cron: "0 8 * * *", keepAlive: false }),
    ];
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs }));

    const dispatchedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/dispatches")) {
        dispatchedUrls.push(url);
        return new Response("Forbidden", { status: 403 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 08:00 Beijing = 00:00 UTC; limit=1 forces 3 ticks spanning 10 minutes (past 6-min lookback!)
    const t0 = Date.parse("2026-12-10T00:00:05Z");
    const r1 = await runScheduledTick(env, t0, { subrequestLimit: 1 });
    expect(r1.dispatchedJobs).toEqual(["hourly-1"]);

    // 08:05 Beijing (still inside 6-min lookback): must dispatch hourly-2 only, no duplicate hourly-1
    const r2 = await runScheduledTick(env, t0 + 5 * 60_000, { subrequestLimit: 1 });
    expect(r2.dispatchedJobs).toEqual(["hourly-2"]);

    // 08:10 Beijing (OUTSIDE 6-min lookback!): persisted deferral MUST still dispatch hourly-3!
    const r3 = await runScheduledTick(env, t0 + 10 * 60_000, { subrequestLimit: 1 });
    expect(r3.dispatchedJobs).toEqual(["hourly-3"]);

    // 08:15 Beijing: backlog completely drained, zero duplicate dispatches!
    const r4 = await runScheduledTick(env, t0 + 15 * 60_000, { subrequestLimit: 1 });
    expect(r4.dispatchedJobs).toEqual([]);
    expect(dispatchedUrls).toHaveLength(3);
  });

  it("drains multi-chunk Telegram batch digests and keepalive rescue notices across ticks under limit=2 (P1-5)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const manyJobs = Array.from({ length: 45 }, (_, idx) =>
      makeJob(`chunk-${idx + 1}`, {
        name: `Long Checkin Task Name Number ${idx + 1} With Extra Detail`,
        keepAlive: false,
      }),
    );
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs: manyJobs }));

    const t0 = Date.parse("2026-12-10T14:00:00Z");
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {},
        activeBatches: [
          {
            batchId: "b-huge-digest",
            source: "cron",
            label: "huge digest",
            createdAt: new Date(t0 - 60_000).toISOString(),
            items: manyJobs.map((job, idx) => ({
              jobId: job.id,
              jobName: job.name,
              repo: job.repo,
              workflow: job.workflow,
              ref: "main",
              dispatchedAt: new Date(t0 - 60_000).toISOString(),
              startedAt: new Date(t0 - 50_000).toISOString(),
              completedAt: new Date(t0 - 10_000).toISOString(),
              status: "completed",
              conclusion: "success",
              runId: 2000 + idx,
              htmlUrl: `https://github.com/demo/${job.id}/actions/runs/${2000 + idx}`,
              redeliverCount: 0,
              retryCount: 0,
              maxRetries: 0,
              timeoutMinutes: 75,
              logSummary: `Summary line for ${job.id}: ${"ok ".repeat(25)}`,
            })),
          },
        ],
      },
      t0,
    );

    const sentChunks: string[] = [];
    let tickFetches = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      tickFetches += 1;
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        sentChunks.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Digest exceeds 3800 chars (>= 2 chunks). With subrequestLimit=2, only 1 chunk fits per tick!
    let ticks = 0;
    let remaining = 1;
    while (remaining > 0 && ticks < 10) {
      tickFetches = 0;
      const res = await runScheduledTick(env, t0 + ticks * 5 * 60_000, { subrequestLimit: 2 });
      expect(tickFetches).toBeLessThanOrEqual(2);
      expect(res.subrequestsUsed).toBeLessThanOrEqual(2);
      remaining = res.activeBatchesRemaining;
      ticks += 1;
    }

    expect(remaining).toBe(0);
    expect(sentChunks.length).toBeGreaterThanOrEqual(2);
    expect(ticks).toBe(sentChunks.length);
    // Ensure no chunk was sent twice
    expect(new Set(sentChunks).size).toBe(sentChunks.length);
    expect(sentChunks.join("\n")).toContain("chunk-1");
    expect(sentChunks.join("\n")).toContain("chunk-45");

    // Also verify multi-chunk keepalive rescue notice drains across ticks under limit=2!
    sentChunks.length = 0;
    await kv.put(
      "hub:keepalive",
      JSON.stringify({
        lastChecked: {},
        sweepStateSaved: true,
        lastKeepAliveAt: new Date(t0).toISOString(),
        pendingRescuedNotices: [
          { id: "ka-multi", chunks: ["🛡️ rescue chunk 1", "🛡️ rescue chunk 2"], attempts: 0 },
        ],
        deferredDispatches: [],
        keepAliveDeferredTicks: 0,
        tightTurn: 0,
      }),
    );

    tickFetches = 0;
    await runScheduledTick(env, t0 + 60 * 60_000, { subrequestLimit: 2 });
    expect(tickFetches).toBe(1);
    expect(sentChunks).toEqual(["🛡️ rescue chunk 1"]);

    tickFetches = 0;
    await runScheduledTick(env, t0 + 65 * 60_000, { subrequestLimit: 2 });
    expect(tickFetches).toBe(1);
    expect(sentChunks).toEqual(["🛡️ rescue chunk 1", "🛡️ rescue chunk 2"]);
  });

  it("preserves scheduler-claimed provenance across live digest, isolates multi-ref jobs, and handles legacy cache entries (P1-6)", async () => {
    // Problem A: live digest MUST NOT downgrade scheduler-claimed run 800 to unclaimed
    const kvA = new MemoryKV();
    const envA = createEnv(kvA, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    await kvA.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [makeJob("prov", { keepAlive: false })],
      }),
    );

    const run800 = {
      id: 800,
      head_branch: "main",
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
      html_url: "https://github.com/demo/prov/actions/runs/800",
      created_at: "2026-12-10T15:00:00.000Z",
      updated_at: "2026-12-10T15:00:00.800Z",
    };

    // First settle run 800 via scheduler so it gets runSource: "scheduler"
    await saveHubState(
      envA,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {},
        activeBatches: [
          {
            batchId: "b-first",
            source: "http",
            label: "first",
            createdAt: "2026-12-10T15:00:00.000Z",
            items: [
              {
                jobId: "prov",
                jobName: "Prov",
                repo: "demo/prov",
                workflow: "prov.yml",
                ref: "main",
                dispatchedAt: "2026-12-10T15:00:00.000Z",
                status: "running",
                conclusion: null,
                runId: 800,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
              },
            ],
          },
        ],
      },
      Date.parse("2026-12-10T15:00:00.900Z"),
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/runs/800")) return Response.json(run800);
      if (url.includes("/workflows/prov.yml/runs")) return Response.json({ workflow_runs: [run800] });
      if (url.endsWith("/runs/800/jobs?per_page=10")) return Response.json({ jobs: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await syncActiveBatchesNow(envA, Date.parse("2026-12-10T15:00:00.900Z"));
    expect((await loadHubState(envA)).latestRuns.prov?.runId).toBe(800);

    // Enqueue a brand-new unclaimed dispatch at 15:00:01Z (run 800 is inside 2s skew window!)
    const stA = await loadHubState(envA);
    stA.activeBatches.push({
      batchId: "b-second",
      source: "http",
      label: "second",
      createdAt: "2026-12-10T15:00:01.000Z",
      items: [
        {
          jobId: "prov",
          jobName: "Prov",
          repo: "demo/prov",
          workflow: "prov.yml",
          ref: "main",
          dispatchedAt: "2026-12-10T15:00:01.000Z",
          status: "dispatched",
          conclusion: null,
          redeliverCount: 0,
          retryCount: 0,
          maxRetries: 0,
          timeoutMinutes: 75,
        },
      ],
    });
    await saveHubState(envA, stA, Date.parse("2026-12-10T15:00:01.000Z"));

    // A refresh of the same run preserves its provenance.
    await generateLiveDigestHtml(envA, Date.parse("2026-12-10T15:00:05.000Z"), true);
    expect((await loadHubState(envA)).latestRuns.prov).toMatchObject({ runSource: "scheduler" });

    const newerPush = {
      ...run800,
      id: 802,
      event: "push",
      created_at: "2026-12-10T15:00:02.000Z",
      updated_at: "2026-12-10T15:00:04.000Z",
    };
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (new URL(url).searchParams.get("per_page") === "1") {
        return Response.json({ workflow_runs: [newerPush] });
      }
      if (url.includes("/workflows/prov.yml/runs")) {
        return Response.json({ workflow_runs: [run800] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    await generateLiveDigestHtml(envA, Date.parse("2026-12-10T15:00:06.000Z"), false, { subrequestLimit: 1 });
    expect((await loadHubState(envA)).latestRuns.prov?.runId).toBe(802);
    const pollA = await runScheduledTick(envA, Date.parse("2026-12-10T15:00:20.000Z"));
    expect(pollA.completedBatches).toBe(0);
    expect((await loadHubState(envA)).activeBatches[0]?.items[0]?.runId).toBeUndefined();
    vi.restoreAllMocks();

    // Problem B: two jobs share workflow on different refs (main vs dev)
    const kvB = new MemoryKV();
    const envB = createEnv(kvB, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    await kvB.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [
          makeJob("shared-dev", { repo: "demo/shared", workflow: "ci.yml", ref: "dev", keepAlive: false }),
          makeJob("shared-main", { repo: "demo/shared", workflow: "ci.yml", ref: "main", keepAlive: false }),
        ],
      }),
    );
    await saveHubState(
      envB,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {},
        activeBatches: [
          {
            batchId: "b-main",
            source: "http",
            label: "main",
            createdAt: "2026-12-10T16:00:00.000Z",
            items: [
              {
                jobId: "shared-main",
                jobName: "Main",
                repo: "demo/shared",
                workflow: "ci.yml",
                ref: "main",
                dispatchedAt: "2026-12-10T16:00:00.000Z",
                status: "dispatched",
                conclusion: null,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
              },
            ],
          },
        ],
      },
      Date.parse("2026-12-10T16:00:00.000Z"),
    );

    const runMain910 = {
      id: 910,
      head_branch: "main",
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
      html_url: "https://github.com/demo/shared/actions/runs/910",
      created_at: "2026-12-10T16:00:01.000Z",
      updated_at: "2026-12-10T16:00:08.000Z",
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/workflows/ci.yml/runs")) return Response.json({ workflow_runs: [runMain910] });
      if (url.endsWith("/runs/910/jobs?per_page=10")) return Response.json({ jobs: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const digestAt = Date.parse("2026-12-10T16:00:10.000Z");
    vi.spyOn(Date, "now").mockReturnValue(digestAt);
    await generateLiveDigestHtml(envB, digestAt);
    const afterDigestB = await loadHubState(envB);
    // dev job MUST NOT cache main's run 910
    expect(afterDigestB.latestRuns["shared-dev"]).toBeUndefined();
    // main's tracker MUST still claim its own run 910!
    const pollB = await runScheduledTick(envB, Date.parse("2026-12-10T16:00:20.000Z"));
    expect(pollB.completedBatches).toBe(1);
    expect((await loadHubState(envB)).latestRuns["shared-main"]?.runId).toBe(910);
    vi.restoreAllMocks();

    // Problem C: pre-upgrade legacy latestRuns entry (no runSource) cached AFTER dispatch
    const kvC = new MemoryKV();
    const envC = createEnv(kvC, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    await kvC.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({ timezone: "Asia/Shanghai", jobs: [makeJob("legacy", { keepAlive: false })] }),
    );
    await saveHubState(
      envC,
      {
        firedMap: {},
        pausedJobs: [],
        // Legacy entry with NO runSource, finished AFTER dispatch at 17:00:00Z
        latestRuns: {
          legacy: {
            jobId: "legacy",
            runId: 911,
            status: "completed",
            conclusion: "success",
            finishedAt: "2026-12-10T17:00:08.000Z",
          },
        },
        activeBatches: [
          {
            batchId: "b-legacy",
            source: "http",
            label: "legacy",
            createdAt: "2026-12-10T17:00:00.000Z",
            items: [
              {
                jobId: "legacy",
                jobName: "Legacy",
                repo: "demo/legacy",
                workflow: "legacy.yml",
                ref: "main",
                dispatchedAt: "2026-12-10T17:00:00.000Z",
                status: "dispatched",
                conclusion: null,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
              },
            ],
          },
        ],
      },
      Date.parse("2026-12-10T17:00:10.000Z"),
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/workflows/legacy.yml/runs")) {
        return Response.json({
          workflow_runs: [
            {
              id: 911,
              head_branch: "main",
              event: "workflow_dispatch",
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/demo/legacy/actions/runs/911",
              created_at: "2026-12-10T17:00:01.000Z",
              updated_at: "2026-12-10T17:00:08.000Z",
            },
          ],
        });
      }
      if (url.endsWith("/runs/911/jobs?per_page=10")) return Response.json({ jobs: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const pollC = await runScheduledTick(envC, Date.parse("2026-12-10T17:00:20.000Z"));
    expect(pollC.completedBatches).toBe(1);
    expect((await loadHubState(envC)).latestRuns.legacy?.runId).toBe(911);
  });

  it("preserves strict dispatchedAt attribution order for back-to-back dispatches on the same repo#workflow#ref (P1-7)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({ timezone: "Asia/Shanghai", jobs: [makeJob("same", { keepAlive: false })] }),
    );

    const tA = "2026-12-10T18:00:00.000Z";
    const tB = "2026-12-10T18:00:01.000Z";
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {},
        activeBatches: [
          {
            batchId: "b-A",
            source: "http",
            label: "A",
            createdAt: tA,
            items: [
              {
                jobId: "same",
                jobName: "Same A",
                repo: "demo/same",
                workflow: "same.yml",
                ref: "main",
                dispatchedAt: tA,
                status: "dispatched",
                conclusion: null,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
              },
            ],
          },
          {
            batchId: "b-B",
            source: "http",
            label: "B",
            createdAt: tB,
            items: [
              {
                jobId: "same",
                jobName: "Same B",
                repo: "demo/same",
                workflow: "same.yml",
                ref: "main",
                dispatchedAt: tB,
                status: "dispatched",
                conclusion: null,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
              },
            ],
          },
        ],
      },
      Date.parse(tB),
    );

    let runsVisible = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/workflows/same.yml/runs")) {
        if (!runsVisible) {
          return Response.json({ workflow_runs: [] });
        }
        return Response.json({
          workflow_runs: [
            {
              id: 1002,
              head_branch: "main",
              event: "workflow_dispatch",
              status: "in_progress",
              conclusion: null,
              html_url: "https://github.com/demo/same/actions/runs/1002",
              created_at: "2026-12-10T18:00:02.000Z",
              updated_at: "2026-12-10T18:00:02.000Z",
            },
            {
              id: 1001,
              head_branch: "main",
              event: "workflow_dispatch",
              status: "in_progress",
              conclusion: null,
              html_url: "https://github.com/demo/same/actions/runs/1001",
              created_at: "2026-12-10T18:00:01.000Z",
              updated_at: "2026-12-10T18:00:01.000Z",
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Tick 1: A is polled while invisible -> A gets lastPolledAt while B stays unpolled!
    await runScheduledTick(env, Date.parse("2026-12-10T18:00:20.000Z"), { subrequestLimit: 1 });

    // Tick 2: Both runs appear! Even though B was never polled, A MUST still poll first and claim 1001, then B claims 1002!
    runsVisible = true;
    await runScheduledTick(env, Date.parse("2026-12-10T18:00:40.000Z"), { subrequestLimit: 2 });
    const after = await loadHubState(env);
    const batchA = after.activeBatches.find((b) => b.batchId === "b-A");
    const batchB = after.activeBatches.find((b) => b.batchId === "b-B");
    expect(batchA?.items[0]?.runId).toBe(1001);
    expect(batchB?.items[0]?.runId).toBe(1002);
  });

  it("discards stale pendingCompletion when a newer attempt is already cached instead of overwriting it (P1-8)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [makeJob("attempt-race", { maxRetries: 0, keepAlive: false })],
      }),
    );

    const t0 = Date.parse("2026-12-10T19:00:00Z");
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        // Live digest already observed external rerun Attempt 2 succeeding!
        latestRuns: {
          "attempt-race": {
            jobId: "attempt-race",
            runId: 1300,
            runAttempt: 2,
            status: "completed",
            conclusion: "success",
            finishedAt: "2026-12-10T18:59:50.000Z",
            summary: "✅ attempt 2 succeeded",
          } as HubPersistedState["latestRuns"][string],
        },
        activeBatches: [
          {
            batchId: "b-stale-pending",
            source: "cron",
            label: "stale pending",
            createdAt: "2026-12-10T18:55:00.000Z",
            items: [
              {
                jobId: "attempt-race",
                jobName: "Attempt Race",
                repo: "demo/attempt-race",
                workflow: "attempt-race.yml",
                ref: "main",
                dispatchedAt: "2026-12-10T18:55:00.000Z",
                status: "running",
                conclusion: null,
                runId: 1300,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
                pendingCompletion: {
                  conclusion: "failure",
                  completedAt: "2026-12-10T18:56:00.000Z",
                  runAttempt: 1,
                },
              } as HubPersistedState["activeBatches"][number]["items"][number],
            ],
          },
        ],
      },
      t0,
    );

    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("/runs/1300")) {
        return Response.json({
          id: 1300,
          run_attempt: 2,
          status: "completed",
          conclusion: "success",
          html_url: "https://github.com/demo/attempt-race/actions/runs/1300",
          created_at: "2026-12-10T18:55:05.000Z",
          updated_at: "2026-12-10T18:59:50.000Z",
        });
      }
      if (url.endsWith("/runs/1300/attempts/2/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 13002, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/jobs/13002/logs")) {
        return new Response("2026-12-10T18:59:45Z ✅ attempt 2 succeeded\n", { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const tick = await runScheduledTick(env, t0);
    expect(tick.completedBatches).toBe(1);
    // Must re-poll /runs/1300 and fetch attempt 2 (NOT attempt 1!)
    expect(requestedUrls.some((u) => u.endsWith("/runs/1300"))).toBe(true);
    expect(requestedUrls.some((u) => u.includes("/attempts/1/"))).toBe(false);
    expect((await loadHubState(env)).latestRuns["attempt-race"]).toMatchObject({
      runId: 1300,
      runAttempt: 2,
      conclusion: "success",
      summary: "✅ attempt 2 succeeded",
    });
  });

  it("migrates legacy mid-sweep keepAliveCursor without skipping unchecked tail targets (P2-2)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const jobs = Array.from({ length: 8 }, (_, idx) => makeJob(`mig-${idx + 1}`));
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs }));

    const t0 = Date.parse("2026-12-10T20:00:00Z");
    // Seed legacy state mid-sweep (cursor=4) with NO hub:keepalive record yet
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        activeBatches: [],
        latestRuns: {},
        lastKeepAliveAt: new Date(t0 - 5 * 60_000).toISOString(),
        keepAliveCursor: 4,
      },
      t0,
    );

    const checked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const m = /\/actions\/workflows\/([^/?]+)$/.exec(String(input));
      if (m) {
        checked.push(m[1]!);
        return Response.json({ id: 1, name: m[1], path: m[1], state: "active" });
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    });

    // Tick 1: checks tail targets 5, 6 (cursor -> 6)
    await runScheduledTick(env, t0, { keepAliveBatchSize: 2 });
    expect(checked).toEqual(["mig-5.yml", "mig-6.yml"]);
    expect((await loadHubState(env)).keepAliveCursor).toBe(6);

    // Tick 2: MUST check remaining tail targets 7, 8 (NOT loop back to 1, 2!)
    await runScheduledTick(env, t0 + 5 * 60_000, { keepAliveBatchSize: 2 });
    expect(checked).toEqual(["mig-5.yml", "mig-6.yml", "mig-7.yml", "mig-8.yml"]);
    expect((await loadHubState(env)).keepAliveCursor).toBeUndefined();
  });

  it("keeps keepalive sweep progress and rescue outbox consistent across partial KV write failures (P2-3)", async () => {
    // Case A: hub:keepalive write fails -> hub:state MUST NOT advance lastKeepAliveAt/keepAliveCursor
    const kvFailMeta = new MemoryKV();
    const origPutA = kvFailMeta.put.bind(kvFailMeta);
    kvFailMeta.put = async (key: string, value: string) => {
      if (key === "hub:keepalive") {
        throw new Error("simulated keepalive KV write failure");
      }
      await origPutA(key, value);
    };
    const envA = createEnv(kvFailMeta);
    await origPutA(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({ timezone: "Asia/Shanghai", jobs: [makeJob("kv-fail")] }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "GET" && url.endsWith("/workflows/kv-fail.yml")) {
        return Response.json({ id: 1, name: "kv-fail", path: "kv-fail.yml", state: "disabled_inactivity" });
      }
      if (init?.method === "PUT" && url.endsWith("/enable")) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const t0 = Date.parse("2026-12-10T21:00:00Z");
    await runScheduledTick(envA, t0, { subrequestLimit: 2 });
    const stA = await loadHubState(envA);
    expect(stA.lastKeepAliveAt).toBeUndefined();
    expect(stA.keepAliveCursor).toBeUndefined();
    vi.restoreAllMocks();

    // Case B: hub:keepalive succeeds, hub:state fails -> next tick STILL delivers rescue outbox and respects sweep progress!
    const kvFailState = new MemoryKV();
    const origPutB = kvFailState.put.bind(kvFailState);
    let failHubStateOnce = true;
    kvFailState.put = async (key: string, value: string) => {
      if (key === HUB_STATE_KV_KEY && failHubStateOnce) {
        failHubStateOnce = false;
        throw new Error("simulated hub:state write failure");
      }
      await origPutB(key, value);
    };
    const envB = createEnv(kvFailState);
    await origPutB(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({ timezone: "Asia/Shanghai", jobs: [makeJob("kv-atomic")] }),
    );

    const tgMessages: string[] = [];
    let workflowChecks = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        tgMessages.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if ((init?.method ?? "GET") === "GET" && url.endsWith("/workflows/kv-atomic.yml")) {
        workflowChecks += 1;
        return Response.json({ id: 1, name: "kv-atomic", path: "kv-atomic.yml", state: "disabled_inactivity" });
      }
      if (init?.method === "PUT" && url.endsWith("/enable")) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Tick 1 (limit=2): rescues kv-atomic, atomically commits outbox + lastKeepAliveAt in hub:keepalive, then hub:state throws
    await expect(runScheduledTick(envB, t0, { subrequestLimit: 2 })).rejects.toThrow(/hub:state/);
    expect(workflowChecks).toBe(1);
    expect(tgMessages).toHaveLength(0);

    // Tick 2: honors hub:keepalive sweep state (does NOT re-check workflow) AND delivers the preserved rescue notice!
    await runScheduledTick(envB, t0 + 5 * 60_000, { subrequestLimit: 4 });
    expect(workflowChecks).toBe(1);
    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]).toContain("demo/kv-atomic");
  });

  it("attempts failed Telegram deliveries at most once per tick and gives newly rescued notices fresh retries (P2-4)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [makeJob("fail-tg", { keepAlive: false }), makeJob("rescue-new", { keepAlive: true })],
      }),
    );

    const t0 = Date.parse("2026-12-10T22:00:00Z");
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {},
        lastKeepAliveAt: new Date(t0 - 10 * 24 * 3600_000).toISOString(),
        activeBatches: [
          {
            batchId: "b-fail-tg",
            source: "cron",
            label: "fail tg",
            createdAt: new Date(t0 - 60_000).toISOString(),
            items: [
              {
                jobId: "fail-tg",
                jobName: "Fail TG",
                repo: "demo/fail-tg",
                workflow: "fail-tg.yml",
                ref: "main",
                dispatchedAt: new Date(t0 - 60_000).toISOString(),
                status: "completed",
                conclusion: "success",
                runId: 1400,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 0,
                timeoutMinutes: 75,
                logSummary: "done",
              },
            ],
          },
        ],
      },
      t0,
    );

    // Seed an older rescue notice already at attempts=2
    await kv.put(
      "hub:keepalive",
      JSON.stringify({
        lastChecked: {},
        sweepStateSaved: false,
        pendingRescuedNotices: [{ id: "old-notice", chunks: ["old rescue"], attempts: 2 }],
        deferredDispatches: [],
        keepAliveDeferredTicks: 0,
        tightTurn: 0,
      }),
    );

    let tgFail = true;
    let batchSendAttemptsInTick1 = 0;
    const deliveredTexts: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        const body = JSON.parse(String(init?.body)) as { text: string; parse_mode?: string };
        if (body.text.includes("Fail TG") && body.parse_mode === "HTML") {
          batchSendAttemptsInTick1 += 1;
        }
        if (tgFail) {
          return new Response("Internal Error", { status: 500 });
        }
        deliveredTexts.push(body.text);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/workflows/rescue-new.yml")) {
        return Response.json({ id: 1, name: "rescue-new", path: "rescue-new.yml", state: "disabled_inactivity" });
      }
      if (url.endsWith("/enable")) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // Tick 1: Telegram returns 500.
    // - b-fail-tg must be attempted ONLY ONCE (not twice across Phase 1 + Phase 4)!
    // - old-notice hits attempts=3 and drops.
    // - rescue-new is rescued -> creates NEW outbox notice starting at attempts=0 -> fails once (attempts=1, NOT dropped!).
    await runScheduledTick(env, t0);
    expect(batchSendAttemptsInTick1).toBe(1);
    const st1 = await loadHubState(env);
    expect((st1.activeBatches[0] as { notifyAttempts?: number })?.notifyAttempts).toBe(1);

    // Tick 2: Telegram recovers -> BOTH b-fail-tg AND newly rescued demo/rescue-new deliver cleanly!
    tgFail = false;
    await runScheduledTick(env, t0 + 5 * 60_000);
    expect(deliveredTexts.some((t) => t.includes("Fail TG"))).toBe(true);
    expect(deliveredTexts.some((t) => t.includes("demo/rescue-new"))).toBe(true);
  });

  it("throttles missing-PAT alert after a Telegram HTTP error but not after a zero-budget deferral (P2-5)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { GITHUB_PAT: undefined });
    vi.spyOn(console, "error").mockImplementation(() => {});

    let tgCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("api.telegram.org")) {
        tgCalls += 1;
        return new Response("Bad Gateway", { status: 502 });
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    });

    const t0 = Date.parse("2026-12-10T23:00:00Z");
    // Budget=0 deferral: no HTTP call attempted -> must NOT throttle!
    const deferred = await runScheduledTick(env, t0, { subrequestLimit: 0 });
    expect(deferred.ok).toBe(false);
    expect(deferred.kvWritten).toBe(false);
    expect(tgCalls).toBe(0);

    // Next tick with budget: attempts Telegram (502 error) -> MUST record lastMissingPatAlertAt throttle!
    const attempted = await runScheduledTick(env, t0 + 5 * 60_000, { subrequestLimit: 4 });
    expect(attempted.kvWritten).toBe(true);
    expect(tgCalls).toBe(2); // HTML + plaintext fallback

    // 5 minutes later: throttled for 24h -> ZERO Telegram calls, ZERO KV writes!
    tgCalls = 0;
    const silenced = await runScheduledTick(env, t0 + 10 * 60_000, { subrequestLimit: 4 });
    expect(silenced.kvWritten).toBe(false);
    expect(tgCalls).toBe(0);
  });

  it("renders accurate Live Digest quota banners distinguishing status-skipped, logs-only-skipped, and both (P2-6)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const config: HubConfig = {
      title: "Banner Accuracy",
      timezone: "Asia/Shanghai",
      jobs: [makeJob("b1"), makeJob("b2")],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const t0 = Date.parse("2026-12-11T00:00:00Z");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const m = /\/repos\/demo\/(b\d)\/actions\/workflows\/(b\d)\.yml\/runs/.exec(url);
      if (m) {
        const idx = Number(m[1]!.slice(1));
        return Response.json({
          workflow_runs: [
            {
              id: idx * 100,
              status: "completed",
              conclusion: "success",
              html_url: `https://github.com/demo/b${idx}/actions/runs/${idx * 100}`,
              created_at: "2026-12-10T23:50:00.000Z",
              updated_at: "2026-12-10T23:55:00.000Z",
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Limit=2 with 2 jobs (no cached summaries): BOTH statuses refresh freshly (2 fetches),
    // ONLY log excerpts are skipped (needs 3 each) -> banner MUST NOT falsely say "历史快照"!
    const logsOnlyHtml = await generateLiveDigestHtml(env, t0, false, { subrequestLimit: 2 });
    expect(logsOnlyHtml).toContain("所有任务状态已实时刷新");
    expect(logsOnlyHtml).toContain("未能拉取最新日志摘要");
    expect(logsOnlyHtml).not.toContain("历史快照");

    // Limit=1 with 2 jobs (fresh KV -> b1 status refreshed but log skipped; b2 status skipped & uncached):
    // BOTH statusSkipped=1 AND logsSkipped=1!
    const kvBoth = new MemoryKV();
    const envBoth = createEnv(kvBoth);
    await kvBoth.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));
    const bothHtml = await generateLiveDigestHtml(envBoth, t0, false, { subrequestLimit: 1 });
    expect(bothHtml).toContain("1 项任务未能实时刷新状态");
    expect(bothHtml).toContain("1 项已刷新状态的任务未能拉取最新日志摘要");
  });
});

type FixtureBatch = HubPersistedState["activeBatches"][number];

function fixtureTracker(
  job: JobConfig,
  dispatchedAt: string,
  overrides: Partial<FixtureBatch["items"][number]> = {},
): FixtureBatch["items"][number] {
  return {
    jobId: job.id,
    jobName: job.name,
    repo: job.repo,
    workflow: job.workflow,
    ref: job.ref || "main",
    dispatchedAt,
    status: "running",
    conclusion: null,
    redeliverCount: 0,
    retryCount: 0,
    maxRetries: 0,
    timeoutMinutes: 75,
    ...overrides,
  };
}

function fixtureBatch(batchId: string, item: FixtureBatch["items"][number]): FixtureBatch {
  return { batchId, label: batchId, source: "cron", createdAt: item.dispatchedAt, items: [item] };
}

function fixtureRun(id: number, createdMs: number, updatedMs: number, runAttempt = 1) {
  return {
    id,
    run_attempt: runAttempt,
    head_branch: "main",
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    html_url: `https://github.com/demo/workflow/actions/runs/${id}`,
    created_at: new Date(createdMs).toISOString(),
    updated_at: new Date(updatedMs).toISOString(),
  };
}

describe("Scheduler recovery and attribution with constrained budgets", () => {
  const t0 = Date.parse("2026-12-12T00:00:05.000Z");
  const dispatchedAt = new Date(t0 - 60_000).toISOString();
  const completedAt = new Date(t0 - 20_000).toISOString();

  afterEach(() => vi.restoreAllMocks());

  it("settles both fresh and previously confirmed completions at a limit of two", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const fresh = makeJob("fresh-completion", { keepAlive: false });
    const pending = makeJob("pending-completion", { keepAlive: false });
    const pendingTracker = {
      ...fixtureTracker(pending, dispatchedAt, { runId: 702 }),
      pendingCompletion: { conclusion: "success", completedAt, runAttempt: 1 },
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [fresh, pending] }));
    await saveHubState(env, {
      firedMap: {},
      pausedJobs: [],
      activeBatches: [
        fixtureBatch("fresh", fixtureTracker(fresh, dispatchedAt, { runId: 701 })),
        fixtureBatch("pending", pendingTracker),
      ],
      latestRuns: {},
    }, t0);

    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/runs/701")) return Response.json(fixtureRun(701, t0 - 60_000, t0 - 20_000));
      if (url.includes("api.telegram.org")) return Response.json({ ok: true });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    for (let tick = 0; tick < 3; tick++) {
      const result = await runScheduledTick(env, t0 + tick * 60_000, { subrequestLimit: 2 });
      expect(result.subrequestsUsed).toBeLessThanOrEqual(2);
    }
    const state = await loadHubState(env);
    expect(state.activeBatches).toHaveLength(0);
    expect(state.latestRuns[fresh.id]).toMatchObject({ runId: 701, conclusion: "success" });
    expect(state.latestRuns[pending.id]).toMatchObject({ runId: 702, conclusion: "success" });
    expect(urls.filter((url) => url.includes("api.github.com"))).toEqual([
      expect.stringContaining("/runs/701"),
    ]);
    expect(urls.filter((url) => url.includes("api.telegram.org"))).toHaveLength(2);
  });

  it("rotates polling, settled delivery, keepalive and dispatch at a limit of three", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const polling = makeJob("polling", { keepAlive: false });
    const due = makeJob("due", { cron: "*/5 * * * *", keepAlive: false });
    const keepalive = Array.from({ length: 5 }, (_, index) => makeJob(`sweep-${index}`));
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({
      jobs: [polling, due, ...keepalive],
      keepAlive: { enabled: true },
    }));
    const tracker = {
      ...fixtureTracker(polling, dispatchedAt, { runId: 711 }),
      pendingCompletion: { conclusion: "success", completedAt, runAttempt: 1 },
    };
    await saveHubState(env, {
      firedMap: {},
      pausedJobs: [],
      latestRuns: {},
      activeBatches: [
        fixtureBatch("pending logs", tracker),
        fixtureBatch("settled notice", fixtureTracker(polling, dispatchedAt, {
          status: "completed",
          conclusion: "success",
          logSummary: "settled message",
        })),
      ],
    }, t0);

    const messages: string[] = [];
    let enables = 0;
    let dispatches = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        messages.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/runs/711/attempts/1/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 7110, conclusion: "success" }] });
      }
      if (url.endsWith("/jobs/7110/logs")) {
        return new Response(null, { status: 302, headers: { Location: "https://logs.example.com/tail" } });
      }
      if (url === "https://logs.example.com/tail") return new Response("completed log");
      if (url.endsWith("/enable")) {
        enables += 1;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/dispatches")) {
        dispatches += 1;
        return new Response("Forbidden", { status: 403 });
      }
      if (/\/workflows\/sweep-\d\.yml$/.test(url)) return Response.json({ state: "disabled_inactivity" });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    for (let tick = 0; tick < 7; tick++) {
      const result = await runScheduledTick(env, t0 + tick * 5 * 60_000, {
        subrequestLimit: 3,
        keepAliveBatchSize: 1,
      });
      expect(result.subrequestsUsed).toBeLessThanOrEqual(3);
    }
    expect(enables).toBeGreaterThanOrEqual(2);
    expect(dispatches).toBeGreaterThan(0);
    expect(messages.some((message) => message.includes("settled message"))).toBe(true);
    expect(messages.some((message) => message.includes("completed log"))).toBe(true);
    expect(messages.some((message) => message.includes("60 天防休眠保活通知"))).toBe(true);
  });

  it("reserves a first-tick keepalive slot with five due jobs and a limit of five", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const jobs = Array.from({ length: 5 }, (_, index) => makeJob(`first-${index}`, { cron: "*/5 * * * *" }));
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs, keepAlive: { enabled: true } }));

    const fetches = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/dispatches") || url.endsWith("/enable")) return new Response(null, { status: 204 });
      if (url.endsWith("/workflows/first-0.yml")) return Response.json({ state: "disabled_inactivity" });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const result = await runScheduledTick(env, t0, { subrequestLimit: 5 });
    expect(result.dispatchedJobs).toEqual(jobs.slice(0, 3).map((job) => job.id));
    expect(result.subrequestsUsed).toBe(5);
    expect(fetches.mock.calls.map(([input]) => String(input))).toContain(
      "https://api.github.com/repos/demo/first-0/actions/workflows/first-0.yml/enable",
    );
    expect((await loadHubState(env)).keepAliveCursor).toBe(1);
  });

  it.each(["hub:keepalive", HUB_STATE_KV_KEY])(
    "recovers two deferred occurrences for the same job after a failed %s write",
    async (failedKey) => {
      const kv = new MemoryKV();
      const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
      const job = makeJob("deferred-recovery", { keepAlive: false });
      const latestMinute = Math.floor(t0 / 60_000) * 60_000 - 20 * 60_000;
      await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [job] }));
      await kv.put("hub:keepalive", JSON.stringify({
        deferredDispatches: [latestMinute - 60_000, latestMinute].map((matchedMinuteMs) => ({
          jobId: job.id,
          matchedMinuteMs,
        })),
      }));

      const put = kv.put.bind(kv);
      let failed = false;
      kv.put = async (key, value) => {
        if (key === failedKey && !failed) {
          failed = true;
          throw new Error(`Write failure for ${key}`);
        }
        await put(key, value);
      };
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let sends = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/dispatches")) {
          sends += 1;
          return new Response(null, { status: 204 });
        }
        if (url.includes("/runs?")) return Response.json({ workflow_runs: [] });
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const tick = runScheduledTick(env, t0, { subrequestLimit: 2 });
      if (failedKey === HUB_STATE_KV_KEY) {
        await expect(tick).rejects.toThrow(`Write failure for ${failedKey}`);
      } else {
        await expect(tick).resolves.toMatchObject({ dispatchedJobs: [job.id, job.id] });
      }
      expect(failed).toBe(true);
      expect(sends).toBe(2);

      for (const offset of [60_000, 120_000]) {
        const result = await runScheduledTick(env, t0 + offset, { subrequestLimit: 4 });
        expect(result.dispatchedJobs).toEqual([]);
      }
      expect(sends).toBe(2);
      const state = await loadHubState(env);
      expect(state.firedMap[job.id]).toBe(latestMinute);
      expect(state.activeBatches.flatMap((batch) => batch.items).map((item) => item.jobId)).toEqual([
        job.id,
        job.id,
      ]);
    },
  );

  it.each([0, 1])(
    "recovers newly deferred cron occurrences after a metadata failure with %i funded dispatches",
    async (limit) => {
      const kv = new MemoryKV();
      const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
      const jobs = ["deferred-first", "deferred-second"].map((id) =>
        makeJob(id, { cron: "0 0 * * *", keepAlive: false }),
      );
      await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "UTC", jobs }));
      vi.spyOn(Date, "now").mockReturnValue(t0);
      vi.spyOn(console, "warn").mockImplementation(() => {});

      const put = kv.put.bind(kv);
      let metadataFailed = false;
      kv.put = async (key, value) => {
        if (key === "hub:keepalive" && !metadataFailed) {
          metadataFailed = true;
          throw new Error("Metadata write failed");
        }
        await put(key, value);
      };

      const sends: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/dispatches")) {
          sends.push(url);
          return new Response(null, { status: 204 });
        }
        if (url.includes("/deferred-first.yml/runs")) {
          return Response.json({
            workflow_runs: [{
              ...fixtureRun(750, t0 + 1_000, t0 + 1_000),
              status: "in_progress",
              conclusion: null,
            }],
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const first = await runScheduledTick(env, t0, { subrequestLimit: limit });
      expect(first.dispatchedJobs).toEqual(jobs.slice(0, limit).map((job) => job.id));
      expect(metadataFailed).toBe(true);
      expect(kv.store.has("hub:cron_dispatch_journal")).toBe(true);

      const recovered = await runScheduledTick(env, t0 + 7 * 60_000, { subrequestLimit: 4 });
      expect(recovered.dispatchedJobs).toEqual(jobs.slice(limit).map((job) => job.id));
      expect(sends).toEqual([
        expect.stringContaining("/deferred-first.yml/dispatches"),
        expect.stringContaining("/deferred-second.yml/dispatches"),
      ]);
      expect(kv.store.has("hub:cron_dispatch_journal")).toBe(false);
    },
  );

  it("recovers the actual dispatch times and outcomes after a delayed batch and a failed state write", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const jobs = ["delayed-first", "delayed-second"].map((id) =>
      makeJob(id, { cron: "0 0 * * *", keepAlive: false }),
    );
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "UTC", jobs }));
    const put = kv.put.bind(kv);
    let stateFailed = false;
    kv.put = async (key, value) => {
      if (key === HUB_STATE_KV_KEY && !stateFailed) {
        stateFailed = true;
        throw new Error("State write failed");
      }
      await put(key, value);
    };

    let clock = t0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const sendTimes: number[] = [];
    let lookups = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/delayed-first.yml/dispatches")) {
        sendTimes.push(clock);
        clock += 8_000;
        return new Response("Forbidden", { status: 403 });
      }
      if (url.endsWith("/delayed-second.yml/dispatches")) {
        sendTimes.push(clock);
        return new Response(null, { status: 204 });
      }
      if (url.includes("/delayed-second.yml/runs")) {
        lookups += 1;
        return Response.json({
          workflow_runs: [{
            ...fixtureRun(751, t0 + 1_000, t0 + 1_000),
            status: "in_progress",
            conclusion: null,
          }],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await expect(runScheduledTick(env, clock, { subrequestLimit: 2 })).rejects.toThrow("State write failed");
    expect(sendTimes).toEqual([t0, t0 + 8_000]);

    clock = t0 + 30_000;
    await runScheduledTick(env, clock, { subrequestLimit: 2 });
    const items = (await loadHubState(env)).activeBatches[0]?.items;
    expect(items?.[0]).toMatchObject({
      dispatchedAt: new Date(t0).toISOString(),
      status: "dispatch_failed",
    });
    expect(items?.[1]).toMatchObject({
      dispatchedAt: new Date(t0 + 8_000).toISOString(),
      status: "dispatched",
    });
    expect(items?.[1]?.runId).toBeUndefined();
    expect(lookups).toBe(1);
    expect(sendTimes).toHaveLength(2);
  });

  it("drains a newly due occurrence after the lookback even behind more than 500 queued occurrences", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const old = makeJob("overflow-old", { keepAlive: false });
    const due = makeJob("overflow-new", { cron: "0 0 * * *", keepAlive: false });
    const minute = Math.floor(t0 / 60_000) * 60_000;
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "UTC", jobs: [old, due] }));
    await kv.put("hub:keepalive", JSON.stringify({
      deferredDispatches: Array.from({ length: 501 }, (_, index) => ({
        jobId: old.id,
        matchedMinuteMs: minute - (index + 10) * 60_000,
      })),
    }));

    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      return new Response("Forbidden", { status: 403 });
    });

    await runScheduledTick(env, t0, { subrequestLimit: 0 });
    expect(urls).toHaveLength(0);
    for (let tick = 0; tick < 12; tick++) {
      await runScheduledTick(env, t0 + (7 + tick) * 60_000, { subrequestLimit: 48 });
    }
    expect(urls).toHaveLength(502);
    expect(urls.at(-1)).toContain("/overflow-new.yml/dispatches");
    expect((await loadHubState(env)).firedMap[due.id]).toBe(minute);
  });

  it("timestamps a delayed digest when its response arrives and preserves its first observation across attempts", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const job = makeJob("digest-race", { keepAlive: false });
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [job] }));
    let clock = t0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);

    let markRequested!: () => void;
    let respond!: (response: Response) => void;
    const requested = new Promise<void>((resolve) => { markRequested = resolve; });
    const firstResponse = new Promise<Response>((resolve) => { respond = resolve; });
    const run = fixtureRun(720, t0 + 2_000, t0 + 4_000);
    let digestRequests = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/dispatches")) return new Response(null, { status: 204 });
      if (url.searchParams.get("per_page") === "1") {
        digestRequests += 1;
        if (digestRequests === 1) {
          markRequested();
          return firstResponse;
        }
        return Response.json({ workflow_runs: [{ ...run, run_attempt: 2 }] });
      }
      if (url.pathname.endsWith("/runs")) {
        return Response.json({ workflow_runs: [{ ...run, run_attempt: 2 }] });
      }
      if (url.pathname.endsWith("/runs/720/attempts/2/jobs")) return Response.json({ jobs: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const digest = generateLiveDigestHtml(env, clock, false, { subrequestLimit: 1 });
    await requested;
    clock = t0 + 1_000;
    await triggerManualBatch({ env, jobs: [job], source: "http" });
    clock = t0 + 5_000;
    respond(Response.json({ workflow_runs: [run] }));
    await digest;
    const firstObservation = new Date(clock).toISOString();
    expect((await loadHubState(env)).latestRuns[job.id]).toMatchObject({
      runId: 720,
      liveDigestObservedAt: firstObservation,
    });

    clock = t0 + 10_000;
    await generateLiveDigestHtml(env, clock, false, { subrequestLimit: 1 });
    expect((await loadHubState(env)).latestRuns[job.id]).toMatchObject({
      runAttempt: 2,
      liveDigestObservedAt: firstObservation,
    });
    clock = t0 + 20_000;
    const result = await runScheduledTick(env, clock, { subrequestLimit: 4 });
    expect(result.completedBatches).toBe(1);
    expect((await loadHubState(env)).latestRuns[job.id]).toMatchObject({
      runId: 720,
      runSource: "scheduler",
    });
  });

  it.each(["queued", "in_progress"])(
    "excludes a %s run observed by live digest before dispatch",
    async (status) => {
      const kv = new MemoryKV();
      const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
      const job = makeJob("observed-run", { keepAlive: false });
      await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [job] }));

      let clock = t0;
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      const external = { ...fixtureRun(752, t0, t0), status, conclusion: null };
      let trackerLookups = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/dispatches")) return new Response(null, { status: 204 });
        if (url.pathname.endsWith("/observed-run.yml/runs")) {
          if (url.searchParams.get("per_page") !== "1") trackerLookups += 1;
          return Response.json({ workflow_runs: [external] });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      await generateLiveDigestHtml(env, clock, false, { subrequestLimit: 1 });
      clock = t0 + 1_000;
      await triggerManualBatch({ env, jobs: [job], source: "http" });
      clock = t0 + 2_000;
      await generateLiveDigestHtml(env, clock, false, { subrequestLimit: 1 });

      clock = t0 + 20_000;
      await runScheduledTick(env, clock, { subrequestLimit: 1 });
      const state = await loadHubState(env);
      expect(state.firedMap["\0obs:752"]).toBe(t0);
      expect(trackerLookups).toBe(1);
      expect(state.activeBatches[0]?.items[0]?.status).toBe("dispatched");
      expect(state.activeBatches[0]?.items[0]?.runId).toBeUndefined();
    },
  );

  it("polls a slow 502 send before a later 204 send to the same target", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const unrelated = makeJob("unrelated-send", { keepAlive: false });
    const first = makeJob("first-send", { keepAlive: false });
    const second = makeJob("second-send", { repo: first.repo, workflow: first.workflow, keepAlive: false });
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [unrelated, first, second] }));
    let clock = t0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    let sameTargetSends = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/unrelated-send.yml/dispatches")) {
        clock += 4_000;
        return new Response("Forbidden", { status: 403 });
      }
      if (url.endsWith("/first-send.yml/dispatches")) {
        sameTargetSends += 1;
        if (sameTargetSends === 1) {
          clock += 4_000;
          return new Response(null, { status: 502 });
        }
        return new Response(null, { status: 204 });
      }
      if (url.includes("/first-send.yml/runs")) {
        return Response.json({
          workflow_runs: [
            { ...fixtureRun(732, t0 + 8_100, t0 + 8_100), status: "in_progress", conclusion: null },
            { ...fixtureRun(731, t0 + 4_100, t0 + 4_100), status: "in_progress", conclusion: null },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const manual = await triggerManualBatch({ env, jobs: [unrelated, first, second], source: "http" });
    expect(manual.batch.items.slice(1).map((item) => Date.parse(item.dispatchedAt))).toEqual([
      t0 + 4_000,
      t0 + 8_000,
    ]);
    clock = t0 + 30_000;
    await runScheduledTick(env, clock, { subrequestLimit: 1 });
    const items = (await loadHubState(env)).activeBatches[0]?.items;
    expect(items?.[1]?.runId).toBe(731);
    expect(items?.[2]?.runId).toBeUndefined();
  });

  it("rejects an older pending completion and an older re-poll using a different job's cached attempt", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: undefined, TG_CHAT_ID: undefined });
    const jobA = makeJob("attempt-a", { ref: "main", keepAlive: false });
    const jobB = makeJob("attempt-b", { repo: jobA.repo, workflow: jobA.workflow, ref: "main", keepAlive: false });
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [jobB, jobA] }));
    const tracker = {
      ...fixtureTracker(jobA, dispatchedAt, { runId: 900 }),
      pendingCompletion: { conclusion: "failure", completedAt, runAttempt: 1 },
    };
    await saveHubState(env, {
      firedMap: {},
      pausedJobs: [],
      latestRuns: {},
      activeBatches: [fixtureBatch("attempt-tracker", tracker)],
    }, t0);

    const run = fixtureRun(900, t0 - 60_000, t0 - 10_000, 2);
    let statusPolls = 0;
    const requests: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.includes("branch=main&per_page=1")) return Response.json({ workflow_runs: [run] });
      if (url.endsWith("/runs/900")) {
        statusPolls += 1;
        return Response.json(statusPolls === 1 ? { ...run, run_attempt: 1, conclusion: "failure" } : run);
      }
      if (url.endsWith("/runs/900/attempts/2/jobs?per_page=10")) return Response.json({ jobs: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await generateLiveDigestHtml(env, t0, false, { subrequestLimit: 1 });
    const cached = (await loadHubState(env)).latestRuns;
    expect(cached[jobB.id]).toMatchObject({ runId: 900, runAttempt: 2 });
    expect(cached[jobA.id]).toBeUndefined();

    await runScheduledTick(env, t0 + 60_000, { subrequestLimit: 4 });
    expect(statusPolls).toBe(1);
    expect((await loadHubState(env)).activeBatches[0]?.items[0]).toMatchObject({ status: "running" });
    expect((await loadHubState(env)).latestRuns[jobA.id]).toBeUndefined();

    const result = await runScheduledTick(env, t0 + 120_000, { subrequestLimit: 4 });
    expect(result.completedBatches).toBe(1);
    expect(requests.some((url) => url.includes("/attempts/1/"))).toBe(false);
    expect((await loadHubState(env)).latestRuns[jobA.id]).toMatchObject({
      runId: 900,
      runAttempt: 2,
      conclusion: "success",
    });
  });

  it.each(["tick", "sync"] as const)(
    "preserves a newer live attempt committed during unrelated delivery in %s",
    async (mode) => {
      const kv = new MemoryKV();
      const env = createEnv(kv);
      const job = makeJob("concurrent-attempt", { keepAlive: false });
      const unrelated = makeJob("unrelated-delivery", { keepAlive: false });
      await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [job, unrelated] }));
      vi.spyOn(Date, "now").mockReturnValue(t0);
      const runId = 753;
      const pending = {
        ...fixtureTracker(job, dispatchedAt, { runId }),
        pendingCompletion: { conclusion: "failure", completedAt, runAttempt: 1 },
      };
      const cached = {
        jobId: job.id,
        runId,
        runAttempt: 1,
        status: "completed",
        conclusion: "failure",
        finishedAt: completedAt,
      } as const;
      await saveHubState(env, {
        firedMap: {},
        pausedJobs: [],
        latestRuns: { [job.id]: cached },
        activeBatches: [
          fixtureBatch("unrelated", fixtureTracker(unrelated, dispatchedAt, {
            status: "completed",
            conclusion: "success",
          })),
          fixtureBatch("pending", pending),
        ],
      }, t0);

      let markDeliveryStarted!: () => void;
      let releaseDelivery!: () => void;
      const deliveryStarted = new Promise<void>((resolve) => { markDeliveryStarted = resolve; });
      const deliveryGate = new Promise<void>((resolve) => { releaseDelivery = resolve; });
      const urls: string[] = [];
      const messages: string[] = [];
      const newer = fixtureRun(runId, t0 - 60_000, t0 - 10_000, 2);
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        urls.push(url);
        if (url.includes("api.telegram.org")) {
          messages.push((JSON.parse(String(init?.body)) as { text: string }).text);
          markDeliveryStarted();
          await deliveryGate;
          return Response.json({ ok: true });
        }
        if (url.includes("/concurrent-attempt.yml/runs")) {
          return Response.json({ workflow_runs: [newer] });
        }
        if (url.endsWith(`/runs/${runId}`)) {
          return Response.json({
            ...newer,
            run_attempt: 1,
            conclusion: "failure",
            updated_at: completedAt,
          });
        }
        if (url.endsWith(`/runs/${runId}/attempts/1/jobs?per_page=10`)) {
          return Response.json({ jobs: [] });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const work = mode === "tick"
        ? runScheduledTick(env, t0, { subrequestLimit: 8 })
        : syncActiveBatchesNow(env, t0, { subrequestLimit: 8 });
      await deliveryStarted;
      try {
        await generateLiveDigestHtml(env, t0, false, { subrequestLimit: 1 });
        expect((await loadHubState(env)).latestRuns[job.id]).toMatchObject({ runAttempt: 2 });
      } finally {
        releaseDelivery();
      }
      await work;

      const state = await loadHubState(env);
      expect(messages).toHaveLength(1);
      expect(urls.some((url) => url.endsWith(`/runs/${runId}`))).toBe(true);
      expect(urls.some((url) => url.includes("/attempts/1/"))).toBe(false);
      expect(state.activeBatches[0]?.items[0]).toMatchObject({ runId, status: "running" });
      expect(state.activeBatches[0]?.items[0]).not.toHaveProperty("pendingCompletion");
      expect(state.latestRuns[job.id]).toMatchObject({ runId, runAttempt: 2, conclusion: "success" });
    },
  );

  it("recovers the rescue notice after a successful enable and a failed metadata write", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const job = makeJob("rescue-recovery");
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [job] }));
    const put = kv.put.bind(kv);
    let enabled = false;
    let enables = 0;
    let metadataFailed = false;
    kv.put = async (key, value) => {
      if (key === "hub:keepalive" && enabled && !metadataFailed) {
        metadataFailed = true;
        throw new Error("Metadata write failed after enable");
      }
      await put(key, value);
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const messages: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/enable")) {
        enabled = true;
        enables += 1;
        return new Response(null, { status: 204 });
      }
      if (url.includes("api.telegram.org")) {
        messages.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/rescue-recovery.yml")) {
        return Response.json({ state: enabled ? "active" : "disabled_inactivity" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await runScheduledTick(env, t0, { subrequestLimit: 2 });
    expect(metadataFailed).toBe(true);
    expect(messages).toEqual([]);
    for (const offset of [60_000, 120_000, 180_000]) {
      const result = await runScheduledTick(env, t0 + offset, { subrequestLimit: 2 });
      expect(result.subrequestsUsed).toBeLessThanOrEqual(2);
    }
    expect(enables).toBe(1);
    expect(messages).toEqual([expect.stringContaining("demo/rescue-recovery")]);
  });

  it.each([403, 503])(
    "recovers a later rescue notice and resumes sweeps after an enable returns HTTP %i",
    async (failureStatus) => {
      const kv = new MemoryKV();
      const env = createEnv(kv);
      const blocked = makeJob("blocked-enable");
      const healthy = makeJob("healthy-enable");
      await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [blocked, healthy] }));
      const put = kv.put.bind(kv);
      let metadataFailed = false;
      kv.put = async (key, value) => {
        if (key === "hub:keepalive" && !metadataFailed) {
          metadataFailed = true;
          throw new Error("Metadata write failed after sweep");
        }
        await put(key, value);
      };

      let blockedEnables = 0;
      let healthyEnables = 0;
      let healthyChecks = 0;
      const messages: string[] = [];
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/blocked-enable.yml")) {
          return Response.json({ state: "disabled_inactivity" });
        }
        if (url.endsWith("/blocked-enable.yml/enable")) {
          blockedEnables += 1;
          return new Response(null, { status: failureStatus });
        }
        if (url.endsWith("/healthy-enable.yml")) {
          healthyChecks += 1;
          return Response.json({ state: healthyEnables > 0 ? "active" : "disabled_inactivity" });
        }
        if (url.endsWith("/healthy-enable.yml/enable")) {
          healthyEnables += 1;
          return new Response(null, { status: 204 });
        }
        if (url.includes("api.telegram.org")) {
          messages.push((JSON.parse(String(init?.body)) as { text: string }).text);
          return Response.json({ ok: true });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      await runScheduledTick(env, t0, { subrequestLimit: 4 });
      expect(metadataFailed).toBe(true);
      expect(blockedEnables).toBe(1);
      expect(healthyEnables).toBe(1);
      expect(messages).toHaveLength(0);

      await runScheduledTick(env, t0 + 60_000, { subrequestLimit: 5 });
      expect(healthyChecks).toBe(2);
      expect(messages).toEqual([expect.stringContaining("demo/healthy-enable")]);
      expect(messages[0]).not.toContain("demo/blocked-enable");

      for (const offset of [120_000, 180_000, 240_000]) {
        await runScheduledTick(env, t0 + offset, { subrequestLimit: 4 });
      }
      expect(healthyChecks).toBe(3);
      expect(healthyEnables).toBe(1);
      expect(blockedEnables).toBe(failureStatus === 403 ? 3 : 5);
      expect(messages).toHaveLength(1);
      expect((await loadHubState(env)).lastKeepAliveAt).toBeDefined();
    },
  );

  it.each([
    ["main", true],
    ["main", false],
    [undefined, true],
  ] as const)("queries both refs and reports status freshness (main ref: %s, dev matches: %s)", async (ref, matches) => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const main = makeJob("main-job", { ref, keepAlive: false });
    const dev = makeJob("dev-job", { repo: main.repo, workflow: main.workflow, ref: "dev", keepAlive: false });
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ jobs: [main, dev] }));
    const queryStrings: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      queryStrings.push(url.search);
      const branch = url.searchParams.get("branch");
      const mainRun = fixtureRun(741, t0 - 60_000, t0 - 20_000);
      const devRun = {
        ...fixtureRun(742, t0 - 30_000, t0 - 10_000),
        head_branch: branch === "dev" && !matches ? "main" : "dev",
      };
      return Response.json({ workflow_runs: [branch === "main" ? mainRun : devRun] });
    });

    const html = await generateLiveDigestHtml(env, t0, false, { subrequestLimit: 2 });
    expect(queryStrings).toEqual(["?branch=main&per_page=1", "?branch=dev&per_page=1"]);
    const latest = (await loadHubState(env)).latestRuns;
    expect(latest[main.id]?.runId).toBe(741);
    if (matches) {
      expect(latest[dev.id]?.runId).toBe(742);
      expect(html).toContain("所有任务状态已实时刷新");
      expect(html).toContain("2 项任务未能拉取最新日志摘要");
    } else {
      expect(latest[dev.id]).toBeUndefined();
      expect(html).not.toContain("所有任务状态已实时刷新");
      expect(html).toContain("1 项任务未能拉取最新日志摘要");
      expect(html).toContain("1 项任务未获取到匹配的最新运行状态");
    }
  });
});
