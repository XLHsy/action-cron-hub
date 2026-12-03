import { afterEach, describe, expect, it, vi } from "vitest";
import { loadHubConfig } from "../src/config";
import { findMatchingWorkflowRun } from "../src/github";
import worker from "../src/index";
import { runScheduledTick, triggerManualBatch } from "../src/scheduler";
import { bootstrapHubInstance, loadDynamicSettings } from "../src/settings";
import type { AppEnv, GitHubWorkflowRun } from "../src/types";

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

function makeRun(partial: Partial<GitHubWorkflowRun> & { id: number; created_at: string }): GitHubWorkflowRun {
  return {
    head_branch: "main",
    event: "workflow_dispatch",
    status: "queued",
    conclusion: null,
    html_url: `https://github.com/demo/repo/actions/runs/${partial.id}`,
    updated_at: partial.created_at,
    ...partial,
  };
}

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

describe("P0: one-time setup token guards /api/bootstrap", () => {
  afterEach(() => vi.restoreAllMocks());

  function mockGitHubAndTelegram() {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/user") return Response.json({ login: "owner" });
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { username: "owner_bot" } });
      if (url.includes("api.telegram.org")) return Response.json({ ok: true, result: {} });
      return new Response("not found", { status: 404 });
    });
  }

  it("rejects bootstrap without the token (HTTP 401) and stores no credentials", async () => {
    const { kv } = createMockKv();
    const env: AppEnv = { STATE_KV: kv, SETUP_TOKEN: "setup_from_secret" };
    mockGitHubAndTelegram();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    for (const setupToken of [undefined, "", "setup_wrong"]) {
      const resp = await worker.fetch(
        new Request("https://hub.example.workers.dev/api/bootstrap", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ setupToken, githubPat: "github_pat_attacker" }),
        }),
        env,
        ctx,
      );
      expect(resp.status).toBe(401);
      const body = (await resp.json()) as { ok: boolean; setupTokenRequired?: boolean };
      expect(body.ok).toBe(false);
      expect(body.setupTokenRequired).toBe(true);
    }

    const dyn = await loadDynamicSettings(env);
    expect(dyn.encryptedGithubPat).toBeUndefined();
    expect(dyn.initialized).toBeFalsy();

    // Status endpoint says where to look, but never leaks the token itself
    const status = (await (
      await worker.fetch(new Request("https://hub.example.workers.dev/api/bootstrap/status"), env, ctx)
    ).json()) as Record<string, unknown>;
    expect(status.setupTokenFrom).toBe("secret");
    expect(JSON.stringify(status)).not.toContain("setup_from_secret");
  });

  it("without a SETUP_TOKEN secret, issues a logged one-time token and wipes it after locking", async () => {
    const { kv } = createMockKv();
    const env: AppEnv = { STATE_KV: kv, ENC_KEY: "enc_key_for_setup_token_test" };
    mockGitHubAndTelegram();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });

    const rejected = await bootstrapHubInstance({
      rawEnv: env,
      workerOrigin: "https://hub.example.workers.dev",
      githubPat: "github_pat_attacker",
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.setupTokenRequired).toBe(true);

    const logged = logs.map((l) => JSON.parse(l) as { event?: string; setupToken?: string });
    const issued = logged.find((l) => l.event === "setup_token")?.setupToken;
    expect(issued).toMatch(/^setup_[0-9a-f]{32}$/);

    // A second rejected attempt must reuse (not rotate) the same token
    await bootstrapHubInstance({ rawEnv: env, workerOrigin: "https://x", githubPat: "x" });
    expect((await loadDynamicSettings(env)).setupToken).toBe(issued);

    const ok = await bootstrapHubInstance({
      rawEnv: env,
      workerOrigin: "https://hub.example.workers.dev",
      setupToken: issued,
      githubPat: "github_pat_owner",
    });
    expect(ok.ok).toBe(true);

    const dyn = await loadDynamicSettings(env);
    expect(dyn.initialized).toBe(true);
    expect(dyn.setupToken).toBeUndefined();
  });

  it("closes the Bot-only claim window: re-bootstrap without the token is refused", async () => {
    const { kv } = createMockKv();
    const env: AppEnv = { STATE_KV: kv, SETUP_TOKEN: "setup_owner", ENC_KEY: "enc_key_for_bot_claim" };
    mockGitHubAndTelegram();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const first = await bootstrapHubInstance({
      rawEnv: env,
      workerOrigin: "https://hub.example.workers.dev",
      setupToken: "setup_owner",
      botToken: "123456789:AAHownerTokenValueWithEnoughCharacters12",
    });
    expect(first.ok).toBe(true);
    const before = JSON.stringify(await loadDynamicSettings(env));

    // Still un-initialized (awaiting /start claim), but an attacker cannot overwrite it
    const hijack = await bootstrapHubInstance({
      rawEnv: env,
      workerOrigin: "https://hub.example.workers.dev",
      botToken: "999999999:AAHattackerTokenAttemptWithEnoughChars999",
      githubPat: "github_pat_attacker",
    });
    expect(hijack.ok).toBe(false);
    expect(JSON.stringify(await loadDynamicSettings(env))).toBe(before);
  });
});

