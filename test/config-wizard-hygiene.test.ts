import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as aiConfig from "../src/ai-config";
import {
  ConfigValidationError,
  loadHubConfig,
  loadHubState,
  normalizeAndValidateConfig,
  saveHubState,
} from "../src/config";
import * as github from "../src/github";
import worker from "../src/index";
import {
  removeManagedJob,
  replaceManagedConfig,
  upsertManagedJob,
  upsertManagedJobWithResult,
  upsertManagedJobsBatch,
  upsertManagedJobsBatchWithResult,
} from "../src/job-store";
import * as scheduler from "../src/scheduler";
import { loadWizardSession } from "../src/settings";
import { readManualBatchCounts, sendTelegramHtml } from "../src/telegram";
import type {
  ActiveBatch,
  AiConfigPlan,
  AppEnv,
  DiscoveredWorkflowCandidate,
  HubConfig,
  HubPersistedState,
  JobConfig,
  JobRunTracker,
  TelegramInlineKeyboardMarkup,
  WizardSessionState,
} from "../src/types";
import { renderWebAppHtml } from "../src/ui";

const ORIGIN = "https://hub.example.test";
const GITHUB = "https://api.github.com";
const PAT = "test-gh-token";
const BOT_TOKEN = "123456:test-bot-token";
const BOT = `https://api.telegram.org/bot${BOT_TOKEN}`;
const ADMIN = "test-trigger-secret-0123456789";
const WEBHOOK = "test-webhook-secret-0123456789";
const OWNER = 4242;
const JOBS = "config:jobs";
const STATE = "hub:state";
const WIZARD = "hub:wizard";
const NOW = Date.parse("2026-12-01T12:00:00Z");
const ISO = new Date(NOW).toISOString();
const CRON = "30 8 * * *";
const encoder = new TextEncoder();

function required<T>(value: T | null | undefined, description: string): T {
  if (value == null) throw new Error(`Missing ${description}`);
  return value;
}

type KvOperation = "get" | "put" | "delete";

class SimulatedKV {
  readonly store = new Map<string, string>();
  readonly getAttempts = new Map<string, number>();
  readonly putAttempts = new Map<string, number>();
  readonly putOptions = new Map<string, { expirationTtl?: number } | undefined>();
  readonly deleteAttempts = new Map<string, number>();
  readonly history: Array<{ operation: KvOperation; key: string }> = [];
  private readonly counters = {
    get: this.getAttempts,
    put: this.putAttempts,
    delete: this.deleteAttempts,
  };
  private readonly faults = new Map<string, Error[]>();

  failNext(operation: KvOperation, key: string, error: Error): void {
    const slot = `${operation}:${key}`;
    const queue = this.faults.get(slot) ?? [];
    queue.push(error);
    this.faults.set(slot, queue);
  }

  failNextPut(key: string, error: Error): void {
    this.failNext("put", key, error);
  }

  private record(operation: KvOperation, key: string): void {
    const counts = this.counters[operation];
    counts.set(key, (counts.get(key) ?? 0) + 1);
    this.history.push({ operation, key });
    const error = this.faults.get(`${operation}:${key}`)?.shift();
    if (error) throw error;
  }

  async get(key: string, format: string | { type?: string } = "text"): Promise<unknown> {
    this.record("get", key);
    const raw = this.store.get(key);
    if (raw === undefined) return null;
    const type = typeof format === "string" ? format : format.type;
    if (type === "json") return JSON.parse(raw) as unknown;
    if (type === "text" || type === undefined) return raw;
    throw new Error(`Unsupported KV read format ${type}`);
  }

  async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    this.record("put", key);
    if (typeof value !== "string") throw new TypeError("Expected a UTF-8 string");
    this.store.set(key, value);
    this.putOptions.set(key, options);
  }

  async delete(key: string): Promise<void> {
    this.record("delete", key);
    this.store.delete(key);
  }

  seed(key: string, value: unknown): void {
    this.store.set(key, JSON.stringify(value));
  }

  read<T>(key: string): T {
    return JSON.parse(required(this.store.get(key), key)) as T;
  }
}

class WaitUntilDrainer {
  private readonly tasks: Promise<unknown>[] = [];

  waitUntil(task: Promise<unknown>): void {
    this.tasks.push(task);
  }

  async drain(): Promise<void> {
    const failures: unknown[] = [];
    while (this.tasks.length > 0) {
      const results = await Promise.allSettled(this.tasks.splice(0));
      for (const result of results) {
        if (result.status === "rejected") failures.push(result.reason);
      }
    }
    if (failures.length) throw failures[0];
  }
}

interface FetchAttempt {
  method: string;
  url: string;
  headers: Headers;
  body: string | null;
  redirect: RequestInit["redirect"];
  signal: RequestInit["signal"];
}

type Reply = (attempt: FetchAttempt, url: URL) => Response | Promise<Response>;
type QueryMatcher = (params: URLSearchParams) => boolean;

class StrictMockFetch {
  readonly attempts: FetchAttempt[] = [];
  readonly handlerErrors: unknown[] = [];
  unexpectedAttempts = 0;
  private readonly routes: Array<{
    method: string;
    url: URL;
    reply: Reply;
    query?: QueryMatcher;
  }> = [];

  on(method: string, url: string, reply: Reply, query?: QueryMatcher): void {
    this.routes.push({ method, url: new URL(url, ORIGIN), reply, query });
  }

  calls(method: string, resource: string): FetchAttempt[] {
    const target = new URL(resource, ORIGIN);
    return this.attempts.filter(attempt => {
      const url = new URL(attempt.url, ORIGIN);
      return attempt.method === method && url.origin === target.origin && url.pathname === target.pathname;
    });
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const attempt: FetchAttempt = {
      method: (init?.method ?? request?.method ?? "GET").toUpperCase(),
      url: request?.url ?? String(input),
      headers: new Headers(),
      body: null,
      redirect: init?.redirect,
      signal: init?.signal,
    };
    this.attempts.push(attempt);
    attempt.headers = new Headers(init?.headers ?? request?.headers);
    if (typeof init?.body === "string") {
      attempt.body = init.body;
    } else if (init?.body != null) {
      attempt.body = await new Response(init.body).text();
    } else if (request?.body) {
      attempt.body = await request.clone().text();
    }
    const url = new URL(attempt.url, ORIGIN);
    attempt.url = url.href;
    const route = this.routes.find(candidate =>
      candidate.method === attempt.method &&
      candidate.url.origin === url.origin &&
      candidate.url.pathname === url.pathname &&
      (candidate.query ? candidate.query(url.searchParams) : candidate.url.search === url.search),
    );
    if (!route) {
      this.unexpectedAttempts++;
      throw new Error(`Unexpected fetch ${attempt.method} ${url.href}`);
    }
    try {
      return await route.reply(attempt, url);
    } catch (error) {
      this.handlerErrors.push(error);
      throw error;
    }
  };
}

function queryKeys(...allowed: string[]): QueryMatcher {
  return params => {
    let valid = true;
    params.forEach((_value, key) => {
      if (!allowed.includes(key)) valid = false;
    });
    return valid;
  };
}

function jsonBody<T>(attempt: FetchAttempt): T {
  return JSON.parse(required(attempt.body, `${attempt.method} body`)) as T;
}

let net: StrictMockFetch;
let updateId: number;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  updateId = 1000;
  net = new StrictMockFetch();
  vi.spyOn(globalThis, "fetch").mockImplementation(net.fetch);
});

