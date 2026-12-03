import { afterEach, describe, expect, it, vi } from "vitest";
import pkg from "../package.json";
import { planConfigFromNaturalLanguage } from "../src/ai-config";
import { DYNAMIC_JOBS_KV_KEY, loadHubState } from "../src/config";
import { discoverUserWorkflows, extractCleanActionLog } from "../src/github";
import worker from "../src/index";
import {
  generateLiveDigestHtml,
  MAX_SUBREQUESTS_PER_INVOCATION,
  runKeepAliveSweep,
  runScheduledTick,
} from "../src/scheduler";
import {
  bootstrapHubInstance,
  decryptSecretValue,
  encryptSecretValue,
  HUB_SETTINGS_KV_KEY,
  loadDynamicSettings,
  resolveEffectiveEnv,
} from "../src/settings";
import { processTelegramCallback } from "../src/telegram";
import type { AppEnv, DynamicHubSettings, HubConfig, JobConfig } from "../src/types";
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

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function makeJobs(count: number, cron = "30 8 * * *"): JobConfig[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `job-${idx + 1}`,
    name: `Job ${idx + 1}`,
    repo: `demo/repo-${idx + 1}`,
    workflow: `wf-${idx + 1}.yml`,
    cron,
    keepAlive: true,
    enabled: true,
  }));
}