describe("P0: workflow run matching never adopts someone else's run", () => {
  afterEach(() => vi.restoreAllMocks());

  const dispatchedAtIso = "2026-12-02T00:30:00.000Z";

  function mockRuns(runs: GitHubWorkflowRun[] | { status: number }) {
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      urls.push(String(input));
      if ("status" in runs) return new Response("boom", { status: runs.status });
      return Response.json({ workflow_runs: runs });
    });
    return urls;
  }

  const base = { pat: "p", repo: "demo/repo", workflow: "daily.yml", ref: "main", dispatchedAtIso };

  it("returns `none` (not runs[0]) when only older / schedule / other-branch runs exist", async () => {
    const urls = mockRuns([
      makeRun({ id: 1, created_at: "2026-12-02T00:29:40Z" }), // before our dispatch
      makeRun({ id: 2, created_at: "2026-12-02T00:30:05Z", event: "schedule" }),
      makeRun({ id: 3, created_at: "2026-12-02T00:30:06Z", head_branch: "dev" }),
    ]);
    const res = await findMatchingWorkflowRun(base);
    expect(res).toEqual({ kind: "none" });
    expect(urls[0]).toContain("event=workflow_dispatch");
  });

  it("picks the oldest qualifying run and skips runs already claimed by other items", async () => {
    mockRuns([
      makeRun({ id: 12, created_at: "2026-12-02T00:30:09Z" }),
      makeRun({ id: 11, created_at: "2026-12-02T00:30:03Z" }),
    ]);
    const first = await findMatchingWorkflowRun(base);
    expect(first.kind === "found" && first.run.id).toBe(11);

    const second = await findMatchingWorkflowRun({ ...base, excludeRunIds: new Set([11]) });
    expect(second.kind === "found" && second.run.id).toBe(12);
  });

  it("reports `error` on 5xx / rate limit instead of pretending the run is missing", async () => {
    mockRuns({ status: 502 });
    expect(await findMatchingWorkflowRun(base)).toEqual({ kind: "error", status: 502 });
  });

  it("scheduler does not re-dispatch while GitHub lookups are failing", async () => {
    const { kv } = createMockKv();
    const env: AppEnv = { STATE_KV: kv, GITHUB_PAT: "github_pat_test", DEFAULT_TIMEZONE: "Asia/Shanghai" };
    let dispatches = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "POST" && url.endsWith("/dispatches")) {
        dispatches += 1;
        return new Response(null, { status: 204 });
      }
      if (url.includes("/runs?")) return new Response("rate limited", { status: 403 });
      return Response.json({ ok: true });
    });

    const t0 = Date.parse("2026-12-02T03:00:00Z");
    await triggerManualBatch({
      env,
      source: "http",
      nowMs: t0,
      jobs: [{ id: "demo", name: "Demo", repo: "demo/repo", workflow: "daily.yml", cron: "0 0 1 1 *" }],
    });
    expect(dispatches).toBe(1);

    // Well past the 3-minute redelivery threshold, but lookups keep failing
    await runScheduledTick(env, t0 + 4 * 60_000);
    await runScheduledTick(env, t0 + 9 * 60_000);
    expect(dispatches).toBe(1);
  });
});

describe("P0: fresh deployments ship with no jobs", () => {
  it("default jobs.config.json is empty, so a new instance dispatches nothing", async () => {
    const { kv } = createMockKv();
    const env: AppEnv = { STATE_KV: kv, GITHUB_PAT: "github_pat_test" };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}));

    expect((await loadHubConfig(env)).jobs).toEqual([]);
    const tick = await runScheduledTick(env, Date.parse("2026-12-02T00:30:00Z"));
    expect(tick.dispatchedJobs).toEqual([]);
    expect(fetchSpy.mock.calls.some(([u]) => String(u).endsWith("/dispatches"))).toBe(false);
    vi.restoreAllMocks();
  });
});