afterEach(() => {
  try {
    expect(net.unexpectedAttempts, net.attempts.map(a => `${a.method} ${a.url}`).join("\n")).toBe(0);
    expect(net.handlerErrors).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

function job(id = "daily", overrides: Partial<JobConfig> = {}): JobConfig {
  return {
    id,
    name: id,
    repo: "octocat/demo",
    workflow: "daily.yml",
    ref: "main",
    cron: CRON,
    ...overrides,
  };
}

interface Fixture {
  kv: SimulatedKV;
  env: AppEnv;
}

function fixture(jobs: JobConfig[] = []): Fixture {
  const kv = new SimulatedKV();
  kv.seed(JOBS, { title: "Operations", timezone: "UTC", jobs });
  const env: AppEnv = {
    STATE_KV: kv as unknown as AppEnv["STATE_KV"],
    GITHUB_PAT: PAT,
    TRIGGER_SECRET: ADMIN,
    ENC_KEY: "test-enc-key-0123456789abcdef012345",
    DEFAULT_TIMEZONE: "UTC",
  };
  return { kv, env };
}

async function request(f: Fixture, path: string, init: RequestInit): Promise<Response> {
  const background = new WaitUntilDrainer();
  const context = background as unknown as Parameters<typeof worker.fetch>[2];
  try {
    return await worker.fetch(new Request(new URL(path, ORIGIN).href, init), f.env, context);
  } finally {
    await background.drain();
  }
}

async function api<T = Record<string, unknown>>(
  f: Fixture, method: string, path: string, payload?: unknown,
): Promise<{ status: number; data: T }> {
  const response = await request(f, path, {
    method,
    headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  return { status: response.status, data: await response.json() as T };
}

function config(f: Fixture): HubConfig {
  return f.kv.read<HubConfig>(JOBS);
}

function writes(f: Fixture, key: string): number {
  return f.kv.putAttempts.get(key) ?? 0;
}

function mutationSnapshot(f: Fixture) {
  return [JOBS, STATE, WIZARD].map(key => ({
    key,
    raw: f.kv.store.get(key),
    puts: writes(f, key),
    deletes: f.kv.deleteAttempts.get(key) ?? 0,
  }));
}

function validate(jobs: unknown[], options: Parameters<typeof normalizeAndValidateConfig>[2] = { strict: true }) {
  return normalizeAndValidateConfig({ jobs } as HubConfig, "UTC", options);
}

function expectBadConfig(run: () => unknown): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ConfigValidationError);
  expect(caught).toMatchObject({ status: 400 });
}

describe("W1 configuration validation and state serialization", () => {
  it("reads nullable legacy fields, historical IDs and stored regexes [F03] [PR2-D4] [FIX-03]", async () => {
    const nullable = {
      id: "legacy", name: null, repo: null, workflow: null, ref: null, cron: null,
      extractRegex: null, inputs: null, customNote: "keep",
    };
    const historical = job("h".repeat(129), { extractRegex: "(a|aa)+b" });
    const normalized = validate([nullable, historical], { strict: false });
    expect(normalized.jobs[0]).toMatchObject({
      id: "legacy", name: "legacy", repo: "", workflow: "", ref: "main",
      cron: "0 8 * * *", enabled: false, customNote: "keep",
    });
    expect(normalized.jobs[0]?.inputs).toBeUndefined();
    expect(normalized.jobs[0]?.extractRegex).toBeUndefined();
    expect(normalized.jobs[1]).toMatchObject(historical);

    const f = fixture();
    f.kv.seed(JOBS, { timezone: "UTC", jobs: [nullable, historical] });
    expect((await loadHubConfig(f.env)).jobs).toEqual(normalized.jobs);
    expect(writes(f, JOBS)).toBe(0);
  });

  it("rejects invalid runtime field types with status 400 [PR1-C2] [F04] [FIX-03]", () => {
    const invalid: Array<[string, unknown]> = [
      ["id", 1], ["name", null], ["name", {}], ["repo", null], ["workflow", 123],
      ["ref", null], ["cron", null], ["timezone", false], ["extractRegex", null],
      ["extractRegex", []], ["inputs", null], ["inputs", []], ["inputs", { retries: 2 }],
      ["inputs", Object.create({ inherited: "value" })],
      ["enabled", 1], ["keepAlive", "true"], ["maxRetries", "1"],
      ["maxRetries", NaN], ["timeoutMinutes", Infinity],
    ];
    for (const [field, value] of invalid) {
      expectBadConfig(() => validate([{ ...job(), [field]: value }]));
    }
    const valid = job("typed", {
      inputs: { retries: "2" }, enabled: false, keepAlive: false,
      maxRetries: 0, timeoutMinutes: 5,
    });
    expect(validate([valid]).jobs[0]).toMatchObject(valid);
  });

  it("accepts supported repository and workflow names and rejects invalid paths [V7-F02] [FIX-04]", () => {
    for (const [repo, workflow] of [
      ["alex_acme/repo", "Daily Build.yml"],
      ["octocat/.github", "daily.yml"],
      ["octocat/demo", "12345"],
    ] as const) {
      expect(validate([job("daily", { repo, workflow })]).jobs[0]).toMatchObject({ repo, workflow });
    }
    expectBadConfig(() => validate([job("daily", { workflow: "../x.yml" })]));
    expectBadConfig(() => validate([job("daily", { repo: "owner/repo." })]));
  });

  it("distinguishes regex character classes, escapes, and quantified groups [PR2-D4] [F10] [FIX-04]", () => {
    for (const extractRegex of ["ERROR|WARN", "sha256=[a-f0-9]{64}", "([a+])+"]) {
      expect(validate([job("daily", { extractRegex })]).jobs[0]?.extractRegex).toBe(extractRegex);
    }
    for (const extractRegex of ["(a|aa)+b", "a.*a.*a.*a.*b", "(?=foo)bar", "a{129}", String.raw`(\[a+)+`]) {
      expectBadConfig(() => validate([job("daily", { extractRegex })]));
    }
  });

  it("enforces the 60/61 and 128/129 byte boundaries for creation, edits and restores [PR5-D7] [V7-F07] [FIX-04]", () => {
    const sized = (length: number) => {
      const item = job("a".repeat(length));
      expect(encoder.encode(item.id).byteLength).toBe(length);
      return item;
    };
    expect(validate([sized(60)]).jobs[0]?.id).toBe("a".repeat(60));
    expectBadConfig(() => validate([sized(61)]));
    for (const length of [61, 128, 129]) {
      const old = sized(length);
      const edited = { ...old, name: "Revised" };
      for (const options of [
        { strict: true, existingJobs: [old] },
        { strict: true, allowHistoricalLongIds: true },
      ]) {
        if (length <= 128) {
          expect(validate([edited], options).jobs[0]).toMatchObject(edited);
        } else {
          expectBadConfig(() => validate([edited], options));
        }
      }
    }
  });

  it("preserves branch-specific jobs and an unchanged legacy regex during an unrelated edit [F04] [FIX-09]", async () => {
    const main = job("daily-main", { extractRegex: "(a|aa)+b" });
    const stable = job("daily-stable", { ref: "stable" });
    const edited = { ...stable, cron: "15 9 * * *" };
    const normalized = validate([main, edited], { strict: true, existingJobs: [main, stable] });
    expect(normalized.jobs.map(j => [j.id, j.ref])).toEqual([["daily-main", "main"], ["daily-stable", "stable"]]);
    expectBadConfig(() => validate([{ ...main, extractRegex: "a{129}" }], { strict: true, existingJobs: [main] }));

    const f = fixture([main, stable]);
    await upsertManagedJob(f.env, edited);
    expect(config(f).jobs).toMatchObject([main, edited]);
  });

  it("round-trips own __proto__ entries and projects only the seven persisted state fields [F20] [FIX-05]", async () => {
    const f = fixture();
    f.kv.store.set("hub:state", '{"firedMap":{"__proto__":1700000000000},"latestRuns":{"__proto__":{"jobId":"__proto__","status":"completed","conclusion":"success","finishedAt":"2026-12-01T00:00:00Z"}},"pausedJobs":[],"activeBatches":[]}');
    const state = await loadHubState(f.env);
    // Keep the supplied firing minute inside the independent 48-hour retention window.
    const saveAt = 1700000000000 + 60_000;
    await saveHubState(f.env, state, saveAt);
    const parsed = JSON.parse(required(f.kv.store.get("hub:state"), STATE)) as HubPersistedState;
    expect(Object.hasOwn(parsed.firedMap, "__proto__")).toBe(true);
    expect(parsed.firedMap["__proto__"]).toBe(1700000000000);
    expect(Object.hasOwn(parsed.latestRuns, "__proto__")).toBe(true);
    expect(parsed.latestRuns["__proto__"]).toEqual({
      jobId: "__proto__", status: "completed", conclusion: "success", finishedAt: "2026-12-01T00:00:00Z",
    });
    expect(Object.keys(parsed).sort()).toEqual(["activeBatches", "firedMap", "latestRuns", "pausedJobs"]);

    Object.assign(state, {
      lastKeepAliveAt: ISO, keepAliveCursor: 3, lastMissingPatAlertAt: ISO, transientNote: "omit",
    });
    await saveHubState(f.env, state, saveAt);
    const complete = f.kv.read<HubPersistedState>(STATE);
    expect(Object.keys(complete).sort()).toEqual([
      "activeBatches", "firedMap", "keepAliveCursor", "lastKeepAliveAt",
      "lastMissingPatAlertAt", "latestRuns", "pausedJobs",
    ]);
    expect(complete.firedMap).toEqual(parsed.firedMap);
    expect(complete.latestRuns).toEqual(parsed.latestRuns);
  });
});

function tracker(item: JobConfig, index: number): JobRunTracker {
  return {
    jobId: item.id, jobName: item.name, repo: item.repo, workflow: item.workflow,
    ref: item.ref ?? "main", dispatchedAt: ISO, status: "running", conclusion: null,
    runId: 700 + index, redeliverCount: 0, retryCount: 0, maxRetries: 1, timeoutMinutes: 75,
  };
}

function batch(batchId: string, items: JobRunTracker[]): ActiveBatch {
  return { batchId, source: "http", label: batchId, createdAt: ISO, items };
}

const neighbor = job("neighbor", { repo: "octocat/neighbor" });

function seedTracked(f: Fixture, affected: JobConfig[]): HubPersistedState {
  const jobs = [neighbor, ...affected];
  const items = jobs.map(tracker);
  const state: HubPersistedState = {
    pausedJobs: jobs.map(j => j.id),
    firedMap: Object.fromEntries(jobs.map((j, i) => [j.id, NOW - i * 60_000])),
    latestRuns: Object.fromEntries(jobs.map((j, i) => [j.id, {
      jobId: j.id, runId: 500 + i, status: "completed", conclusion: "success", finishedAt: ISO,
    }])),
    activeBatches: [
      batch("mixed", items), batch("affected", items.slice(1)), batch("neighbor", items.slice(0, 1)),
    ],
    lastKeepAliveAt: ISO, keepAliveCursor: 2, lastMissingPatAlertAt: ISO,
  };
  f.kv.seed(STATE, state);
  return state;
}

function expectOnlyNeighborState(f: Fixture, before: HubPersistedState): void {
  expect(f.kv.putAttempts.get("hub:state") ?? 0).toBeLessThanOrEqual(1);
  const mixed = before.activeBatches[0]!;
  expect(f.kv.read<HubPersistedState>(STATE)).toEqual({
    ...before,
    pausedJobs: [neighbor.id],
    firedMap: { [neighbor.id]: before.firedMap[neighbor.id] },
    latestRuns: { [neighbor.id]: before.latestRuns[neighbor.id] },
    activeBatches: [{ ...mixed, items: [mixed.items[0]] }, before.activeBatches[2]],
  });
}

describe("W2 managed job writes and state cleanup", () => {
  it("preserves legacy return shapes and reports effective IDs from both result APIs [PR5-D3] [F02]", async () => {
    const f = fixture();
    const a = job("a");
    const b = job("b", { repo: "octocat/b" });
    const first = await upsertManagedJob(f.env, a);
    expect(Object.keys(first).sort()).toEqual(["jobs", "timezone", "title"]);
    expect(first).toEqual(config(f));
    const second = await upsertManagedJobsBatch(f.env, [b]);
    expect(second).toEqual(config(f));
    expect(second.jobs.map(j => j.id)).toEqual(["a", "b"]);

    const single = await upsertManagedJobWithResult(f.env, { ...a, name: "Revised" });
    expect(single).toEqual({ config: config(f), jobIds: ["a"] });
    const many = await upsertManagedJobsBatchWithResult(f.env, [{ ...b, id: "incoming-alias" }]);
    expect(many).toEqual({ config: config(f), jobIds: ["b"] });

    const removed = await removeManagedJob(f.env, "a");
    expect(removed).toEqual({ removed: true, config: config(f) });
    expect(removed.config.jobs.map(j => j.id)).toEqual(["b"]);
    const puts = writes(f, JOBS);
    expect(await removeManagedJob(f.env, "a")).toEqual({ removed: false, config: config(f) });
    expect(writes(f, JOBS)).toBe(puts);
  });

  it("edits the REST target by ID and returns the persisted jobId [PR5-D3] [F02] [F09]", async () => {
    const f = fixture([job("daily", { workflow: "old.yml" }), neighbor]);
    const response = await api(f, "POST", "/api/jobs", job("daily", { workflow: "new.yml" }));
    expect(response).toMatchObject({ status: 200, data: { ok: true, jobId: "daily" } });
    expect(response.data.config).toEqual(config(f));
    expect(config(f).jobs.map(j => [j.id, j.workflow])).toEqual([
      ["daily", "new.yml"], ["neighbor", neighbor.workflow],
    ]);
    expect(config(f).jobs.filter(j => j.id === "daily-2")).toHaveLength(0);
  });

  it("deduplicates discovery by repository case and exact workflow and bounds suffixed IDs [PR5-D5] [PR5-D7] [V7-F07]", async () => {
    const id = "r".repeat(60);
    const original = job(id, { repo: "Octocat/Demo" });
    const f = fixture([original]);
    const inputs = [
      job("alias", { repo: "octocat/demo", name: "Revised" }),
      job(id, { repo: "another/demo" }),
      job("second-alias", { repo: "Another/Demo", name: "Other revised" }),
      job(id, { repo: "octocat/demo", workflow: "Daily.yml" }),
    ];
    const result = await upsertManagedJobsBatchWithResult(f.env, inputs, { mode: "discover" });
    const second = `${id.slice(0, 58)}-2`;
    const third = `${id.slice(0, 58)}-3`;
    expect(result.jobIds).toEqual([id, second, second, third]);
    expect(config(f).jobs.map(j => [j.id, j.name, j.workflow])).toEqual([
      [id, "Revised", "daily.yml"], [second, "Other revised", "daily.yml"], [third, id, "Daily.yml"],
    ]);
    for (const item of result.config.jobs) expect(encoder.encode(item.id).byteLength).toBeLessThanOrEqual(60);
  });

  it("restores multi-branch configuration and historical IDs while cleaning removed and retargeted jobs [PR5-D8] [F11] [V7-F07]", async () => {
    const changed = job("main-report", { ref: "previous" });
    const removed = job("retired", { repo: "octocat/retired" });
    const f = fixture([changed, removed, neighbor]);
    const before = seedTracked(f, [changed, removed]);
    const main = { ...changed, ref: "main" };
    const stable = job("stable-report", { ref: "stable" });
    const historical = job("h".repeat(65), { repo: "octocat/history" });
    const restored = await replaceManagedConfig(f.env, {
      title: "Restored", timezone: "UTC", jobs: [neighbor, main, stable, historical],
    });
    expect(restored).toEqual(config(f));
    expect(restored.jobs).toMatchObject([neighbor, main, stable, historical]);
    expect(restored.jobs.map(j => j.id)).not.toContain(removed.id);
    expectOnlyNeighborState(f, before);
  });

  it("cleans each removed, retargeted, or newly claimed job in at most one state PUT [PR5-D8] [F09] [F11]", async () => {
    for (const change of ["remove", "repo", "workflow", "ref", "create"] as const) {
      const item = job(change === "create" ? "ghost-job" : "daily");
      const f = fixture(change === "create" ? [neighbor] : [neighbor, item]);
      const before = seedTracked(f, [item]);
      if (change === "remove") {
        expect((await removeManagedJob(f.env, item.id)).removed).toBe(true);
        expect(config(f).jobs.map(j => j.id)).toEqual([neighbor.id]);
      } else {
        const updated = { ...item };
        if (change === "repo") updated.repo = "octocat/moved";
        if (change === "workflow") updated.workflow = "new.yml";
        if (change === "ref") updated.ref = "stable";
        const result = await upsertManagedJobWithResult(f.env, updated);
        expect(result.jobIds).toEqual([item.id]);
        expect(config(f).jobs).toMatchObject([neighbor, updated]);
      }
      expectOnlyNeighborState(f, before);
    }
  });

  it("keeps a committed config write successful when the subsequent state PUT fails [PR5-D9]", async () => {
    const old = job("daily", { workflow: "old.yml" });
    const f = fixture([neighbor, old]);
    const before = seedTracked(f, [old]);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    f.kv.failNextPut(STATE, new Error("state write unavailable"));
    const result = await api(f, "POST", "/api/jobs", { ...old, workflow: "new.yml" });
    expect(result).toMatchObject({ status: 200, data: { ok: true, jobId: old.id } });
    expect(config(f).jobs[1]?.workflow).toBe("new.yml");
    expect(f.kv.read<HubPersistedState>(STATE)).toEqual(before);
    expect(f.kv.history.filter(e => e.operation === "put").map(e => e.key)).toEqual([JOBS, STATE]);
    expect(warning.mock.calls).toEqual([[JSON.stringify({ event: "managed_job_state_cleanup_failed" })]]);
  });
});

interface ScanCandidate extends DiscoveredWorkflowCandidate {
  scanToken?: string;
  scanSeq?: number;
  pickSeq?: number;
  customCronTarget?: { token: string; index: number; expiresAtMs: number };
}

type StoredPlan = AiConfigPlan & { planId?: string; planSeq?: number; applied?: boolean; triggerMessageId?: number };
type StoredWizard = Omit<WizardSessionState, "scanCandidates" | "pendingAiPlan"> & {
  scanCandidates?: ScanCandidate[];
  pendingAiPlan?: StoredPlan;
};

function wizard(f: Fixture): StoredWizard {
  return f.kv.read<StoredWizard>(WIZARD);
}

function candidate(name: string): ScanCandidate {
  return {
    repo: `octocat/${name}`, repoPrivate: false, workflowName: `Daily ${name}`,
    workflowFile: "daily.yml", defaultBranch: "main", alreadyManaged: false,
  };
}

const TOKEN = "10203040";

function seedScan(f: Fixture, candidates = [candidate("alpha"), candidate("bravo")]): void {
  f.kv.seed(WIZARD, {
    scanPage: 1,
    scanCandidates: candidates.map((c, i) => i ? c : {
      ...c,
      scanToken: TOKEN,
      scanSeq: 1,
      scanMessageId: 101,
      pickSeq: 0,
      scanExpiresAtMs: NOW + 1_800_000,
    }),
  });
}

function installDiscovery(): void {
  const firstPage = ["alpha", "bravo", ...Array.from({ length: 10 }, (_, i) => `empty-${i + 1}`)];
  const names = [...firstPage, "charlie"];
  const repositories = names.map((name, i) => ({
    id: i + 1, name, full_name: `octocat/${name}`, owner: { login: "octocat" },
    private: false, fork: false, archived: false, disabled: false, default_branch: "main",
    updated_at: ISO, pushed_at: ISO, permissions: { admin: true, push: true, pull: true },
  }));
  net.on("GET", `${GITHUB}/user/repos`, (attempt, url) => {
    expect(attempt.headers.get("authorization")?.split(" ").at(-1)).toBe(PAT);
    const page = Number(url.searchParams.get("page") ?? "1");
    expect([1, 2]).toContain(page);
    const next = new URL(url);
    next.searchParams.set("page", "2");
    return Response.json(page === 1 ? repositories.slice(0, 12) : repositories.slice(12), {
      headers: page === 1 ? { Link: `<${next.href}>; rel="next"` } : {},
    });
  }, queryKeys("page", "per_page", "sort", "direction", "type", "affiliation", "visibility"));
  net.on("GET", `${GITHUB}/user`, () => Response.json({ id: 1, login: "octocat" }));

  for (const [i, repo] of repositories.entries()) {
    const path = ".github/workflows/daily.yml";
    const workflows = repo.name.startsWith("empty-") ? [] : [{
      id: i + 101, name: `Daily ${repo.name}`, path, state: "active",
    }];
    const root = `${GITHUB}/repos/${repo.full_name}`;
    net.on("GET", `${root}/actions/workflows`, () =>
      Response.json({ total_count: workflows.length, workflows }), queryKeys("page", "per_page"));
    const rawUrl = `https://raw.githubusercontent.com/${repo.full_name}/main/${path}`;
    net.on("GET", `${root}/contents/.github/workflows`, () =>
      Response.json(workflows.map(w => ({ name: "daily.yml", type: "file", path: w.path, download_url: rawUrl }))),
    queryKeys("ref"));
    if (workflows.length) {
      const yaml = `name: Daily ${repo.name}\non:\n  workflow_dispatch:\n  schedule:\n    - cron: '30 8 * * *'\n`;
      net.on("GET", `${root}/contents/${path}`, attempt =>
        attempt.headers.get("accept")?.includes("raw")
          ? new Response(yaml)
          : Response.json({ name: "daily.yml", path, type: "file", encoding: "base64", content: btoa(yaml) }),
      queryKeys("ref"));
      net.on("GET", rawUrl, () => new Response(yaml));
    }
  }
}

interface BotBody {
  chat_id?: string | number;
  message_id?: number;
  callback_query_id?: string;
  text?: string;
  show_alert?: boolean;
  reply_markup?: TelegramInlineKeyboardMarkup;
}

interface BotCall {
  action: string;
  body: BotBody;
}

function installTelegram(): void {
  for (const action of ["sendMessage", "editMessageText", "answerCallbackQuery"]) {
    net.on("POST", `${BOT}/${action}`, attempt => {
      const body = jsonBody<BotBody>(attempt);
      if (action === "answerCallbackQuery") {
        expect(body.callback_query_id).toEqual(expect.any(String));
        return Response.json({ ok: true, result: true });
      }
      expect(String(body.chat_id)).toBe(String(OWNER));
      return Response.json({
        ok: true,
        result: { message_id: body.message_id ?? 7000, chat: { id: OWNER }, text: body.text },
      });
    });
  }
}

function botFixture(jobs: JobConfig[] = []): Fixture {
  const f = fixture(jobs);
  Object.assign(f.env, { TG_CHAT_ID: String(OWNER), TG_BOT_TOKEN: BOT_TOKEN, TG_WEBHOOK_SECRET: WEBHOOK });
  return f;
}

function buttons(body: BotBody) {
  return body.reply_markup?.inline_keyboard.flat() ?? [];
}

function telegramCalls(start: number): BotCall[] {
  const calls = net.attempts.slice(start).filter(a => a.url.startsWith(`${BOT}/`)).map(a => ({
    action: a.url.slice(BOT.length + 1), body: jsonBody<BotBody>(a),
  }));
  for (const call of calls) {
    for (const button of buttons(call.body)) {
      if (button.callback_data !== undefined) {
        expect(encoder.encode(button.callback_data).byteLength, button.text).toBeLessThanOrEqual(64);
      }
    }
  }
  return calls;
}

async function telegramUpdate(f: Fixture, update: object): Promise<BotCall[]> {
  const start = net.attempts.length;
  const res = await request(f, "/telegram/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": WEBHOOK },
    body: JSON.stringify({ update_id: ++updateId, ...update }),
  });
  expect(res.ok).toBe(true);
  return telegramCalls(start);
}

function chat(type: string | null) {
  return { id: OWNER, ...(type === null ? {} : { type }) };
}

function click(f: Fixture, data: string, messageId = 101, type: string | null = "private") {
  return telegramUpdate(f, { callback_query: {
    id: `callback-${updateId + 1}`, data, from: { id: OWNER },
    message: { message_id: messageId, chat: chat(type) },
  } });
}

function say(f: Fixture, text: string, type: string | null = "private") {
  return telegramUpdate(f, { message: {
    message_id: updateId + 1, text, chat: chat(type), from: { id: OWNER },
    ...(text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } : {}),
  } });
}