describe("P0: ENC_KEY Wrangler secret separation & legacy migration", () => {
  afterEach(() => vi.restoreAllMocks());

  it("refuses bootstrap when no Wrangler encryption secret (ENC_KEY) is configured", async () => {
    const { kv, store } = createMockKv();
    const rawEnv: AppEnv = { STATE_KV: kv, SETUP_TOKEN: "setup_ok" };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ login: "owner" }));

    const res = await bootstrapHubInstance({
      rawEnv,
      workerOrigin: "https://hub.example.workers.dev",
      setupToken: "setup_ok",
      githubPat: "github_pat_secret_12345",
    });
    expect(res.ok).toBe(false);
    expect(res.encKeyRequired).toBe(true);
    expect(store.get(HUB_SETTINGS_KV_KEY)).toBeUndefined();
  });

  it("stores no plaintext seeds in KV when ENC_KEY is set and survives TRIGGER_SECRET rotation", async () => {
    const { kv, store } = createMockKv();
    const encKey = "dedicated_enc_key_abcdef0123456789";
    const rawEnv: AppEnv = { STATE_KV: kv, SETUP_TOKEN: "setup_ok", ENC_KEY: encKey };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/user") return Response.json({ login: "alice" });
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { username: "alice_bot" } });
      return Response.json({ ok: true, result: {} });
    });

    const boot = await bootstrapHubInstance({
      rawEnv,
      workerOrigin: "https://hub.example.workers.dev",
      setupToken: "setup_ok",
      githubPat: "github_pat_alice_secret",
      botToken: "123456789:AAHaliceBotTokenValueWithEnoughChars123",
    });
    expect(boot.ok).toBe(true);

    const rawKvJson = store.get(HUB_SETTINGS_KV_KEY)!;
    // Neither the encryption key nor plaintext secrets/seeds may ever appear in KV
    expect(rawKvJson).not.toContain(encKey);
    expect(rawKvJson).not.toContain("github_pat_alice_secret");
    expect(rawKvJson).not.toContain(boot.triggerSecret!);

    const dyn = await loadDynamicSettings(rawEnv);
    expect(dyn.bootstrapTriggerSecret).toBeUndefined();
    expect(dyn.bootstrapWebhookSecret).toBeUndefined();
    expect(dyn.encryptedGithubPat?.v).toBe(2);
    expect(dyn.encryptedTriggerSecret?.v).toBe(2);
    expect(dyn.encryptedWebhookSecret?.v).toBe(2);

    // Even if the operator later adds or rotates a static TRIGGER_SECRET, ENC_KEY still decrypts PAT
    const rotatedEnv = await resolveEffectiveEnv({
      ...rawEnv,
      TRIGGER_SECRET: "brand_new_rotated_trigger_secret",
    });
    expect(rotatedEnv.GITHUB_PAT).toBe("github_pat_alice_secret");
    expect(rotatedEnv.TG_BOT_TOKEN).toBe("123456789:AAHaliceBotTokenValueWithEnoughChars123");
  });

  it("transparently migrates legacy KV-seeded settings to ENC_KEY and refuses new writes without a Wrangler secret", async () => {
    const { kv } = createMockKv();
    // Simulate a legacy v1.4.0 deployment whose seed lived in KV as `bootstrapTriggerSecret`
    const legacySeed = "legacy_kv_trigger_seed_999";
    const legacyPatBlob = await encryptSecretValue(
      { STATE_KV: kv, TRIGGER_SECRET: legacySeed },
      "github_pat_legacy_value",
    );
    const legacyDyn: DynamicHubSettings = {
      initialized: true,
      bootstrapTriggerSecret: legacySeed,
      bootstrapWebhookSecret: "legacy_kv_webhook_seed_888",
      encryptedGithubPat: { iv: legacyPatBlob.iv, cipher: legacyPatBlob.cipher },
      githubLogin: "legacy-user",
    };
    await kv.put(HUB_SETTINGS_KV_KEY, JSON.stringify(legacyDyn));

    // Without ENC_KEY: reading still works (with warning), but writing new secrets is refused!
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const legacyResolved = await resolveEffectiveEnv({ STATE_KV: kv });
    expect(legacyResolved.GITHUB_PAT).toBe("github_pat_legacy_value");
    expect(warnSpy).toHaveBeenCalled();
    await expect(encryptSecretValue(legacyResolved, "new_secret")).rejects.toThrow(/ENC_KEY/);

    // Once ENC_KEY is configured, resolveEffectiveEnv re-encrypts everything to v2 and wipes plaintext seeds
    vi.spyOn(console, "log").mockImplementation(() => {});
    const migratedEnv = await resolveEffectiveEnv({
      STATE_KV: kv,
      ENC_KEY: "new_wrangler_enc_key_0123456789",
    });
    expect(migratedEnv.GITHUB_PAT).toBe("github_pat_legacy_value");
    expect(migratedEnv.TRIGGER_SECRET).toBe(legacySeed);
    expect(migratedEnv.TG_WEBHOOK_SECRET).toBe("legacy_kv_webhook_seed_888");

    const afterDyn = await loadDynamicSettings({ STATE_KV: kv });
    expect(afterDyn.bootstrapTriggerSecret).toBeUndefined();
    expect(afterDyn.bootstrapWebhookSecret).toBeUndefined();
    expect(afterDyn.encryptedGithubPat?.v).toBe(2);
    expect(afterDyn.encryptedTriggerSecret?.v).toBe(2);
    expect(afterDyn.encryptedWebhookSecret?.v).toBe(2);
    expect(
      await decryptSecretValue(
        { STATE_KV: kv, ENC_KEY: "new_wrangler_enc_key_0123456789" },
        afterDyn.encryptedGithubPat,
      ),
    ).toBe("github_pat_legacy_value");
  });
});

describe("P1: per-fetch subrequest budget, batched keepalive, and lastKeepAliveAt on failure", () => {
  afterEach(() => vi.restoreAllMocks());

  it("caps external fetches per tick and defers remaining due jobs to the next tick", async () => {
    const { kv } = createMockKv();
    const config: HubConfig = {
      title: "Large Fleet",
      timezone: "Asia/Shanghai",
      jobs: makeJobs(12, "30 8 * * *"),
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    let fetchCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      fetchCount += 1;
      const url = String(input);
      if (url.endsWith("/dispatches")) return new Response(null, { status: 204 });
      return Response.json({ workflow_runs: [] });
    });

    const env: AppEnv = { STATE_KV: kv, GITHUB_PAT: "pat_test", DEFAULT_TIMEZONE: "Asia/Shanghai" };
    // 08:30:05 Beijing time = 00:30:05 UTC
    const t0 = Date.parse("2026-12-03T00:30:05Z");
    const tick1 = await runScheduledTick(env, t0, { subrequestLimit: 5 });
    expect(tick1.dispatchedJobs).toHaveLength(5);
    expect(fetchCount).toBeLessThanOrEqual(5);

    // 5 minutes later (still inside 6-minute lookback window): remaining jobs dispatch cleanly
    fetchCount = 0;
    const tick2 = await runScheduledTick(env, t0 + 5 * 60_000, { subrequestLimit: 10 });
    // 7 remaining due jobs dispatched, leaving 3 subrequests for polling
    expect(tick2.dispatchedJobs).toHaveLength(7);
    expect(fetchCount).toBeLessThanOrEqual(10);
  });

  it("caps generateLiveDigestHtml fetches below MAX_SUBREQUESTS_PER_INVOCATION on large fleets", async () => {
    const { kv } = createMockKv();
    const config: HubConfig = {
      title: "Large Fleet",
      timezone: "Asia/Shanghai",
      jobs: makeJobs(30),
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    let fetchCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      fetchCount += 1;
      const url = String(input);
      if (url.includes("/runs?per_page=1")) {
        return Response.json({
          workflow_runs: [
            {
              id: 500 + fetchCount,
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/demo/r/actions/runs/500",
              created_at: "2026-12-03T00:30:00Z",
              updated_at: "2026-12-03T00:30:20Z",
            },
          ],
        });
      }
      if (url.includes("/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 1, name: "run", status: "completed", conclusion: "success" }] });
      }
      if (url.includes("/logs")) {
        return new Response("2026-12-03T00:30:10Z ok", { status: 200 });
      }
      return Response.json({});
    });

    const env: AppEnv = { STATE_KV: kv, GITHUB_PAT: "pat_test" };
    await generateLiveDigestHtml(env, Date.parse("2026-12-03T01:00:00Z"));
    expect(fetchCount).toBeLessThanOrEqual(MAX_SUBREQUESTS_PER_INVOCATION);
  });

  it("runs keepalive in batches across idle ticks and stops once finished", async () => {
    const { kv } = createMockKv();
    const config: HubConfig = {
      title: "Keepalive Fleet",
      timezone: "Asia/Shanghai",
      jobs: makeJobs(5, "0 3 1 1 *"), // won't fire on Dec 3
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const checkedWorkflows: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const m = /\/actions\/workflows\/([^/?]+)$/.exec(url);
      if (m) {
        checkedWorkflows.push(m[1]!);
        return Response.json({ id: 1, name: m[1], path: `.github/workflows/${m[1]}`, state: "active" });
      }
      return Response.json({ ok: true });
    });

    const env: AppEnv = { STATE_KV: kv, GITHUB_PAT: "pat_test" };
    const t0 = Date.parse("2026-12-03T04:00:00Z");

    // Batch 1 (size 2): checks wf-1, wf-2 -> cursor=2
    await runScheduledTick(env, t0, { keepAliveBatchSize: 2 });
    expect(checkedWorkflows).toEqual(["wf-1.yml", "wf-2.yml"]);
    expect((await loadHubState(env)).keepAliveCursor).toBe(2);

    // Batch 2: checks wf-3, wf-4 -> cursor=4
    await runScheduledTick(env, t0 + 5 * 60_000, { keepAliveBatchSize: 2 });
    expect(checkedWorkflows).toEqual(["wf-1.yml", "wf-2.yml", "wf-3.yml", "wf-4.yml"]);
    expect((await loadHubState(env)).keepAliveCursor).toBe(4);

    // Batch 3: checks wf-5 -> completes sweep and clears cursor
    await runScheduledTick(env, t0 + 10 * 60_000, { keepAliveBatchSize: 2 });
    expect(checkedWorkflows).toEqual(["wf-1.yml", "wf-2.yml", "wf-3.yml", "wf-4.yml", "wf-5.yml"]);
    const afterDone = await loadHubState(env);
    expect(afterDone.keepAliveCursor).toBeUndefined();
    expect(afterDone.lastKeepAliveAt).toBe(new Date(t0 + 10 * 60_000).toISOString());

    // Next tick: cooldown active -> zero fetches, zero KV writes
    const idle = await runScheduledTick(env, t0 + 15 * 60_000, { keepAliveBatchSize: 2 });
    expect(idle.kvWritten).toBe(false);
    expect(checkedWorkflows).toHaveLength(5);
  });

  it("still writes lastKeepAliveAt when keepalive fails so outages do not loop every 5 minutes", async () => {
    const { kv } = createMockKv();
    const config: HubConfig = {
      title: "Outage Test",
      timezone: "Asia/Shanghai",
      jobs: makeJobs(3, "0 3 1 1 *"),
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      throw new Error("simulated network outage");
    });

    const env: AppEnv = { STATE_KV: kv, GITHUB_PAT: "pat_test" };
    const t0 = Date.parse("2026-12-03T05:00:00Z");

    const sweep = await runKeepAliveSweep(env, config, t0, { batchSize: 2 });
    expect(sweep.failedCount).toBe(2);
    const st = await loadHubState(env);
    expect(st.lastKeepAliveAt).toBe(new Date(t0).toISOString());
    expect(st.keepAliveCursor).toBeUndefined();

    // 5 minutes later, cron tick respects lastKeepAliveAt and does NOT hammer GitHub
    calls = 0;
    const nextTick = await runScheduledTick(env, t0 + 5 * 60_000);
    expect(calls).toBe(0);
    expect(nextTick.kvWritten).toBe(false);
  });
});