function panel(calls: BotCall[]): BotBody {
  return required(calls.filter(c => c.action === "editMessageText" || c.action === "sendMessage").at(-1), "Telegram panel").body;
}

function callbackButton(body: BotBody, data: string): string {
  return required(buttons(body).find(b => b.callback_data === data)?.callback_data, `rendered ${data} button`);
}

function batchAllButton(body: BotBody, token: string): string {
  const pattern = new RegExp(`^wiz:batchall:${token}:[0-9a-f]{8}:${CRON.replaceAll("*", "\\*")}$`);
  return required(buttons(body).find(b => pattern.test(b.callback_data ?? ""))?.callback_data, "08:30 batch button");
}

function expectRetry(calls: BotCall[]): void {
  const body = panel(calls);
  expect(body.text).toEqual(expect.any(String));
  expect(callbackButton(body, "wiz:scan")).toBe("wiz:scan");
}

function expectPlanAlert(calls: BotCall[]): void {
  const answer = required(calls.find(c => c.action === "answerCallbackQuery"), "callback answer");
  expect(answer.body.show_alert).toBe(true);
  expect(answer.body.text).toMatch(/已过期.*重新预览/);

  const edit = required(calls.filter(c => c.action === "editMessageText").at(-1), "edited recovery panel");
  expect(edit.body.text).toMatch(/已失效[\s\S]*重新发送指令生成预览/);
  callbackButton(edit.body, "wiz:ai_retry");
}

function expectHomeLink(body: BotBody, type: string | null): void {
  expect(buttons(body).length).toBeGreaterThan(0);
  const urls = buttons(body).flatMap(b => b.url ? [new URL(b.url)] : []);
  if (type === "private") {
    expect(urls.some(url => url.origin === ORIGIN && url.hash === `#key=${ADMIN}`)).toBe(true);
  } else {
    expect(JSON.stringify(body)).not.toContain("#key=");
    expect(JSON.stringify(body)).not.toContain(ADMIN);
  }
}

function plan(summary: string, jobId = "daily", jobName = "日常巡检"): AiConfigPlan {
  return {
    engine: "builtin-nlp", summary, createdAtMs: NOW,
    actions: [{ type: "pause_job", jobId, jobName }],
  };
}

const daily = job("daily", { name: "日常巡检" });
const archive = job("archive", { name: "例行归档", repo: "octocat/archive" });

async function preview(f: Fixture, item: JobConfig): Promise<string> {
  const card = panel(await say(f, `暂停${item.name}`));
  const pending = required(wizard(f).pendingAiPlan, "saved AI preview");
  const id = required(pending.planId, "planId");
  expect(id.length).toBeGreaterThan(0);
  expect(pending.actions).toContainEqual(expect.objectContaining({ type: "pause_job", jobId: item.id }));
  callbackButton(card, `ai:apply:${id}`);
  callbackButton(card, `ai:cancel:${id}`);
  return id;
}

describe("W3 Telegram wizard and callbacks", () => {
  beforeEach(installTelegram);

  it("renders a 64-byte run button and gives a text command for long historical IDs [F07] [V7-F01]", async () => {
    const candidates = [candidate("alpha"), candidate("bravo"), candidate("charlie")];
    const ids = ["a".repeat(60), "b".repeat(61), "c".repeat(65)];
    const f = botFixture(candidates.map((c, i) => job(ids[i]!, { repo: c.repo })));
    seedScan(f, candidates);
    for (const [index, id] of ids.entries()) {
      const choices = panel(await click(f, `wiz:pick:${TOKEN}:${index}`));
      const save = callbackButton(choices, `wiz:addcron:${TOKEN}:${index}:${CRON}`);
      const result = panel(await click(f, save));
      expect(config(f).jobs.find(j => j.repo === candidates[index]!.repo)?.id).toBe(id);
      const data = `run:${id}`;
      expect(encoder.encode(data).byteLength).toBe([64, 65, 69][index]);
      if (index === 0) {
        callbackButton(result, data);
      } else {
        expect(buttons(result).map(b => b.callback_data)).not.toContain(data);
        const visible = [result.text, ...buttons(result).map(b => b.text)].join("\n");
        expect(visible).toContain("/run");
        expect(visible).toContain(id);
      }
    }
  });

  it("measures outbound callback data in UTF-8 bytes [F07]", async () => {
    const f = botFixture();
    const fits = `run:${"界".repeat(20)}`;
    const over = `${fits}a`;
    expect([fits, over].map(s => encoder.encode(s).byteLength)).toEqual([64, 65]);
    const start = net.attempts.length;
    await sendTelegramHtml(f.env, "Choose a report", String(OWNER), {
      inline_keyboard: [[{ text: "First report", callback_data: fits }, { text: "Second report", callback_data: over }]],
    });
    const sent = panel(telegramCalls(start));
    callbackButton(sent, fits);
    expect(buttons(sent).map(b => b.callback_data)).not.toContain(over);
  });

  it("scans, paginates, rejects a prior token, imports, and edits the selected schedules [PR5-D6] [V7-F08]", async () => {
    installDiscovery();
    const f = botFixture();
    const first = panel(await click(f, "wiz:scan"));
    const oldToken = required(wizard(f).scanCandidates?.[0]?.scanToken, "first scan token");
    const oldNext = callbackButton(first, `wiz:scan:2:${oldToken}`);
    const oldChoices = panel(await click(f, callbackButton(first, `wiz:pick:${oldToken}:0`)));
    const oldPage = callbackButton(oldChoices, `wiz:page:${oldToken}:1`);

    const oldSecond = panel(await click(f, oldNext));
    callbackButton(oldSecond, `wiz:pick:${oldToken}:2`);
    expect(wizard(f).scanCandidates?.[0]).toMatchObject({ scanToken: oldToken, scanSeq: 1 });
    expect(wizard(f).scanCandidates?.map(c => c.repo)).toEqual(["octocat/alpha", "octocat/bravo", "octocat/charlie"]);

    const fresh = panel(await click(f, "wiz:scan"));
    const token = required(wizard(f).scanCandidates?.[0]?.scanToken, "fresh scan token");
    expect(token).not.toBe(oldToken);
    expect(wizard(f).scanCandidates?.[0]?.scanSeq).toBe(2);
    const next = callbackButton(fresh, `wiz:scan:2:${token}`);

    const before = mutationSnapshot(f);
    for (const data of [oldNext, oldPage, "wiz:scan:2"]) {
      const start = net.attempts.length;
      expectRetry(await click(f, data));
      expect(net.attempts.slice(start).filter(a => !a.url.startsWith(`${BOT}/`))).toEqual([]);
      expect(mutationSnapshot(f)).toEqual(before);
    }
    const second = panel(await click(f, next));
    const details = panel(await click(f, callbackButton(second, `wiz:pick:${token}:2`)));
    const page = panel(await click(f, callbackButton(details, `wiz:page:${token}:2`)));
    expect(wizard(f).scanCandidates?.[0]).toMatchObject({ scanToken: token, scanSeq: 2 });

    const beforeStaleBatch = mutationSnapshot(f);
    expectRetry(await click(f, `wiz:batchall:${token}:00000000:${CRON}`));
    expect(mutationSnapshot(f)).toEqual(beforeStaleBatch);

    const imported = panel(await click(f, batchAllButton(page, token)));
    expect(imported.text).toContain("批量纳管完成");
    expect(config(f).jobs.map(j => [j.repo, j.cron])).toEqual([
      ["octocat/alpha", CRON], ["octocat/bravo", CRON], ["octocat/charlie", CRON],
    ]);

    const alpha = panel(await click(f, `wiz:pick:${token}:0`));
    await click(f, callbackButton(alpha, `wiz:addcron:${token}:0:30 7 * * *`));
    const bravo = panel(await click(f, `wiz:pick:${token}:1`));
    await click(f, callbackButton(bravo, `wiz:custom_cron:${token}:1`));
    expect(wizard(f).step).toBe("awaiting_custom_cron");
    expect(panel(await say(f, "45 9 * * *")).text).toContain("45 9 * * *");
    expect(config(f).jobs.map(j => [j.repo, j.cron])).toEqual([
      ["octocat/alpha", "30 7 * * *"], ["octocat/bravo", "45 9 * * *"], ["octocat/charlie", CRON],
    ]);
  });

  it("saves the repository on the clicked message after another message picks a different index [PR5-D6]", async () => {
    const f = botFixture();
    seedScan(f);
    const first = panel(await click(f, `wiz:pick:${TOKEN}:0`, 101));
    const saveFirst = callbackButton(first, `wiz:addcron:${TOKEN}:0:${CRON}`);
    const second = panel(await click(f, `wiz:pick:${TOKEN}:1`, 202));
    callbackButton(second, `wiz:addcron:${TOKEN}:1:${CRON}`);
    expect(wizard(f).selectedCandidate?.repo).toBe("octocat/bravo");
    const saved = panel(await click(f, saveFirst, 101));
    expect(saved.text).toContain("octocat/alpha");
    expect(config(f).jobs.map(j => [j.repo, j.cron])).toEqual([["octocat/alpha", CRON]]);
  });

  it("retries invalid custom cron input and saves a valid five-field schedule at its captured index [V7-F08]", async () => {
    const f = botFixture();
    seedScan(f);
    const choices = panel(await click(f, `wiz:pick:${TOKEN}:1`));
    await click(f, callbackButton(choices, `wiz:custom_cron:${TOKEN}:1`));
    for (const bad of ["*/4 * * * *", "0 30 8 * * *"]) {
      const response = panel(await say(f, bad));
      expect(response.text).toMatch(/❌/);
      callbackButton(response, "wiz:cancel");
      expect(wizard(f).step).toBe("awaiting_custom_cron");
      expect(writes(f, JOBS)).toBe(0);
    }
    await say(f, "*/5 * * * *");
    expect(config(f).jobs.map(j => [j.repo, j.cron])).toEqual([["octocat/bravo", "*/5 * * * *"]]);
    expect(wizard(f).step).toBeUndefined();
  });

  it("keeps nested IDs through the frozen expiry projection and rejects the expired text step [FIX-08]", async () => {
    const f = botFixture();
    seedScan(f);
    await click(f, `wiz:custom_cron:${TOKEN}:1`);
    f.kv.seed(WIZARD, {
      ...wizard(f),
      expiresAtMs: Date.now() - 1000,
      pendingAiPlan: { ...plan("Pending review"), planId: "plan-one", planSeq: 1 },
    });
    const projected = await loadWizardSession(f.env) as StoredWizard;
    expect(projected.step).toBeUndefined();
    expect(projected.selectedCandidate).toBeUndefined();
    expect(projected.pendingAiPlan?.planId).toBe("plan-one");
    expect(projected.scanCandidates?.[0]?.scanToken).toBe(TOKEN);
    expectRetry(await say(f, "45 8 * * *"));
    expect(config(f).jobs).toEqual([]);
    expect(writes(f, JOBS)).toBe(0);
    expect(wizard(f).pendingAiPlan?.planId).toBe("plan-one");
  });

  it("rescans during custom input with at most one wizard PUT and rejects the prior follow-up [V7-F04] [FIX-08]", async () => {
    installDiscovery();
    const f = botFixture();
    seedScan(f);
    await click(f, `wiz:custom_cron:${TOKEN}:0`);
    expect(wizard(f).step).toBe("awaiting_custom_cron");
    const puts = writes(f, WIZARD);
    const scanned = panel(await click(f, "wiz:scan"));
    const token = required(wizard(f).scanCandidates?.[0]?.scanToken, "replacement token");
    expect(token).not.toBe(TOKEN);
    callbackButton(scanned, `wiz:pick:${token}:0`);
    expect((f.kv.putAttempts.get("hub:wizard") ?? 0) - puts).toBeLessThanOrEqual(1);
    expect(wizard(f).step).toBeUndefined();
    expectRetry(await say(f, "45 8 * * *"));
    expect(config(f).jobs).toEqual([]);
    expect(writes(f, JOBS)).toBe(0);
  });

  it("accepts first-scan legacy buttons and rejects stale scans and ambiguous legacy saves [PR5-D6] [V7-F08]", async () => {
    const candidates = [candidate("alpha"), candidate("bravo")];
    const historical = botFixture();
    historical.kv.seed(WIZARD, { scanCandidates: candidates });
    const historicalState = mutationSnapshot(historical);
    expectRetry(await click(historical, "wiz:pick:1"));
    expect(mutationSnapshot(historical)).toEqual(historicalState);

    const f = botFixture();
    seedScan(f, candidates);
    const choices = panel(await click(f, "wiz:pick:1"));
    expect(choices.text).toContain("octocat/bravo");
    await click(f, "wiz:addcron:0 10 * * *");
    expect(config(f).jobs.map(j => [j.repo, j.cron])).toEqual([["octocat/bravo", "0 10 * * *"]]);
    await click(f, `wiz:batchall:${CRON}`);
    expect(config(f).jobs.map(j => [j.repo, j.cron])).toEqual([
      ["octocat/bravo", "0 10 * * *"], ["octocat/alpha", CRON],
    ]);

    const stale = botFixture();
    stale.kv.seed(WIZARD, {
      scanCandidates: [{
        ...candidates[0]!,
        scanToken: TOKEN,
        scanSeq: 2,
        scanExpiresAtMs: NOW + 1_800_000,
        pickSeq: 1,
        pickLegacy: true,
      }, candidates[1]],
      selectedCandidate: candidates[0],
    });
    const before = mutationSnapshot(stale);
    for (const data of [`wiz:batchall:${CRON}`, "wiz:pick:1", `wiz:addcron:${CRON}`]) {
      expectRetry(await click(stale, data));
      expect(mutationSnapshot(stale)).toEqual(before);
    }

    const tagged = botFixture();
    seedScan(tagged, candidates);
    await click(tagged, `wiz:pick:${TOKEN}:0`, 101);
    const onePick = mutationSnapshot(tagged);
    expectRetry(await click(tagged, `wiz:addcron:${CRON}`, 101));
    expect(mutationSnapshot(tagged)).toEqual(onePick);

    await click(tagged, `wiz:pick:${TOKEN}:1`, 202);
    expect(wizard(tagged).scanCandidates?.[0]).toMatchObject({ scanSeq: 1, pickSeq: 2 });
    const twoPicks = mutationSnapshot(tagged);
    expectRetry(await click(tagged, `wiz:addcron:${CRON}`, 101));
    expect(mutationSnapshot(tagged)).toEqual(twoPicks);
  });

  it("offers a retry panel after discovery throws [PR2-D10]", async () => {
    const f = botFixture();
    const discovery = vi.spyOn(github, "discoverUserWorkflows").mockRejectedValueOnce(new Error("discovery unavailable"));
    const calls = await click(f, "wiz:scan");
    expect(discovery).toHaveBeenCalledTimes(1);
    expectRetry(calls);
    expect(panel(calls).text).toContain("扫描失败");
    expect(writes(f, JOBS)).toBe(0);
    expect(writes(f, WIZARD)).toBe(0);
  });

  it("propagates private, group, unknown and missing chat types through commands and callbacks [PR1-M2]", async () => {
    const f = botFixture([daily]);
    for (const type of ["private", "group", "unknown", null]) {
      expectHomeLink(panel(await say(f, "/panel", type)), type);
      expectHomeLink(panel(await click(f, "panel:home", 101, type)), type);
    }
  });

  it("renders correlated AI buttons and preserves a newer plan on stale and untagged actions [FIX-07] [PR1-C1]", async () => {
    const f = botFixture([daily, archive]);
    const first = await preview(f, daily);
    const second = await preview(f, archive);
    expect(second).not.toBe(first);
    expect(wizard(f).pendingAiPlan).toMatchObject({ planId: second, planSeq: 2, applied: false });
    const before = mutationSnapshot(f);
    for (const data of [`ai:apply:${first}`, `ai:cancel:${first}`, "ai:apply", "ai:cancel"]) {
      expectPlanAlert(await click(f, data));
      expect(mutationSnapshot(f)).toEqual(before);
    }
    await click(f, `ai:cancel:${second}`);
    expect(wizard(f).pendingAiPlan).toMatchObject({ actions: [], applied: true, canceled: true, planSeq: 2 });
    expect((await loadHubState(f.env)).pausedJobs).toEqual([]);
  });

  it("applies once, preserves private links on idempotent replies and rejects bare applied cards [FIX-07] [PR1-C1] [PR1-M2]", async () => {
    const f = botFixture([daily]);
    const id = await preview(f, daily);
    expect(wizard(f).pendingAiPlan?.planSeq).toBe(1);
    const applied = panel(await click(f, `ai:apply:${id}`));
    expect(applied.text).toContain("已生效");
    expect((await loadHubState(f.env)).pausedJobs).toContain(daily.id);
    expect(wizard(f).pendingAiPlan).toMatchObject({ planId: id, applied: true });
    const before = mutationSnapshot(f);
    for (const type of ["private", "group", "unknown", null]) {
      const repeated = panel(await click(f, `ai:apply:${id}`, 101, type));
      expect(repeated.text).toContain("已应用");
      expectHomeLink(repeated, type);
      expect(mutationSnapshot(f)).toEqual(before);
    }
    for (const data of ["ai:apply", "ai:cancel"]) {
      expectPlanAlert(await click(f, data));
      expect(mutationSnapshot(f)).toEqual(before);
    }
  });

  it("allows bare apply once from a reply to the first plan and requires a plan ID for cancel [COMPAT-FROZEN] [PR1-C1]", async () => {
    const apply = botFixture([daily]);
    await preview(apply, daily);
    const triggerMessageId = required(wizard(apply).pendingAiPlan?.triggerMessageId, "trigger message ID");
    for (const messageId of [101, triggerMessageId]) {
      expectPlanAlert(await click(apply, "ai:apply", messageId));
      expect((await loadHubState(apply.env)).pausedJobs).toEqual([]);
    }
    expect(wizard(apply).pendingAiPlan?.applied).toBe(false);
    expect(panel(await click(apply, "ai:apply", 9999)).text).toContain("已生效");
    expect((await loadHubState(apply.env)).pausedJobs).toEqual([daily.id]);
    expect(wizard(apply).pendingAiPlan?.applied).toBe(true);
    const afterApply = mutationSnapshot(apply);
    expectPlanAlert(await click(apply, "ai:apply", 9999));
    expect(mutationSnapshot(apply)).toEqual(afterApply);

    const cancel = botFixture([daily]);
    const cancelId = await preview(cancel, daily);
    const pending = required(wizard(cancel).pendingAiPlan, "first pending plan");
    expectPlanAlert(await click(cancel, "ai:cancel", 9999));
    expect(wizard(cancel).pendingAiPlan).toEqual(pending);

    await click(cancel, `ai:cancel:${cancelId}`);
    expect(wizard(cancel).pendingAiPlan).toMatchObject({ actions: [], applied: true, canceled: true, planSeq: 1 });
    expect((await loadHubState(cancel.env)).pausedJobs).toEqual([]);

    const replacement = await preview(cancel, daily);
    expect(wizard(cancel).pendingAiPlan).toMatchObject({ planId: replacement, planSeq: 2, applied: false });
    const afterReplacement = mutationSnapshot(cancel);
    for (const data of ["ai:apply", "ai:cancel"]) {
      expectPlanAlert(await click(cancel, data));
      expect(mutationSnapshot(cancel)).toEqual(afterReplacement);
    }

    const expired = botFixture([daily]);
    const id = await preview(expired, daily);
    vi.setSystemTime(NOW + 30 * 60_000 + 1);
    const before = mutationSnapshot(expired);
    for (const data of [`ai:apply:${id}`, `ai:cancel:${id}`, "ai:apply", "ai:cancel"]) {
      expectPlanAlert(await click(expired, data));
      expect(mutationSnapshot(expired)).toEqual(before);
    }
  });
});
function statusError(status: number): Error & { status: number } {
  return Object.assign(new Error(`service status ${status}`), { status });
}