describe("P1: missing-PAT alert throttled to once per 24h", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sends at most one Telegram alert per 24 hours when GITHUB_PAT is missing", async () => {
    const { kv } = createMockKv();
    const env: AppEnv = {
      STATE_KV: kv,
      TG_BOT_TOKEN: "123456:BOT_TOKEN",
      TG_CHAT_ID: "999999",
    };

    const tgAlerts: string[] = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/sendMessage")) {
        tgAlerts.push((JSON.parse(String(init?.body)) as { text: string }).text);
      }
      return Response.json({ ok: true });
    });

    const t0 = Date.parse("2026-12-03T00:00:00Z");
    const r1 = await runScheduledTick(env, t0);
    expect(r1.ok).toBe(false);
    expect(r1.kvWritten).toBe(true);
    expect(tgAlerts).toHaveLength(1);

    // 5 minutes and 23 hours later -> silenced, zero KV writes
    const r2 = await runScheduledTick(env, t0 + 5 * 60_000);
    const r3 = await runScheduledTick(env, t0 + 23 * 3600_000);
    expect(r2.kvWritten).toBe(false);
    expect(r3.kvWritten).toBe(false);
    expect(tgAlerts).toHaveLength(1);

    // 24 hours later -> sends second reminder
    const r4 = await runScheduledTick(env, t0 + 24 * 3600_000);
    expect(r4.kvWritten).toBe(true);
    expect(tgAlerts).toHaveLength(2);
  });
});