function errorEvents(calls: readonly (readonly unknown[])[]) {
  return calls.map(args => JSON.parse(String(args[0])) as { event: string; path: string; error: string });
}

const runQuery = queryKeys("page", "per_page", "branch", "event", "status", "created", "exclude_pull_requests");

describe("W4 management HTTP routes", () => {
  it("maps planning status 400 and preserves generic server errors [PR1-M1] [F06]", async () => {
    const f = fixture([daily]);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const path = "/api/ai/plan";
    const payload = { prompt: `暂停${daily.name}` };
    const valid = await api<{ plan: AiConfigPlan }>(f, "POST", path, payload);
    expect(valid.status).toBe(200);
    expect(valid.data.plan.actions).toContainEqual(expect.objectContaining({ type: "pause_job", jobId: daily.id }));

    for (const fault of [statusError(400), statusError(503), new Error("config read unavailable")]) {
      const reads = f.kv.getAttempts.get(JOBS) ?? 0;
      f.kv.failNext("get", JOBS, fault);
      const response = await api(f, "POST", path, payload);
      expect(f.kv.getAttempts.get(JOBS)).toBeGreaterThan(reads);
      if ("status" in fault && fault.status === 400) {
        expect(response).toEqual({ status: 400, data: { error: fault.message } });
      } else {
        expect(response).toEqual({ status: 500, data: { error: "Internal server error" } });
      }
    }
    expect(errorEvents(errors.mock.calls)).toEqual([
      { event: "unhandled_fetch_error", path, error: "service status 503" },
      { event: "unhandled_fetch_error", path, error: "config read unavailable" },
    ]);
  });

  it("requires an actions array and exposes only apply statuses 400 and 409 [PR1-M1] [F06] [F12]", async () => {
    const f = fixture([daily]);
    const path = "/api/ai/apply";
    const apply = vi.spyOn(aiConfig, "applyAiConfigPlan");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const malformed of [{}, { actions: null }, { actions: "pause" }, { actions: { length: 1 } }]) {
      const response = await api(f, "POST", path, { plan: malformed });
      expect(response.status).toBe(400);
      expect(response.data.error).toMatch(/actions.*array/i);
    }
    expect(apply).toHaveBeenCalledTimes(0);
    const payload = { plan: plan("Pause report") };
    const faults = [
      [statusError(400), 400], [statusError(409), 409], [statusError(429), 500],
      [statusError(503), 500], [new Error("storage unavailable"), 500],
    ] as const;
    for (const [fault, expected] of faults) {
      apply.mockRejectedValueOnce(fault);
      const response = await api(f, "POST", path, payload);
      expect(response).toEqual({
        status: expected, data: { error: expected === 500 ? "Internal server error" : fault.message },
      });
    }
    expect(apply).toHaveBeenCalledTimes(faults.length);
    expect(errorEvents(errors.mock.calls)).toEqual(faults.slice(2).map(([error]) => ({
      event: "unhandled_fetch_error", path, error: error.message,
    })));
  });

  it("returns 500 on primary KV failures and commits successfully on retry [PR5-M1] [F06] [F12]", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const added = job("daily", { repo: "another/demo" });
    const operations = [
      { method: "POST", path: "/api/jobs", key: JOBS, payload: { ...daily, workflow: "new.yml" } },
      { method: "POST", path: "/api/jobs/batch", key: JOBS, payload: { jobs: [added] } },
      { method: "DELETE", path: "/api/jobs?jobId=daily", key: JOBS, payload: undefined },
      { method: "POST", path: "/api/toggle", key: STATE, payload: { jobId: "daily" } },
    ];
    for (const op of operations) {
      const f = fixture([daily]);
      const before = [f.kv.store.get(JOBS), f.kv.store.get(STATE)];
      f.kv.failNextPut(op.key, new Error("primary write unavailable"));
      const failed = await api(f, op.method, op.path, op.payload);
      expect(failed).toEqual({ status: 500, data: { error: "Internal server error" } });
      expect(writes(f, op.key)).toBe(1);
      expect([f.kv.store.get(JOBS), f.kv.store.get(STATE)]).toEqual(before);

      const retry = await api(f, op.method, op.path, op.payload);
      expect(retry).toMatchObject({ status: 200, data: { ok: true } });
      if (op.method === "DELETE") {
        expect(config(f).jobs).toEqual([]);
      } else if (op.path === "/api/jobs") {
        expect(retry.data.jobId).toBe("daily");
        expect(config(f).jobs[0]?.workflow).toBe("new.yml");
      } else if (op.path === "/api/jobs/batch") {
        expect(retry.data.importedIds).toEqual(["daily-2"]);
        expect(retry.data.importedCount).toBe(1);
        expect(config(f).jobs[1]).toMatchObject({ id: "daily-2", repo: added.repo });
      } else {
        expect(retry.data.paused).toBe(true);
        expect((await loadHubState(f.env)).pausedJobs).toEqual(["daily"]);
      }
    }
    expect(errorEvents(errors.mock.calls)).toEqual(operations.map(op => ({
      event: "unhandled_fetch_error", path: new URL(op.path, ORIGIN).pathname, error: "primary write unavailable",
    })));
  });

  it("rejects unknown batch modes and restores a 65-byte ID across two branches of one workflow", async () => {
    const f = fixture([]);
    const path = "/api/jobs/batch";
    const main = job("daily", { repo: "octocat/demo", ref: "main" });
    const release = { ...main, id: `${"r".repeat(63)}-2`, ref: "release" };

    const invalid = await api(f, "POST", path, { mode: "unknown", jobs: [main] });
    expect(invalid.status).toBe(400);

    const restored = await api(f, "POST", path, { mode: "restore", jobs: [main, release] });
    expect(restored.status).toBe(200);
    expect(restored.data.importedIds).toEqual([main.id, release.id]);
    expect(config(f).jobs).toMatchObject([
      { id: main.id, ref: "main" },
      { id: release.id, ref: "release" },
    ]);
  });

  it("returns 502 when repository discovery throws [PR2-D10]", async () => {
    const f = fixture([job("daily", { repo: "Octocat/Demo" })]);
    const discovery = vi.spyOn(github, "discoverUserWorkflows").mockRejectedValueOnce(new Error("discovery unavailable"));
    const result = await api(f, "GET", "/api/discover?page=2&perPage=12");
    expect(result).toEqual({ status: 502, data: { ok: false, error: "discovery unavailable" } });
    expect(discovery).toHaveBeenCalledWith({
      pat: PAT, page: 2, perPage: 12, managedKeys: new Set(["Octocat/Demo#daily.yml", "octocat/demo#daily.yml"]),
    });
  });

  it("dispatches with the real scheduler and derives four buckets from legacy batch items [PR1-M1] [V7-F01]", async () => {
    const f = fixture([job("daily", { keepAlive: false, ref: "stable" })]);
    const workflow = `${GITHUB}/repos/octocat/demo/actions/workflows/daily.yml`;
    net.on("GET", workflow, () => Response.json({
      id: 17, name: "Daily", path: ".github/workflows/daily.yml", state: "active",
    }));
    net.on("GET", `${workflow}/runs`, () => Response.json({ total_count: 0, workflow_runs: [] }), runQuery);
    net.on("POST", `${workflow}/dispatches`, () => new Response(null, { status: 204 }));
    const response = await api(f, "POST", "/api/trigger", { jobId: "daily", inputs: { report: "short" } });
    expect(response).toMatchObject({ status: 200, data: {
      ok: true, accepted: 1, indeterminate: 0, failed: 0, unattempted: 0, deferred: 0,
      batch: { items: [expect.objectContaining({ jobId: "daily", status: "dispatched" })] },
    } });
    const dispatches = net.calls("POST", `${workflow}/dispatches`);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]!.headers.get("authorization")?.split(" ").at(-1)).toBe(PAT);
    expect(jsonBody(dispatches[0]!)).toMatchObject({ ref: "stable", inputs: { report: "short" } });
    expect((await loadHubState(f.env)).activeBatches.flatMap(b => b.items).map(i => i.jobId)).toContain("daily");

    const statuses = [
      "dispatched", "running", "completed", "indeterminate", "dispatch_indeterminate",
      "dispatch_failed", "failed", "unattempted", "deferred",
    ];
    expect(readManualBatchCounts({ batch: { items: statuses.map(status => ({ status })) } })).toEqual({
      accepted: 3, indeterminate: 2, failed: 2, unattempted: 2, deferred: 2,
    });
  });

  it("preserves explicit extended trigger counts including work left unattempted [PR1-M1] [V7-F08]", async () => {
    const jobs = Array.from({ length: 5 }, (_, i) => job(`report-${i}`, { repo: `octocat/report-${i}` }));
    const f = fixture(jobs);
    const extended = {
      ok: false, error: "Partial dispatch", batch: batch("partial", [tracker(jobs[0]!, 0)]),
      accepted: 1, indeterminate: 1, failed: 1, unattempted: 2,
    };
    const trigger = vi.spyOn(scheduler, "triggerManualBatch").mockResolvedValueOnce(
      extended as Awaited<ReturnType<typeof scheduler.triggerManualBatch>>,
    );
    const response = await api(f, "POST", "/api/trigger", {});
    expect(response).toMatchObject({ status: 502, data: {
      ok: false, accepted: 1, indeterminate: 1, failed: 1, unattempted: 2, deferred: 2,
    } });
    expect(response.data.deferred).toBe(response.data.unattempted);
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(trigger.mock.calls[0]?.[0]).toMatchObject({ source: "http", subrequestLimit: 40 });
    expect(trigger.mock.calls[0]?.[0].jobs.map(j => j.id)).toEqual(jobs.map(j => j.id));
  });

  it("prefers the cached job run and declines to attribute the other branch's latest run [F11] [F19]", async () => {
    const main = job("daily-main");
    const stable = job("daily-stable", { ref: "stable" });
    const f = fixture([main, stable]);
    const root = `${GITHUB}/repos/octocat/demo/actions`;
    const latest = `${root}/workflows/daily.yml/runs`;
    const runUrl = (id: number) => `https://github.com/octocat/demo/actions/runs/${id}`;
    const summary = (jobId: string, runId: number, ref: JobConfig["ref"]) => ({
      jobId, runId, htmlUrl: runUrl(runId), status: "completed", conclusion: "success", finishedAt: ISO,
      targetKey: JSON.stringify([main.repo.toLowerCase(), main.workflow, ref]),
    });
    const mainRun = 301;
    const stableRun = 302;
    f.kv.seed(STATE, {
      firedMap: {}, pausedJobs: [], activeBatches: [],
      latestRuns: {
        [main.id]: summary(main.id, mainRun, main.ref),
        [stable.id]: summary(stable.id, stableRun, stable.ref),
      },
    });
    net.on("GET", latest, () => Response.json({ total_count: 1, workflow_runs: [{
      id: stableRun, head_branch: "stable", status: "completed", conclusion: "success",
      event: "workflow_dispatch", html_url: runUrl(stableRun), created_at: ISO, updated_at: ISO,
    }] }), runQuery);
    net.on("GET", `${root}/runs/${mainRun}/jobs`, () => Response.json({ total_count: 1, jobs: [{
      id: 401, name: "Report", status: "completed", conclusion: "success",
      started_at: ISO, completed_at: ISO, steps: [],
    }] }), queryKeys("filter", "page", "per_page"));
    net.on("GET", `${root}/jobs/401/logs`, () => new Response(`${ISO} Daily report complete\n`));

    const cached = await api(f, "GET", "/api/logs?jobId=daily-main");
    expect(cached).toMatchObject({ status: 200, data: {
      ok: true, runId: mainRun, htmlUrl: runUrl(mainRun), status: "completed", conclusion: "success",
    } });
    expect(net.calls("GET", latest)).toHaveLength(0);
    expect(net.calls("GET", `${root}/runs/${mainRun}/jobs`).length).toBeGreaterThan(0);

    const state = await loadHubState(f.env);
    delete state.latestRuns[main.id];
    f.kv.seed(STATE, state);
    const start = net.attempts.length;
    const uncached = await api(f, "GET", "/api/logs?jobId=daily-main");
    expect(uncached).toMatchObject({ status: 200, data: { ok: true, runId: null, log: "" } });
    expect(uncached.data.note).toMatch(/其他分支/);
    expect(net.attempts.slice(start).map(a => new URL(a.url).pathname)).toEqual([new URL(latest).pathname]);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

class DomElement {
  value = "";
  textContent = "";
  innerText = "";
  style = { display: "" };
  private html = "";
  private readonly classes = new Set<string>();
  private readonly renderObservers: Array<() => void> = [];
  readonly classList = {
    add: (name: string) => this.classes.add(name),
    remove: (name: string) => this.classes.delete(name),
    contains: (name: string) => this.classes.has(name),
    toggle: (name: string, force?: boolean) => {
      const enable = force ?? !this.classes.has(name);
      if (enable) this.classes.add(name);
      else this.classes.delete(name);
      return enable;
    },
  };

  addEventListener(_event: string, _listener: unknown): void {}

  get innerHTML(): string {
    return this.html;
  }

  set innerHTML(value: string) {
    this.html = value;
    for (const done of this.renderObservers.splice(0)) done();
  }

  nextRender(): Promise<void> {
    return new Promise(resolve => this.renderObservers.push(resolve));
  }
}

async function browser(jobs: JobConfig[] = []) {
  const vmModName: string = "node:vm";
  const vm = (await import(vmModName)) as {
    createContext(sandbox: object): object;
    Script: new (source: string, options?: { filename?: string }) => {
      runInContext(context: object): unknown;
    };
  };
  const html = renderWebAppHtml();
  expect(html.match(/<\/script/gi) ?? []).toHaveLength(1);
  const script = required(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/i.exec(html)?.[1], "inline application script");
  const elements = new Map<string, DomElement>();
  const element = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new DomElement();
      elements.set(id, el);
    }
    return el;
  };
  const storage = new Map<string, string>();
  let timer = 0;
  net.on("GET", "/api/bootstrap/status", () => Response.json({ initialized: true, needsBootstrap: false }));
  net.on("GET", "/api/dashboard", () => Response.json({
    ok: true, config: { jobs }, state: { pausedJobs: [], activeBatches: [], latestRuns: {} },
  }));
  const context = vm.createContext({
    document: {
      getElementById: element,
      querySelectorAll: () => [],
      createElement: () => ({ innerHTML: "", content: { childNodes: [] } }),
    },
    location: { hash: "", pathname: "/ui", search: "" },
    history: { replaceState: () => {} },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    window: {}, URL, Date, console, fetch: net.fetch, confirm: () => true,
    setTimeout: () => ++timer, clearTimeout: () => {},
  });
  await new vm.Script(script, { filename: "hub-ui.js" }).runInContext(context);
  expect(net.calls("GET", "/api/bootstrap/status")).toHaveLength(1);
  storage.set("ach_admin_key", ADMIN);
  const run = <T = unknown>(source: string): T => new vm.Script(source).runInContext(context) as T;
  const edit = (value: string) => {
    element("aiPromptInput").value = value;
    run("onAiPromptEdited()");
  };
  return { element, run, edit };
}

const RAW_HTML = '<div class="x">raw</div> & "q"';
const ESCAPED_HTML = "&lt;div class=&quot;x&quot;&gt;raw&lt;/div&gt; &amp; &quot;q&quot;";

describe("W4 rendered console behavior", () => {
  it("invalidates an in-flight AI preview on draft edit and closes an invalidated preview [F19] [V7-F05]", async () => {
    const ui = await browser();
    const delayed = deferred<Response>();
    const prompts: string[] = [];
    net.on("POST", "/api/ai/plan", attempt => {
      prompts.push(jsonBody<{ prompt: string }>(attempt).prompt);
      return prompts.length === 1 ? delayed.promise : Response.json({ ok: true, plan: plan("Current preview") });
    });
    ui.edit("First draft");
    const first = ui.run<Promise<void>>("submitAiPrompt()");
    expect(prompts).toEqual(["First draft"]);
    ui.edit("Revised draft");
    delayed.resolve(Response.json({ ok: true, plan: plan("Outdated preview") }));
    await first;
    expect(ui.run("pendingWebAiPlan")).toBeNull();
    expect(ui.element("textModal").classList.contains("open")).toBe(false);
    expect(ui.element("textModalHtml").innerHTML).not.toContain("Outdated preview");
    await ui.run("applyWebAiPlan()");
    expect(net.calls("POST", "/api/ai/apply")).toHaveLength(0);

    await ui.run("submitAiPrompt()");
    expect(prompts).toEqual(["First draft", "Revised draft"]);
    expect(ui.element("textModalHtml").innerHTML).toContain("Current preview");
    expect(ui.element("textModal").classList.contains("open")).toBe(true);
    ui.edit("Third draft");
    expect(ui.run("pendingWebAiPlan")).toBeNull();
    expect(ui.element("textModal").classList.contains("open")).toBe(false);
  });

  it("keeps the fast second response on the same draft, escapes its preview and applies that plan [F19] [V7-F05]", async () => {
    const ui = await browser();
    const slow = deferred<Response>();
    const fast = deferred<Response>();
    const replies = [slow, fast];
    const prompts: string[] = [];
    const winning = plan(`Second ${RAW_HTML}`, "archive", RAW_HTML);
    net.on("POST", "/api/ai/plan", attempt => {
      prompts.push(jsonBody<{ prompt: string }>(attempt).prompt);
      return required(replies.shift(), "queued AI response").promise;
    });
    net.on("POST", "/api/ai/apply", () => Response.json({ ok: true, appliedCount: 1 }));

    ui.edit("Same draft");
    const first = ui.run<Promise<void>>("submitAiPrompt()");
    const second = ui.run<Promise<void>>("submitAiPrompt()");
    expect(prompts).toEqual(["Same draft", "Same draft"]);
    fast.resolve(Response.json({ ok: true, plan: winning }));
    await second;
    const shown = ui.element("textModalHtml").innerHTML;
    expect(shown).toContain(`Second ${ESCAPED_HTML}`);
    expect(shown).not.toContain(RAW_HTML);
    slow.resolve(Response.json({ ok: true, plan: plan("First response") }));
    await first;
    expect(ui.element("textModalHtml").innerHTML).toBe(shown);
    expect(ui.run("pendingWebAiPlan")).toEqual(winning);

    const rendered = ui.element("jobsGrid").nextRender();
    await ui.run("applyWebAiPlan()");
    const applications = net.calls("POST", "/api/ai/apply");
    expect(applications).toHaveLength(1);
    expect(jsonBody(applications[0]!)).toEqual({ plan: winning });
    expect(ui.element("toast").textContent).toContain("已生效");
    await rendered;
  });

  it("shows the returned jobId or the submitted fallback and escapes the dashboard job name [PR5-M1] [F19] [V7-F05]", async () => {
    const ui = await browser([job("daily", { name: RAW_HTML })]);
    const responses = [{ ok: true, jobId: "daily-2" }, { ok: true }];
    net.on("POST", "/api/jobs", attempt => {
      expect(attempt.headers.get("authorization")).toBe(`Bearer ${ADMIN}`);
      expect(jsonBody(attempt)).toMatchObject({ id: "daily", name: RAW_HTML });
      return Response.json(required(responses.shift(), "job response"));
    });
    ui.element("fId").value = "daily";
    ui.element("fName").value = RAW_HTML;
    ui.element("fRepo").value = "octocat/demo";
    ui.element("fWf").value = "daily.yml";
    ui.element("fCron").value = CRON;
    for (const expected of ["daily-2", "daily"]) {
      const rendered = ui.element("jobsGrid").nextRender();
      await ui.run("submitJobForm()");
      expect(ui.element("toast").textContent).toBe(`✅ 已成功纳管：${RAW_HTML} [${expected}]`);
      await rendered;
      expect(ui.element("jobsGrid").innerHTML).toContain(ESCAPED_HTML);
      expect(ui.element("jobsGrid").innerHTML).not.toContain(RAW_HTML);
    }
    expect(net.calls("POST", "/api/jobs")).toHaveLength(2);
  });

  it("shows all four counts for a partial 502 batch, including 未尝试 [PR1-M1] [V7-F01] [V7-F08]", async () => {
    const ui = await browser();
    const failure = "全部任务触发失败";
    net.on("POST", "/api/trigger", attempt => {
      expect(jsonBody(attempt)).toEqual({});
      return Response.json({
        ok: false, error: failure, accepted: 2, indeterminate: 1, failed: 1, unattempted: 3, deferred: 3,
      }, { status: 502 });
    });
    const rendered = ui.element("jobsGrid").nextRender();
    await ui.run('triggerJob("")');
    const toast = ui.element("toast").textContent;
    expect(toast).toContain("已受理 2");
    expect(toast).toContain("结果不确定 1");
    expect(toast).toContain("失败 1");
    expect(toast).toMatch(/未尝试[^·\d]*3/);
    expect(toast).not.toContain(failure);
    expect(toast).not.toContain("HTTP 502");
    expect(net.calls("POST", "/api/trigger")).toHaveLength(1);
    await rendered;
  });
});