describe("P1: paginated repo scan & private bootstrap status", () => {
  afterEach(() => vi.restoreAllMocks());

  it("paginates /user/repos using page/perPage + Link header and works in API and Telegram wizard", async () => {
    const { kv } = createMockKv();
    const env: AppEnv = {
      STATE_KV: kv,
      GITHUB_PAT: "pat_test",
      TRIGGER_SECRET: "trig_secret",
      TG_BOT_TOKEN: "123456:BOT",
      TG_CHAT_ID: "777",
    };

    const editedMarkups: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/user/repos")) {
        const u = new URL(url);
        const page = Number(u.searchParams.get("page") || "1");
        if (page === 1) {
          return new Response(
            JSON.stringify([
              { full_name: "owner/repo-a", private: true, default_branch: "main" },
              { full_name: "owner/repo-b", private: true, default_branch: "main" },
            ]),
            {
              headers: {
                "Content-Type": "application/json",
                Link: '<https://api.github.com/user/repos?page=2>; rel="next", <https://api.github.com/user/repos?page=2>; rel="last"',
              },
            },
          );
        }
        return new Response(
          JSON.stringify([{ full_name: "owner/repo-c", private: false, default_branch: "main" }]),
          {
            headers: {
              "Content-Type": "application/json",
              Link: '<https://api.github.com/user/repos?page=1>; rel="prev"',
            },
          },
        );
      }
      if (url.includes("/actions/workflows")) {
        const repo = url.split("/repos/")[1]!.split("/actions/")[0]!;
        return Response.json({
          workflows: [{ id: 1, name: `Daily ${repo}`, path: ".github/workflows/daily.yml", state: "active" }],
        });
      }
      if (url.endsWith("/editMessageText") || url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body)) as { reply_markup?: unknown };
        editedMarkups.push(body.reply_markup);
      }
      return Response.json({ ok: true });
    });

    // Direct function pagination
    const p1 = await discoverUserWorkflows({ pat: "pat_test", managedKeys: new Set(), page: 1, perPage: 2 });
    expect(p1.page).toBe(1);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextPage).toBe(2);
    expect(p1.candidates.map((c) => c.repo)).toEqual(["owner/repo-a", "owner/repo-b"]);

    // HTTP API /api/discover?page=2
    const apiResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/discover?page=2&perPage=2", {
        headers: { Authorization: "Bearer trig_secret" },
      }),
      env,
      ctx,
    );
    const apiBody = (await apiResp.json()) as {
      ok: boolean;
      page: number;
      hasMore: boolean;
      nextPage: number | null;
      candidates: Array<{ repo: string }>;
    };
    expect(apiBody.ok).toBe(true);
    expect(apiBody.page).toBe(2);
    expect(apiBody.hasMore).toBe(false);
    expect(apiBody.nextPage).toBeNull();
    expect(apiBody.candidates.map((c) => c.repo)).toEqual(["owner/repo-c"]);

    // Telegram wizard page 1 shows next page button; page 2 shows prev page button
    await processTelegramCallback(
      { id: "c1", data: "wiz:scan", from: { id: 777 }, message: { message_id: 1, chat: { id: 777, type: "private" } } },
      env,
      "https://hub.example.workers.dev",
    );
    expect(JSON.stringify(editedMarkups.at(-1))).toContain("wiz:scan:2");

    await processTelegramCallback(
      { id: "c2", data: "wiz:scan:2", from: { id: 777 }, message: { message_id: 1, chat: { id: 777, type: "private" } } },
      env,
      "https://hub.example.workers.dev",
    );
    expect(JSON.stringify(editedMarkups.at(-1))).toContain("wiz:scan:1");
    expect(JSON.stringify(editedMarkups.at(-1))).not.toContain("wiz:scan:3");
  });

  it("GET /api/bootstrap/status never leaks githubLogin or botUsername", async () => {
    const { kv } = createMockKv();
    await kv.put(
      HUB_SETTINGS_KV_KEY,
      JSON.stringify({
        initialized: true,
        githubLogin: "secret-owner-handle",
        botUsername: "private_owner_bot",
        ownerChatId: "123456",
      } satisfies DynamicHubSettings),
    );

    const resp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap/status"),
      { STATE_KV: kv, ENC_KEY: "some_enc_key" },
      ctx,
    );
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.initialized).toBe(true);
    expect(body.hasEncryptionKey).toBe(true);
    expect(body).not.toHaveProperty("githubLogin");
    expect(body).not.toHaveProperty("botUsername");
    expect(JSON.stringify(body)).not.toContain("secret-owner-handle");
    expect(JSON.stringify(body)).not.toContain("private_owner_bot");
  });
});