describe("L4B regression verification", () => {
  it("validates the original extractRegex and workflow strings in strict mode", () => {
    for (const extractRegex of ["a?b?c?d?", " ".repeat(250) + "abcdefg"]) {
      expectBadConfig(() => validate([job("daily", { extractRegex })], { strict: true }));
    }
    expectBadConfig(() => validate([job("daily", { workflow: "daily.yml\t" })], { strict: true }));
  });
  it.each([
    { field: "maxRetries", value: 1.5 },
    { field: "maxRetries", value: -1 },
    { field: "maxRetries", value: 6 },
    { field: "timeoutMinutes", value: 0 },
    { field: "timeoutMinutes", value: 361 },
    { field: "timeoutMinutes", value: 12.5 },
  ])("rejects $field = $value in strict mode", ({ field, value }) => {
    expectBadConfig(() => validate([{ ...job(), [field]: value }], { strict: true }));
  });

  it("loads a v1.4.2 workflow path with the affected job disabled", async () => {
    const f = fixture([
      job("legacy", { workflow: ".github/workflows/daily.yml" }),
      job("current", { repo: "octocat/current" }),
    ]);
    const loaded = await loadHubConfig(f.env);
    expect(loaded.jobs.map(j => j.id)).toEqual(["legacy", "current"]);
    expect(loaded.jobs.find(j => j.id === "legacy")).toMatchObject({ enabled: false });
    expect(loaded.jobs.find(j => j.id === "current")?.enabled).not.toBe(false);
  });

  it.each([
    { description: "one job", jobs: [job("restored")] },
    { description: "an empty job list", jobs: [] },
  ])("restores $description and its settings over unreadable stored JSON", async ({ jobs }) => {
    const f = fixture();
    f.kv.store.set(JOBS, '{"jobs":');
    const restored = { title: "Restored schedules", timezone: "Asia/Tokyo", jobs };
    const response = await api(f, "POST", "/api/jobs/batch", { mode: "restore", ...restored });
    expect(response.status).toBe(200);
    expect(config(f)).toMatchObject(restored);
    expect(await loadHubConfig(f.env)).toMatchObject(restored);
  });

  it("preserves stored extension fields when an edit changes the job", async () => {
    const existing = { ...job(), customTag: "keep" };
    const f = fixture([existing]);
    const edited = job(existing.id, { name: "Morning report", cron: "15 7 * * *" });
    const response = await api(f, "POST", "/api/jobs", edited);
    expect(response.status).toBe(200);
    expect(config(f).jobs).toMatchObject([{ ...edited, customTag: "keep" }]);
  });
  it.each([
    { description: "replaces a cached run from the previous target", ref: "release", branch: "release", shared: false, cached: true, expected: 42 },
    { description: "rejects a different branch for a single job", ref: "release", branch: "main", shared: false, cached: false, expected: null },
    { description: "matches a configured tag to its short name", ref: "refs/tags/v1.4.2", branch: "v1.4.2", shared: false, cached: false, expected: 42 },
    { description: "rejects an omitted branch for a shared workflow", ref: "release", branch: undefined, shared: true, cached: false, expected: null },
    { description: "rejects an empty branch for a shared workflow", ref: "release", branch: "", shared: true, cached: false, expected: null },
  ])("GET /api/logs $description", async ({ ref, branch, shared, cached, expected }) => {
    const selected = job("daily", { ref });
    const f = fixture(shared ? [selected, job("other", { ref: "main" })] : [selected]);
    if (cached) {
      const previous = {
        jobId: selected.id,
        runId: 91,
        targetKey: `${selected.repo}#${selected.workflow}#main`,
        status: "completed",
        conclusion: "success",
        updatedAtMs: NOW,
      };
      f.kv.seed(STATE, {
        ...await loadHubState(f.env),
        latestRuns: { [selected.id]: previous },
      });
      expect((await loadHubState(f.env)).latestRuns?.[selected.id]).toMatchObject({
        runId: previous.runId, targetKey: previous.targetKey,
      });
    }

    const root = `${GITHUB}/repos/${selected.repo}/actions`;
    const list = `${root}/workflows/${selected.workflow}/runs`;
    const run = {
      id: 42,
      workflow_id: 101,
      name: "Daily",
      display_title: "Daily report",
      path: `.github/workflows/${selected.workflow}`,
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
      created_at: ISO,
      updated_at: ISO,
      html_url: `https://github.com/${selected.repo}/actions/runs/42`,
      ...(branch === undefined ? {} : { head_branch: branch }),
    };
    net.on("GET", list, () => Response.json({ total_count: 1, workflow_runs: [run] }),
      queryKeys("page", "per_page", "branch", "event", "status", "created", "exclude_pull_requests"));
    if (expected !== null) {
      net.on("GET", `${root}/runs/${run.id}`, () => Response.json(run));
      net.on("GET", `${root}/runs/${run.id}/jobs`, () => Response.json({ total_count: 0, jobs: [] }),
        queryKeys("page", "per_page", "filter"));
    }

    const response = await api(f, "GET", `/api/logs?jobId=${selected.id}`);
    expect(response.status).toBe(200);
    expect(response.data).toMatchObject({ runId: expected });
    expect(net.calls("GET", list).length).toBeGreaterThan(0);
  });

  it("counts leading spaces toward the AI prompt limit", async () => {
    const f = fixture([job("a")]);
    const prompt = " ".repeat(4090) + "pause a";
    expect(prompt.length).toBe(4097);
    const response = await api(f, "POST", "/api/ai/plan", { prompt });
    expect(response.status).toBe(400);
    expect(writes(f, JOBS)).toBe(0);
  });

  it("checks the gap between custom cron runs across hours and weekdays", async () => {
    installTelegram();
    const f = botFixture();
    seedScan(f);
    const choices = panel(await click(f, `wiz:pick:${TOKEN}:0`));
    await click(f, callbackButton(choices, `wiz:custom_cron:${TOKEN}:0`));

    for (const cron of ["0,59 0,23 * * 1,2", "0,59 8,9 * * *"]) {
      const retry = panel(await say(f, cron));
      expect(retry.text).toMatch(/❌/);
      callbackButton(retry, "wiz:cancel");
      expect(wizard(f).step).toBe("awaiting_custom_cron");
      expect(writes(f, JOBS)).toBe(0);
    }

    const friday = "0,59 0,23 * * 5";
    await say(f, friday);
    expect(config(f).jobs.map(j => [j.repo, j.cron])).toEqual([["octocat/alpha", friday]]);
    expect(wizard(f).step).toBeUndefined();
  });

  it("counts a v1.4.2 pending plan as the first preview [FIX-07]", async () => {
    installTelegram();
    const f = botFixture([daily, archive]);
    f.kv.seed(WIZARD, { pendingAiPlan: plan("Earlier preview") });
    expect(wizard(f).pendingAiPlan?.planSeq).toBeUndefined();

    const id = await preview(f, archive);
    expect(wizard(f).pendingAiPlan).toMatchObject({ planId: id, planSeq: 2, applied: false });
    const before = mutationSnapshot(f);
    for (const data of ["ai:apply", "ai:cancel"]) {
      expectPlanAlert(await click(f, data));
      expect(mutationSnapshot(f)).toEqual(before);
    }
  });

  it("answers a Telegram preview when the planner returns a 400 error", async () => {
    installTelegram();
    const f = botFixture([daily]);
    const planner = vi.spyOn(aiConfig, "planConfigFromNaturalLanguage").mockRejectedValueOnce(
      Object.assign(new Error("配置说明过长"), { status: 400 }),
    );

    const reply = panel(await say(f, `暂停${daily.name}`));
    expect(planner).toHaveBeenCalledTimes(1);
    expect(reply.text).toMatch(/过长|失败|无法|重试|出错/);
    expect(buttons(reply).some(b => b.callback_data?.startsWith("ai:apply"))).toBe(false);
    expect(writes(f, JOBS)).toBe(0);
  });

  it("reads deferredCount from a v1.4.2 batch and displays the unattempted count", async () => {
    const counts = { ok: false, batch: null, accepted: 2, indeterminate: 1, failed: 1 };
    const legacy = { ...counts, deferredCount: 3 };
    const current = { ...counts, unattempted: 3 };
    const zero = { ...counts, unattempted: 0 };
    expect(readManualBatchCounts(legacy)).toEqual(readManualBatchCounts(current));
    expect(readManualBatchCounts(legacy)).not.toEqual(readManualBatchCounts(zero));

    const ui = await browser();
    net.on("POST", "/api/trigger", () => Response.json(legacy, { status: 502 }));
    const rendered = ui.element("jobsGrid").nextRender();
    await ui.run('triggerJob("")');
    expect(ui.element("toast").textContent).toMatch(/未尝试[^·\d]*3/);
    await rendered;
  });
  it("shows a missing-PAT batch result without attributing it to the batch limit", async () => {
    const ui = await browser();
    net.on("POST", "/api/trigger", () => Response.json({
      ok: false,
      error: "缺少 GITHUB_PAT",
      accepted: 0,
      indeterminate: 0,
      failed: 0,
      unattempted: 3,
      deferred: 3,
    }, { status: 502 }));

    await ui.run('triggerJob("")');
    expect(net.calls("POST", "/api/trigger")).toHaveLength(1);
    const toast = ui.element("toast").textContent;
    expect(toast).toMatch(/PAT|未尝试[^·\d]*3/);
    expect(toast).not.toContain("超单次上限");
  });

  describe("web AI previews", () => {
    let promptId: string;
    let previewCall: string;
    let applyCall: string;
    let feedbackIds: string[];

    beforeEach(() => {
      const html = renderWebAppHtml();
      const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
      const fields = [...markup.matchAll(/<(?:input|textarea)\b[^>]*\sid=["']([\w-]+)["'][^>]*>/gi)];
      const field = fields.find(match => /prompt/i.test(match[1]!))
        ?? fields.find(match => /^<textarea\b/i.test(match[0]) && /ai/i.test(match[1]!));
      promptId = required(field?.[1], "AI prompt field");

      const handlers = ["/api/ai/plan", "/api/ai/apply"].map(path => {
        const offset = html.indexOf(path);
        expect(offset, path).toBeGreaterThanOrEqual(0);
        const declarations = html.slice(0, offset).matchAll(/\basync\s+function\s+([\w$]+)\s*\(/g);
        return required([...declarations].at(-1)?.[1], `UI handler for ${path}`);
      });
      previewCall = `${handlers[0]}()`;
      applyCall = `${handlers[1]}()`;
      feedbackIds = [...markup.matchAll(/\sid=["']([\w-]+)["']/g)]
        .map(match => match[1]!)
        .filter(id => /ai|toast/i.test(id));
    });

    it.each(["request sequence", "draft revision"] as const)(
      "ignores an in-flight reply after the %s changes",
      async change => {
        const ui = await browser();
        const first = plan("Earlier reply");
        const second = plan("Current reply", archive.id, archive.name);
        let received!: () => void;
        let release!: (reply: Response) => void;
        const requested = new Promise<void>(resolve => { received = resolve; });
        const delayed = new Promise<Response>(resolve => { release = resolve; });
        net.on("POST", "/api/ai/plan", () => {
          if (net.calls("POST", "/api/ai/plan").length === 1) {
            received();
            return delayed;
          }
          return Response.json({ ok: true, plan: second });
        });

        ui.element(promptId).value = `暂停${daily.name}`;
        const inFlight = ui.run(previewCall);
        expect(await Promise.race([
          requested.then(() => "requested"),
          Promise.resolve(inFlight).then(() => "finished"),
        ])).toBe("requested");

        const seq = await ui.run("aiRequestSeq");
        const rev = await ui.run("aiDraftRev");
        if (change === "request sequence") {
          await ui.run(previewCall);
          expect(await ui.run("aiRequestSeq")).not.toBe(seq);
          expect(await ui.run("aiDraftRev")).toBe(rev);
          expect(await ui.run("JSON.stringify(pendingWebAiPlan)")).toContain(second.summary);
        } else {
          // Keep both the submitted text and the request sequence identical across revisions.
          await ui.run("++aiDraftRev");
          expect(await ui.run("aiRequestSeq")).toBe(seq);
        }

        const pending = await ui.run("JSON.stringify(pendingWebAiPlan)");
        release(Response.json({ ok: true, plan: first }));
        await inFlight;
        expect(await ui.run("JSON.stringify(pendingWebAiPlan)")).toBe(pending);
        expect(net.calls("POST", "/api/ai/plan")).toHaveLength(change === "request sequence" ? 2 : 1);
      },
    );

    it("keeps the preview and displays the partial-write retry hint after an apply returns 500", async () => {
      const ui = await browser();
      const pending = plan("Review the daily schedule");
      net.on("POST", "/api/ai/plan", () => Response.json({ ok: true, plan: pending }));
      net.on("POST", "/api/ai/apply", () => Response.json({
        ok: false, error: "保存失败",
      }, { status: 500 }));

      ui.element(promptId).value = `暂停${daily.name}`;
      await ui.run(previewCall);
      const saved = await ui.run("JSON.stringify(pendingWebAiPlan)");
      expect(saved).toContain(pending.summary);

      const outputs = feedbackIds.map(id => ui.element(id));
      const before = outputs.map(el => `${el.textContent}\n${el.innerHTML}`);
      await ui.run(applyCall);
      expect(net.calls("POST", "/api/ai/apply")).toHaveLength(1);
      expect(await ui.run("JSON.stringify(pendingWebAiPlan)")).toBe(saved);

      const hint = outputs.map(el => `${el.textContent}\n${el.innerHTML}`)
        .filter((value, i) => value !== before[i])
        .join("\n");
      expect(hint).toMatch(/部分.{0,20}(?:写入|保存|生效|应用|成功)|可能已.{0,12}(?:写入|保存|生效)/);
      expect(hint).toMatch(/重试|再试|再次尝试|重新尝试/);
    });

    it("R16a keeps the newer preview and draft when an earlier apply finishes", async () => {
      const ui = await browser();
      const first = plan("Plan 1");
      const second = plan("Plan 2", archive.id, archive.name);
      const plans = [first, second];
      net.on("POST", "/api/ai/plan", () => Response.json({ ok: true, plan: plans.shift() }));

      let releaseApply!: (response: Response) => void;
      const applyStarted = new Promise<void>(started => {
        net.on("POST", "/api/ai/apply", () => new Promise<Response>(resolve => {
          releaseApply = resolve;
          started();
        }));
      });

      ui.element(promptId).value = `暂停${daily.name}`;
      await ui.run(previewCall);
      expect(await ui.run("JSON.stringify(pendingWebAiPlan)")).toContain(first.summary);
      const inFlight = ui.run(applyCall);
      await applyStarted;
      await ui.run(previewCall);
      expect(await ui.run("JSON.stringify(pendingWebAiPlan)")).toContain(second.summary);

      releaseApply(Response.json({ ok: true, applied: 1 }));
      await inFlight;
      expect(await ui.run("JSON.stringify(pendingWebAiPlan)")).toContain(second.summary);
      expect(ui.element(promptId).value).toBe(`暂停${daily.name}`);
    });

    it.each([400, 409] as const)("R16 omits partial-write retry hint on apply %d", async status => {
      const ui = await browser();
      const pending = plan("Plan 1");
      net.on("POST", "/api/ai/plan", () => Response.json({ ok: true, plan: pending }));
      net.on("POST", "/api/ai/apply", () => Response.json({ ok: false, error: "方案冲突" }, { status }));

      ui.element(promptId).value = `暂停${daily.name}`;
      await ui.run(previewCall);
      const outputs = feedbackIds.map(id => ui.element(id));
      const before = outputs.map(el => `${el.textContent}\n${el.innerHTML}`);
      await ui.run(applyCall);
      expect(net.calls("POST", "/api/ai/apply")).toHaveLength(1);

      const hint = outputs.map(el => `${el.textContent}\n${el.innerHTML}`)
        .filter((value, i) => value !== before[i])
        .join("\n");
      expect(hint).toContain("方案冲突");
      expect(hint).not.toMatch(/部分.{0,20}(?:写入|保存|生效|应用|成功)/);
    });
  });
});

describe("R3 regression verification", () => {
  it("R01 (P0) validates braced and fixed-width escapes in strict mode", () => {
    for (const extractRegex of ["\\p{(a|aa)+}", "\\P{(a+)+}", "\\u{(a|aa)+}"]) {
      expectBadConfig(() => validate([job("daily", { extractRegex })], { strict: true }));
    }

    expect(() => validate([job("daily", { extractRegex: "\\u0041\\x42" })], { strict: true })).not.toThrow();
  });

  it("R08 preserves the stored config when a restore cannot read the current jobs", async () => {
    const f = fixture([job("original")]);
    const replacement = { ...config(f), jobs: [job("restored", { workflow: "restored.yml" })] };
    const original = required(f.kv.store.get(JOBS), JOBS);
    const originalWrites = writes(f, JOBS);

    f.kv.failNext("get", JOBS, new Error("kv timeout"));
    const response = await api(f, "POST", "/api/jobs/batch", { mode: "restore", ...replacement });
    expect(response.status).toBe(500);
    expect(f.kv.store.get(JOBS)).toBe(original);
    expect(writes(f, JOBS)).toBe(originalWrites);

    const readsAfterPost = f.kv.getAttempts.get(JOBS) ?? 0;
    expect(readsAfterPost).toBeGreaterThan(0);
    f.kv.failNext("get", JOBS, new Error("kv timeout"));
    await expect(replaceManagedConfig(f.env, replacement)).rejects.toThrow();
    expect(f.kv.getAttempts.get(JOBS) ?? 0).toBeGreaterThan(readsAfterPost);
    expect(f.kv.store.get(JOBS)).toBe(original);
    expect(writes(f, JOBS)).toBe(originalWrites);
  });

  it("R14 removes the apply button from every chunk of a truncated preview", async () => {
    installTelegram();
    const f = botFixture();
    const start = net.attempts.length;
    const html = Array.from({ length: 20 }, (_, i) => `<b>Section ${i}</b> ${"x".repeat(950)}`).join("\n\n");
    await sendTelegramHtml(f.env, html, String(OWNER), { inline_keyboard: [[
      { text: "✅ 确认应用", callback_data: "ai:apply:deadbeef12345678" },
      { text: "❌ 取消", callback_data: "ai:cancel:deadbeef12345678" },
    ]] });
    const sent = telegramCalls(start).filter(c => c.action === "sendMessage");
    expect(sent).toHaveLength(4);
    expect(sent.some(c => buttons(c.body).some(b => b.callback_data?.startsWith("ai:apply:")))).toBe(false);
    expect(sent.at(-1)?.body.text).toContain("不可直接确认");
  });

  it("R15 updates an existing job's cron and preserves its settings and metadata", async () => {
    installTelegram();
    const existing = { ...job("demo-keep", {
      repo: "octocat/demo", workflow: "daily.yml", ref: "release", inputs: { token: "local" }, extractRegex: "OK",
    }), customMeta: "keep-me" } as JobConfig;
    const f = botFixture([existing]);
    seedScan(f, [candidate("demo")]);
    await click(f, `wiz:pick:${TOKEN}:0`);
    await click(f, `wiz:addcron:${TOKEN}:0:15 9 * * *`);
    const { jobs } = config(f);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: "demo-keep", cron: "15 9 * * *", ref: "release", inputs: { token: "local" }, extractRegex: "OK" });
    expect((jobs[0] as unknown as Record<string, unknown>).customMeta).toBe("keep-me");
  });
});

describe("R4 regression verification", () => {
  it("F02 rejects a batch button after its sole target changes within the same scan", async () => {
    installTelegram();
    installDiscovery();
    const alpha = job("alpha", { repo: "octocat/alpha" });
    const bravo = job("bravo", { repo: "octocat/bravo" });
    const f = botFixture([bravo]);
    const first = panel(await click(f, "wiz:scan"));
    const token = required(wizard(f).scanCandidates?.[0]?.scanToken, "scan token");
    const oldButton = batchAllButton(first, token);
    const targets = () => wizard(f).scanCandidates?.filter(c => !c.alreadyManaged).map(c => c.repo);
    expect(targets()).toEqual([alpha.repo]);

    f.kv.seed(JOBS, { ...config(f), jobs: [alpha] });
    const refreshed = panel(await click(f, `wiz:page:${token}:1`));
    const newButton = batchAllButton(refreshed, token);
    expect(targets()).toEqual([bravo.repo]);
    expect(newButton).not.toBe(oldButton);
    const before = mutationSnapshot(f);
    expectRetry(await click(f, oldButton));
    expect(mutationSnapshot(f)).toEqual(before);
    expect(panel(await click(f, newButton)).text).toContain("批量纳管完成");
    expect(config(f).jobs.map(j => j.repo)).toEqual([alpha.repo, bravo.repo]);
  });

  it("F05 clears stale tracking state when an empty restore replaces corrupt JSON", async () => {
    const f = fixture();
    const before = seedTracked(f, [daily]);
    f.kv.store.set(JOBS, "{broken");
    const restored = await api(f, "POST", "/api/jobs/batch", { mode: "restore", jobs: [] });
    expect(restored).toMatchObject({ status: 200, data: { ok: true } });
    expect(config(f).jobs).toEqual([]);
    expect(f.kv.read<HubPersistedState>(STATE)).toEqual({
      ...before, pausedJobs: [], latestRuns: {}, firedMap: {}, activeBatches: [],
    });
  });

  it("F07 pauses and deletes a stored 129-byte job ID", async () => {
    const jobId = "h".repeat(129);
    const f = fixture([job(jobId)]);
    expect(await api(f, "POST", "/api/toggle", { jobId })).toMatchObject({
      status: 200, data: { ok: true, jobId, paused: true },
    });
    expect((await loadHubState(f.env)).pausedJobs).toEqual([jobId]);
    expect((await api(f, "DELETE", `/api/jobs?jobId=${jobId}`)).status).toBe(200);
    expect(config(f).jobs).toEqual([]);
  });

  it("F08 withholds a tag job's logs when the latest run omits head_branch", async () => {
    const f = fixture([job("release", { ref: "refs/tags/v1.0" })]);
    const latest = `${GITHUB}/repos/octocat/demo/actions/workflows/daily.yml/runs`;
    net.on("GET", latest, () => Response.json({ total_count: 1, workflow_runs: [{
      id: 301, status: "completed", conclusion: "success", created_at: ISO,
    }] }), runQuery);
    expect(await api(f, "GET", "/api/logs?jobId=release")).toMatchObject({
      status: 200, data: { ok: true, runId: null, log: "", note: expect.stringMatching(/未知分支/) },
    });
    expect(net.calls("GET", latest)).toHaveLength(1);
  });

  it("F10 rejects repeated quantified wildcard groups in strict mode", () => {
    for (const extractRegex of ["(.)+(.)+", "(?:.)+foo(?:.)+"]) {
      expectBadConfig(() => validate([job("daily", { extractRegex })], { strict: true }));
    }
  });

  it("F12 disables confirmation on chunk two after both sends of chunk one fail", async () => {
    const first = "a".repeat(3000);
    const lastHtml = `<i>${"b".repeat(1000)}</i>`;
    net.on("POST", `${BOT}/sendMessage`, attempt => jsonBody<BotBody>(attempt).text?.includes(first)
      ? new Response(null, { status: 500 })
      : Response.json({ ok: true }));
    const ok = await sendTelegramHtml(botFixture().env, `<b>${first}</b>\n\n${lastHtml}`, String(OWNER), {
      inline_keyboard: [
        [{ text: "确认", callback_data: "ai:apply:12345678" }],
        [{ text: "取消", callback_data: "ai:cancel:12345678" }],
      ],
    });
    expect(ok).toBe(false);
    const sent = telegramCalls(0).map(call => call.body);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatchObject({ parse_mode: "HTML", text: `<b>${first}</b>` });
    expect(sent[1]?.text).toBe(first);
    expect(sent[1]).not.toHaveProperty("parse_mode");
    expect(sent[2]?.text).toContain(lastHtml);
    expect(sent[2]?.text).toMatch(/不可直接确认）?$/);
    expect(buttons(sent[2]!).map(b => b.callback_data)).toEqual(["ai:cancel:12345678"]);
  });

  it("F13 rejects a successful HTTP response with malformed JSON in the web console", async () => {
    const ui = await browser();
    net.on("GET", "/api/jobs", () => new Response("{broken", { status: 200 }));
    await expect(ui.run('apiFetch("/api/jobs")')).rejects.toMatchObject({ message: "响应格式无效", status: 200 });
  });

  it("F14 caps a 38-job callback and adds overflow to the scheduler's unattempted count", async () => {
    installTelegram();
    const jobs = Array.from({ length: 38 }, (_, i) => job(`job-${i}`, { enabled: true }));
    const trigger = vi.spyOn(scheduler, "triggerManualBatch").mockImplementation(async ({ jobs }) => ({
      ok: true,
      batch: batch("manual", jobs.slice(0, -1).map(tracker)),
      deferredCount: 1,
      accepted: jobs.length - 1,
      indeterminate: 0,
      failed: 0,
      unattempted: 1,
      deferred: 1,
    }) as Awaited<ReturnType<typeof scheduler.triggerManualBatch>>);
    const reply = panel(await click(botFixture(jobs), "act:runall"));
    expect(trigger).toHaveBeenCalledTimes(1);
    const submitted = trigger.mock.calls[0]![0].jobs.length;
    expect(submitted).toBeGreaterThan(0);
    expect(submitted).toBeLessThanOrEqual(35);
    expect(reply.text).toContain(`已触发 <b>${submitted - 1}/${jobs.length}</b>`);
    expect(reply.text).toMatch(new RegExp(`未尝试[^\\n\\d]*${jobs.length - submitted + 1}\\b`));
  });

  it("F15 requests manual redirects and reports a Telegram 302 as a failed send", async () => {
    net.on("POST", `${BOT}/sendMessage`, () =>
      new Response(null, { status: 302, headers: { Location: "https://redirect.example.test/" } }));
    expect(await sendTelegramHtml(botFixture().env, "<b>Preview</b>")).toBe(false);
    const calls = net.calls("POST", `${BOT}/sendMessage`);
    expect(calls.length).toBeGreaterThan(0);
    for (const attempt of calls) expect(attempt.redirect).toBe("manual");
  });

  it("F22 reports every job as unattempted when /run all has no PAT", async () => {
    installTelegram();
    const f = botFixture([daily, archive]);
    delete f.env.GITHUB_PAT;
    const reply = panel(await say(f, "/run all"));
    expect(reply.text).toContain("GITHUB_PAT");
    expect(reply.text).toMatch(/未尝试[^\n\d]*2\b/);
    expect(reply.text).not.toContain("超单次上限");
  });

  it("F23 reports a failed /keepalive sweep when every check fails", async () => {
    installTelegram();
    vi.spyOn(scheduler, "runKeepAliveSweep").mockResolvedValue({
      checkedCount: 2, totalTargets: 2, remainingCount: 0, failedCount: 2, rescued: [],
    });
    const reply = panel(await say(botFixture([daily, archive]), "/keepalive"));
    expect(reply.text).toContain("全部失败");
    expect(reply.text).not.toContain("均处于活跃状态");
  });
});

describe("R5 regression verification", () => {
  it("withholds another branch's logs from both Telegram log entry points", async () => {
    installTelegram();
    const f = botFixture([daily, job("other-job", { ref: "other" })]);
    f.kv.seed(STATE, { latestRuns: { [daily.id]: {
      runId: 91, targetKey: JSON.stringify([daily.repo, daily.workflow, "other"]),
    } } });
    const latest = `${GITHUB}/repos/${daily.repo}/actions/workflows/${daily.workflow}/runs`;
    net.on("GET", latest, () => Response.json({ workflow_runs: [{
      id: 42, head_branch: "other", status: "completed", conclusion: "success", created_at: ISO,
    }] }), runQuery);
    const tail = vi.spyOn(github, "fetchRunLogTail").mockResolvedValue("other-branch output");
    for (const calls of [await click(f, `log:${daily.id}`), await say(f, `/logs ${daily.id}`)]) {
      expect(panel(calls).text).toContain("其他分支");
      expect(panel(calls).text).not.toContain("other-branch output");
    }
    expect(net.calls("GET", latest)).toHaveLength(2);
    expect(tail).not.toHaveBeenCalled();
  });

  it.each(["ok: false", "non-JSON"])("removes confirmation when chunk one gets HTTP 200 %s", async failure => {
    const first = "a".repeat(3000);
    net.on("POST", `${BOT}/sendMessage`, attempt => {
      if (!jsonBody<BotBody>(attempt).text?.includes(first)) return Response.json({ ok: true });
      return failure === "ok: false" ? Response.json({ ok: false }) : new Response("invalid JSON");
    });
    const ok = await sendTelegramHtml(botFixture().env, `<b>${first}</b>\n\n${"b".repeat(1000)}`, String(OWNER), {
      inline_keyboard: [
        [{ text: "Apply", callback_data: "ai:apply:12345678" }],
        [{ text: "Cancel", callback_data: "ai:cancel:12345678" }],
      ],
    });
    expect(ok).toBe(false);
    const sent = telegramCalls(0).map(c => c.body);
    expect(sent).toHaveLength(3);
    expect(sent[0]?.text).toBe(`<b>${first}</b>`);
    expect(sent[1]?.text).toBe(first);
    expect(sent[2]?.text).toContain("不可直接确认");
    expect(buttons(sent[2]!).map(b => b.callback_data)).toEqual(["ai:cancel:12345678"]);
  });

  it("counts every targeted job as unattempted when the HTTP trigger lacks a PAT", async () => {
    const jobs = Array.from({ length: 38 }, (_, i) => job(`job-${i}`));
    const f = botFixture([...jobs, job("disabled", { enabled: false })]);
    delete f.env.GITHUB_PAT;
    expect(await api(f, "POST", "/api/trigger", {})).toMatchObject({
      status: 502, data: { ok: false, accepted: 0, unattempted: jobs.length, deferred: jobs.length },
    });
    expect(net.attempts).toHaveLength(0);
  });

  it.each([35, 40])("caps HTTP dispatch at %i and adds overflow to scheduler deferrals", async limit => {
    const jobs = Array.from({ length: 43 }, (_, i) => job(`job-${i}`));
    const f = limit === 35 ? botFixture(jobs) : fixture(jobs);
    const trigger = vi.spyOn(scheduler, "triggerManualBatch").mockImplementation(async ({ jobs: submitted }) => ({
      ok: true, batch: batch("http", submitted.slice(0, -1).map(tracker)),
      accepted: submitted.length - 1, failed: 0, indeterminate: 0, unattempted: 1, deferred: 1, deferredCount: 1,
    }) as Awaited<ReturnType<typeof scheduler.triggerManualBatch>>);
    const unattempted = jobs.length - limit + 1;
    expect(await api(f, "POST", "/api/trigger", {})).toMatchObject({
      status: 200, data: { accepted: limit - 1, unattempted, deferred: unattempted, deferredCount: unattempted },
    });
    expect(trigger).toHaveBeenCalledTimes(1);
    const options = trigger.mock.calls[0]![0];
    expect(options).toMatchObject({ source: "http", subrequestLimit: limit });
    expect(options.jobs.map(j => j.id)).toEqual(jobs.slice(0, limit).map(j => j.id));
  });

  it("drops a non-string legacy regex and rejects non-string regexes and C1 filenames on strict writes", () => {
    const corrupt = { ...daily, extractRegex: 123 };
    expect(validate([corrupt], { strict: false }).jobs[0]!.extractRegex).toBeUndefined();
    expectBadConfig(() => validate([corrupt]));
    for (const workflow of ["ci\u0080.yml", "ci\u0085.yml", "ci\u009f.yml"]) {
      expectBadConfig(() => validate([{ ...daily, workflow }]));
    }
  });

  it("invalidates the batch button when only a candidate's default branch changes", async () => {
    installTelegram();
    const f = botFixture();
    let defaultBranch = "main";
    vi.spyOn(github, "discoverUserWorkflows").mockImplementation(async () => ({
      candidates: [{ ...candidate("alpha"), defaultBranch }],
      page: 1, perPage: 12, scannedRepos: 1, hasMore: false, nextPage: null,
    }));
    const original = panel(await click(f, "wiz:scan"));
    const token = required(wizard(f).scanCandidates?.[0]?.scanToken, "scan token");
    const oldButton = batchAllButton(original, token);
    defaultBranch = "release";
    const current = panel(await click(f, `wiz:page:${token}:1`));
    const newButton = batchAllButton(current, token);
    expect(newButton).not.toBe(oldButton);
    const before = mutationSnapshot(f);
    expectRetry(await click(f, oldButton));
    expect(mutationSnapshot(f)).toEqual(before);
    await click(f, newButton);
    expect(config(f).jobs.map(j => j.ref)).toEqual(["release"]);
  });

  it("accepts a bare wizard pick only on its original scan message", async () => {
    installTelegram();
    installDiscovery();
    const f = botFixture();
    await click(f, "wiz:scan", 50);
    expect(wizard(f).scanCandidates?.[0]).toMatchObject({ scanMessageId: 50, scanSeq: 1 });
    const before = mutationSnapshot(f);
    const stale = await click(f, "wiz:pick:0", 51);
    expectRetry(stale);
    expect(panel(stale).text).toContain("已失效");
    expect(mutationSnapshot(f)).toEqual(before);
    await click(f, "wiz:pick:0", 50);
    expect(wizard(f).selectedCandidate?.repo).toBe("octocat/alpha");
  });

  it("describes successful keepalive checks without assuming every workflow is active", async () => {
    installTelegram();
    vi.spyOn(scheduler, "runKeepAliveSweep").mockResolvedValue({
      checkedCount: 2, totalTargets: 2, remainingCount: 0, failedCount: 0, rescued: [],
    });
    const reply = panel(await say(botFixture([daily, archive]), "/keepalive"));
    expect(reply.text).toContain("本次检查的 2 个工作流无需唤醒（正常或已手动停用）");
  });

  it("shows the job ID, target ref, workflow and timezone before confirming a Web upsert", async () => {
    const ui = await browser();
    const change = { ...daily, workflow: "release.yml", ref: "release&docs", timezone: "Asia/Singapore" };
    net.on("POST", "/api/ai/plan", () => Response.json({ ok: true, plan: {
      ...plan("发布计划"), actions: [{ type: "upsert_job", job: change }],
    } }));
    ui.edit("更新发布任务");
    await ui.run("submitAiPrompt()");
    const html = ui.element("textModalHtml").innerHTML;
    for (const value of [change.name, change.id, change.repo, change.workflow, "release&amp;docs", change.cron, change.timezone]) {
      expect(html).toContain(value);
    }
    expect(html).toContain("确认应用变更");
    expect(net.calls("POST", "/api/ai/apply")).toHaveLength(0);
  });
});

describe("R6 regression verification", () => {
  it("A06 ignores an unkeyed v1.4.2 run for a shared workflow and rejects a live run on the other ref", async () => {
    const f = fixture([daily, job("other", { ref: "other" })]);
    const runUrl = (id: number) => `https://github.com/${daily.repo}/actions/runs/${id}`;
    f.kv.seed(STATE, {
      firedMap: {}, pausedJobs: [], activeBatches: [], latestRuns: { [daily.id]: {
        jobId: daily.id, runId: 91, htmlUrl: runUrl(91), status: "completed", conclusion: "success", finishedAt: ISO,
      } },
    });
    const latest = vi.spyOn(github, "getLatestWorkflowRun");
    const listRuns = vi.fn(() => Response.json({ total_count: 1, workflow_runs: [{
      id: 92, head_branch: "other", status: "completed", conclusion: "success",
      event: "workflow_dispatch", html_url: runUrl(92), created_at: ISO, updated_at: ISO,
    }] }));
    net.on("GET", `${GITHUB}/repos/${daily.repo}/actions/workflows/${daily.workflow}/runs`, listRuns, runQuery);
    const res = await api(f, "GET", "/api/logs?jobId=daily");
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({
      ok: true, runId: null, log: "", note: expect.stringMatching(/其他分支/),
    });
    expect(latest).toHaveBeenCalled();
    expect(listRuns).toHaveBeenCalled();
    expect(net.attempts.filter(a => /\/actions\/runs\/(?:91|92)\b/.test(a.url))).toHaveLength(0);
  });

  it.each(["title", "timezone"])("A10 rejects a numeric %s during restore before writing to KV", async field => {
    const f = fixture([]);
    const start = f.kv.history.length;
    const res = await api(f, "POST", "/api/jobs/batch", {
      mode: "restore", jobs: [daily], title: "Restored", timezone: "UTC", [field]: 123,
    });
    expect(res.status).toBe(400);
    expect(f.kv.history.slice(start).filter(h => h.operation !== "get")).toHaveLength(0);
  });

  it("A15 rejects a tagged apply for a legacy plan without a sequence", async () => {
    installTelegram();
    const f = botFixture([daily]);
    f.kv.seed(STATE, { firedMap: {}, pausedJobs: [], activeBatches: [] });
    f.kv.seed(WIZARD, { pendingAiPlan: { ...plan("Legacy"), planId: "plan-one" } });
    expectPlanAlert(await click(f, "ai:apply:plan-one"));
    expect(f.kv.read<{ pausedJobs: string[] }>(STATE).pausedJobs).toEqual([]);
  });

  it("A17 sends the home panel when Telegram reports an edit failure over HTTP 200", async () => {
    net.on("POST", `${BOT}/answerCallbackQuery`, () => Response.json({ ok: true, result: true }));
    net.on("POST", `${BOT}/editMessageText`, () => Response.json({ ok: false }, { status: 200 }));
    net.on("POST", `${BOT}/sendMessage`, () => Response.json({ ok: true, result: { message_id: 7000, chat: { id: OWNER } } }));
    const calls = (await click(botFixture([daily]), "panel:home")).filter(c => c.action !== "answerCallbackQuery");
    expect(calls.map(c => c.action)).toEqual(["editMessageText", "sendMessage"]);
    expect(calls[1]!.body.text).toBe(calls[0]!.body.text);
  });

  it("A02 changes the batch button when # moves between the workflow file and default branch", async () => {
    installTelegram();
    const f = botFixture();
    let target = { workflowFile: "a#b.yml", defaultBranch: "c" };
    vi.spyOn(github, "discoverUserWorkflows").mockImplementation(async () => ({
      candidates: [{ ...candidate("alpha"), ...target }],
      page: 1, perPage: 12, scannedRepos: 1, hasMore: false, nextPage: null,
    }));
    const first = panel(await click(f, "wiz:scan"));
    const token = required(wizard(f).scanCandidates?.[0]?.scanToken, "scan token");
    const firstButton = batchAllButton(first, token);
    target = { workflowFile: "a", defaultBranch: "b.yml#c" };
    const second = panel(await click(f, `wiz:page:${token}:1`));
    expect(batchAllButton(second, token)).not.toBe(firstButton);
  });

  it("A11b stores scanned wizard state with a positive TTL", async () => {
    installTelegram();
    installDiscovery();
    const f = botFixture();
    await click(f, "wiz:scan");
    expect(f.kv.putOptions.get(WIZARD)?.expirationTtl).toBeGreaterThan(0);
  });
});

describe("R7 regression verification", () => {
  it("W4 applies a legacy Web AI plan without planId or expected via POST /api/ai/apply [FIX-06]", async () => {
    const f = fixture([daily]);
    const { status } = await api(f, "POST", "/api/ai/apply", {
      plan: {
        engine: "builtin-nlp", summary: "legacy", createdAtMs: NOW,
        actions: [
          { type: "update_cron", jobId: daily.id, jobName: daily.name, oldCron: daily.cron, newCron: "15 9 * * 1" },
          { type: "pause_job", jobId: daily.id, jobName: daily.name },
        ],
      },
    });
    expect(status).toBe(200);
    expect(config(f).jobs[0]!.cron).toBe("15 9 * * 1");
    expect((await loadHubState(f.env)).pausedJobs).toEqual([daily.id]);
  });

  it.each([`wiz:pick:${TOKEN}:0`, `wiz:scan:2:${TOKEN}`])(
    "rejects %s when the saved scan has no scanSeq", async data => {
      installTelegram();
      installDiscovery();
      const f = botFixture();
      f.kv.seed(WIZARD, {
        scanCandidates: [{ ...candidate("alpha"), scanToken: TOKEN, scanExpiresAtMs: NOW + 1_800_000 }],
      });
      expectRetry(await click(f, data));
    },
  );

  it("returns the generated digest when Telegram delivery fails", async () => {
    const f = botFixture();
    vi.spyOn(scheduler, "generateLiveDigestHtml").mockResolvedValue("<b>ok</b>");
    net.on("POST", `${BOT}/sendMessage`, () => Response.json({ ok: false }, { status: 500 }));

    const { status, data } = await api(f, "POST", "/api/digest", { sendToTelegram: true });
    expect(net.attempts.some(a => a.url === `${BOT}/sendMessage`)).toBe(true);
    expect(status).toBe(200);
    expect(data).toEqual({ ok: true, html: "<b>ok</b>", telegramSent: false });
  });


it("#5 keeps the newer Telegram AI preview when the older request finishes last", async () => {
  installTelegram();
  const f = botFixture([daily, archive]);

  const delayed = deferred<ReturnType<typeof plan>>();
  const planner = vi.spyOn(aiConfig, "planConfigFromNaturalLanguage")
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce(plan("second"));

  const expected = { summary: "second", planSeq: 1 };
  const older = say(f, "pause daily");
  try {
    await vi.waitFor(() => expect(planner).toHaveBeenCalledTimes(1));
    await say(f, "pause archive");
    expect(wizard(f).pendingAiPlan).toMatchObject(expected);
  } finally {
    delayed.resolve(plan("first"));
    await older.finally(() => planner.mockRestore());
  }

  expect(wizard(f).pendingAiPlan).toMatchObject(expected);
});

it("#15 shows failure toasts when digest delivery fails and all keepalive checks fail", async () => {
  const ui = await browser();

  net.on("POST", "/api/digest", () =>
    Response.json({ ok: true, html: "<b>ok</b>", telegramSent: false }),
  );
  await ui.run<Promise<void>>("previewOrSendDigest(true)");
  expect(ui.element("toast").textContent).toContain("未能推送");

  net.on("POST", "/api/keepalive", () =>
    Response.json({ ok: true, checkedCount: 2, totalTargets: 2, remainingCount: 0, failedCount: 2, rescued: [] }),
  );
  await ui.run<Promise<void>>("runKeepAlive()");
  expect(ui.element("toast").textContent).toContain("巡检全部失败");
});
});

describe("PR-3 round 8", () => {
  it("F07 keeps the newer preview when the earlier apply finishes", async () => {
    installTelegram();
    const f = botFixture([daily, archive]);
    await say(f, "pause daily");
    const firstId = wizard(f).pendingAiPlan!.planId!;

    const result = { appliedCount: 1, config: config(f) };
    const delayed = deferred<typeof result>();
    const apply = vi.spyOn(aiConfig, "applyAiConfigPlan").mockReturnValueOnce(delayed.promise);
    const applying = click(f, `ai:apply:${firstId}`);
    let secondId: string;
    try {
      await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
      await say(f, "pause archive");
      secondId = wizard(f).pendingAiPlan!.planId!;
    } finally {
      delayed.resolve(result);
      await applying.finally(() => apply.mockRestore());
    }

    expect(secondId).not.toBe(firstId);
    expect(wizard(f).pendingAiPlan).toMatchObject({ planId: secondId, planSeq: 2, applied: false });
  });

  it("F08 clears the PAT prompt when /ai creates a preview", async () => {
    installTelegram();
    const f = botFixture([daily]);
    f.kv.seed(WIZARD, { step: "awaiting_pat", expiresAtMs: NOW + 600_000 });

    await say(f, "/ai pause daily");
    expect(wizard(f).step).toBeUndefined();
    expect(wizard(f).pendingAiPlan).toBeDefined();
  });

  it("F09 returns the digest when Telegram delivery hits a network error", async () => {
    const f = botFixture();
    vi.spyOn(scheduler, "generateLiveDigestHtml").mockResolvedValue("<b>ok</b>");
    net.on("POST", `${BOT}/sendMessage`, () => Promise.reject(new TypeError("network down")));

    const { status, data } = await api(f, "POST", "/api/digest", { sendToTelegram: true });
    expect(net.attempts.some(a => a.url === `${BOT}/sendMessage`)).toBe(true);
    expect(status).toBe(200);
    expect(data).toEqual({ ok: true, html: "<b>ok</b>", telegramSent: false });
    expect(net.handlerErrors).toStrictEqual([new TypeError("network down")]);
    net.handlerErrors.length = 0;
  });
});