describe("P2 & security hardening: version alignment, XSS/LLM escaping, TG secret guard, log filter", () => {
  afterEach(() => vi.restoreAllMocks());

  it("/health version matches package.json", async () => {
    const { kv } = createMockKv();
    const resp = await worker.fetch(
      new Request("https://hub.example.workers.dev/health"),
      { STATE_KV: kv },
      ctx,
    );
    const body = (await resp.json()) as { ok: boolean; version: string };
    expect(body.ok).toBe(true);
    expect(body.version).toBe(pkg.version);
  });

  it("escapes untrusted LLM advice HTML (and avoids <br/> so Telegram HTML stays valid)", async () => {
    const { kv } = createMockKv();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "测试建议",
                advice: "<img src=x onerror=alert(1)>\n第二行",
                actions: [],
              }),
            },
          },
        ],
      }),
    );

    const plan = await planConfigFromNaturalLanguage("帮我看看", {
      STATE_KV: kv,
      AI_API_KEY: "sk-test-key",
    });
    expect(plan.engine).toBe("llm");
    expect(plan.adviceHtml).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(plan.adviceHtml).not.toContain("<img");
    expect(plan.adviceHtml).not.toContain("<br");
  });

  it("intercepts and deletes secrets pasted into Telegram free text before calling external LLM", async () => {
    const { kv } = createMockKv();
    const env: AppEnv = {
      STATE_KV: kv,
      TG_BOT_TOKEN: "123456:BOT_TOKEN",
      TG_CHAT_ID: "777",
      TG_WEBHOOK_SECRET: "wh_secret_test",
      AI_API_KEY: "sk-external-llm-key",
    };

    const calledUrls: string[] = [];
    const deletedIds: number[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.endsWith("/deleteMessage")) {
        deletedIds.push((JSON.parse(String(init?.body)) as { message_id: number }).message_id);
      }
      return Response.json({ ok: true });
    });

    const pending: Promise<unknown>[] = [];
    const testCtx = {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    const resp = await worker.fetch(
      new Request("https://hub.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wh_secret_test",
        },
        body: JSON.stringify({
          update_id: 99,
          message: {
            message_id: 88,
            chat: { id: 777, type: "private" },
            text: "github_pat_11AAABBBCCCDDD1234567890_accidental",
          },
        }),
      }),
      env,
      testCtx,
    );
    expect(resp.status).toBe(200);
    await Promise.all(pending);

    expect(deletedIds).toContain(88);
    expect(calledUrls.some((u) => u.includes("/chat/completions"))).toBe(false);
  });

  it("Web UI avoids inline onclick interpolation for job names and escapes single quotes", () => {
    const html = renderWebAppHtml();
    expect(html).not.toContain("onclick=\"viewJobLog(");
    expect(html).toContain('data-job-action="logs"');
    expect(html).toContain(".replace(/'/g,\"&#39;\")");
  });

  it("extractCleanActionLog filters runner setup and git HOME override noise", () => {
    const raw = [
      "2026-12-03T00:30:01Z Prepare all required actions",
      "2026-12-03T00:30:01Z Getting action download info",
      "2026-12-03T00:30:02Z Download action repository 'actions/checkout@v4' (SHA:11d596)",
      "2026-12-03T00:30:03Z Temporarily overriding HOME='/home/runner/work/_temp/abc'",
      "2026-12-03T00:30:05Z [每日签到] 签到成功 +10 积分",
    ].join("\n");
    expect(extractCleanActionLog(raw, { maxLines: 5, forDigest: true })).toBe(
      "[每日签到] 签到成功 +10 积分",
    );
  });
});
