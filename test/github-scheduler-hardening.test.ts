import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DYNAMIC_JOBS_KV_KEY, HUB_STATE_KV_KEY, loadHubConfig } from "../src/config";
import {
  discoverUserWorkflows,
  dispatchWorkflowDetailed,
  extractCleanActionLog,
  extractCleanActionLogDetailed,
  fetchRunLogTail,
  fetchRunLogTailDetailed,
  findMatchingWorkflowRun,
  getLatestWorkflowRun,
  listWorkflowRunsDetailed,
  parseRepoSlug,
  readResponseTailText,
  readResponseTailTextDetailed,
  validateExtractRegex,
  validateWorkflowRef,
  type DispatchOutcome,
  type ExtendedRun,
  type LogFetchState,
  type SubrequestBudget,
} from "../src/github";
import {
  generateLiveDigestHtml,
  runKeepAliveSweep,
  runScheduledTick,
  syncActiveBatchesNow,
  triggerManualBatch,
} from "../src/scheduler";
import type {
  ActiveBatch,
  AppEnv,
  HubConfig,
  HubPersistedState,
  JobConfig,
  JobRunTracker,
  LatestRunSummary,
} from "../src/types";

const NOW = Date.UTC(2025, 0, 6, 12, 0);
const MINUTE = 60_000;
const DAY = 1_440 * MINUTE;
const LOG_LIMIT = 4 * 1024 * 1024;
const API = "https://api.github.com";
const PAT = "test-gh-token";
const BOT = "123456:test-bot-token";
const TELEGRAM = `https://api.telegram.org/bot${BOT}/sendMessage`;
const STATE = HUB_STATE_KV_KEY;
const CONFIG = DYNAMIC_JOBS_KV_KEY;
const DEFERRED = "hub:deferred";
const encoder = new TextEncoder();

type Tracker = JobRunTracker & {
  dispatchOutcome?: DispatchOutcome;
  dispatchRequestStartedAt?: string | number;
  runAttempt?: number;
  rerunFromAttempt?: number;
  rerunTriedAttempt?: number;
  rerunAt?: string;
};

type Summary = LatestRunSummary & {
  runAttempt?: number;
  extractRegexSig?: string;
  logFetchState?: LogFetchState;
  targetKey?: string;
  claimed?: boolean;
  truncated?: boolean;
};

type Batch = Omit<ActiveBatch, "items"> & {
  items: Tracker[];
  digestHtml?: string;
  digestChunksSent?: number;
};

type State = Omit<HubPersistedState, "activeBatches" | "latestRuns"> & {
  activeBatches: Batch[];
  latestRuns: Record<string, Summary>;
};

type Operation = "get" | "put" | "delete";
type Hook = () => void | Promise<void>;

function increment(map: Map<string, number>, key: string): number {
  const count = (map.get(key) ?? 0) + 1;
  map.set(key, count);
  return count;
}

let namespaces: SimulatedKV[];

class SimulatedKV {
  readonly getAttempts = new Map<string, number>();
  readonly putAttempts = new Map<string, number>();
  readonly history: { operation: Operation; key: string; ordinal: number }[] = [];
  deleteAttempts = 0;
  staleReads = 0;

  private readonly before = new Map<string, Hook>();
  private readonly after = new Map<string, Hook>();
  private readonly stale = new Map<string, string | null>();
  private readonly errors = new Map<string, Error>();

  constructor(private readonly values = new Map<string, string>()) {
    namespaces.push(this);
  }

  // Each invocation has its own attempt ledger and shares the persisted bytes.
  fork(): SimulatedKV {
    return new SimulatedKV(this.values);
  }

  seed(key: string, value: unknown): void {
    this.values.set(key, JSON.stringify(value));
  }

  raw(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  inspect<T>(key: string): T {
    const raw = this.raw(key);
    if (raw === null) throw new Error(`Missing fixture ${key}`);
    return JSON.parse(raw) as T;
  }

  beforeGet(key: string, ordinal: number, hook: Hook): void {
    this.before.set(`get/${key}/${ordinal}`, hook);
  }

  afterGet(key: string, ordinal: number, hook: Hook): void {
    this.after.set(`get/${key}/${ordinal}`, hook);
  }

  staleGet(key: string, ordinal: number, raw: string | null): void {
    this.stale.set(`get/${key}/${ordinal}`, raw);
  }

  fail(operation: Operation, key: string, ordinal: number, error: Error): void {
    this.errors.set(`${operation}/${key}/${ordinal}`, error);
  }

  private record(operation: Operation, key: string, ordinal: number): string {
    this.history.push({ operation, key, ordinal });
    const id = `${operation}/${key}/${ordinal}`;
    const error = this.errors.get(id);
    if (error) throw error;
    return id;
  }

  async get<T = unknown>(key: string, mode: "json"): Promise<T | null>;
  async get(key: string, mode?: "text"): Promise<string | null>;
  async get<T>(key: string, mode: "text" | "json" = "text"): Promise<T | string | null> {
    const id = this.record("get", key, increment(this.getAttempts, key));
    const before = this.before.get(id);
    if (before) await before();
    let raw = this.raw(key);
    if (this.stale.has(id)) {
      this.staleReads++;
      raw = this.stale.get(id) ?? null;
    }
    const result = mode === "json" && raw !== null ? JSON.parse(raw) as T : raw;
    const after = this.after.get(id);
    if (after) await after();
    return result;
  }

  async put(key: string, value: string): Promise<void> {
    this.record("put", key, increment(this.putAttempts, key));
    if (typeof value !== "string") throw new TypeError("Expected a raw string KV value");
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.record("delete", key, ++this.deleteAttempts);
    this.values.delete(key);
  }

  get totalPutAttempts(): number {
    return Array.from(this.putAttempts.values()).reduce((sum, n) => sum + n, 0);
  }

  verify(): void {
    expect(this.putAttempts.get(STATE) ?? 0).toBeLessThanOrEqual(1);
    expect(this.deleteAttempts).toBe(0);
    expect(this.getAttempts.get(DEFERRED) ?? 0).toBe(0);
    expect(this.putAttempts.get(DEFERRED) ?? 0).toBe(0);
  }
}

interface Attempt {
  url: string;
  method: string;
  headers: Headers;
  redirect: string | undefined;
  signal: AbortSignal | null;
  body: string | undefined;
}

type Reply = (attempt: Attempt) => Response | Promise<Response>;

class StrictMockFetch {
  readonly attempts: Attempt[] = [];
  readonly unexpected: string[] = [];
  private readonly onceRoutes = new Map<string, Reply[]>();
  private readonly repeatRoutes = new Map<string, Reply>();

  get unexpectedAttempts(): number {
    return this.unexpected.length;
  }

  once(method: string, url: string, reply: Reply): void {
    const key = `${method} ${url}`;
    const queue = this.onceRoutes.get(key) ?? [];
    queue.push(reply);
    this.onceRoutes.set(key, queue);
  }

  on(method: string, url: string, reply: Reply): void {
    this.repeatRoutes.set(`${method} ${url}`, reply);
  }

  matching(method: string, url: string): Attempt[] {
    return this.attempts.filter(a => a.method === method && a.url === url);
  }

  install(): void {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const attempt: Attempt = {
        url: input instanceof Request ? input.url : String(input),
        method: (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase(),
        headers: new Headers(input instanceof Request ? input.headers : init?.headers),
        redirect: init?.redirect ?? (input instanceof Request ? input.redirect : undefined),
        signal: init?.signal ?? (input instanceof Request ? input.signal : null),
        body: typeof init?.body === "string" ? init.body : undefined,
      };
      this.attempts.push(attempt);
      const key = `${attempt.method} ${attempt.url}`;
      if (attempt.redirect !== "manual") {
        this.unexpected.push(`${key} redirect=${String(attempt.redirect)}`);
        throw new Error(`Expected manual redirect handling for ${key}`);
      }
      if (!(attempt.signal instanceof AbortSignal)) {
        this.unexpected.push(`${key} missing signal`);
        throw new Error(`Expected AbortSignal for ${key}`);
      }
      const reply = this.onceRoutes.get(key)?.shift() ?? this.repeatRoutes.get(key);
      if (!reply) {
        this.unexpected.push(key);
        throw new Error(`Unexpected fetch ${key}`);
      }
      if (input instanceof Request && attempt.body === undefined && input.body) {
        attempt.body = await input.clone().text();
      }
      return reply(attempt);
    });
  }

  verify(): void {
    expect(this.unexpectedAttempts, this.unexpected.join("\n")).toBe(0);
    const pending = Array.from(this.onceRoutes)
      .filter(([, replies]) => replies.length > 0)
      .map(([key, replies]) => `${key} (${replies.length})`);
    expect(pending).toEqual([]);
  }
}

class WaitUntilDrainer {
  private readonly pending: Promise<unknown>[] = [];

  waitUntil(task: Promise<unknown>): void {
    this.pending.push(task);
  }

  async drain(): Promise<void> {
    while (this.pending.length > 0) {
      await Promise.all(this.pending.splice(0));
    }
  }
}

let http: StrictMockFetch;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  namespaces = [];
  http = new StrictMockFetch();
  http.install();
});

afterEach(() => {
  try {
    http.verify();
    for (const kv of namespaces) kv.verify();
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

const iso = (ms: number) => new Date(ms).toISOString();

function json(value: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function status(code: number): Response {
  return new Response(null, { status: code });
}

function redirect(code: 301 | 302 | 307, location: string): Response {
  return new Response(null, { status: code, headers: { Location: location } });
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { open, promise };
}

function untilAbort({ signal }: Attempt): Promise<Response> {
  if (!signal) throw new Error("Expected a request signal");
  return new Promise<Response>((_, reject) => {
    const abort = () => reject(new Error("Request aborted"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

function chunked(
  chunks: readonly Uint8Array[],
  options: { holdOpen?: boolean; signal?: AbortSignal | null } = {},
) {
  const waiting = gate();
  const cancelled = vi.fn();
  const counts = { eof: 0 };
  let index = 0;
  let detach = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const signal = options.signal;
      if (!signal) return;
      const abort = () => controller.error(new Error("Stream aborted"));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      detach = () => signal.removeEventListener("abort", abort);
    },
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]!);
      else if (options.holdOpen) waiting.open();
      else {
        counts.eof++;
        detach();
        controller.close();
      }
    },
    cancel(reason) {
      detach();
      cancelled(reason);
    },
  });
  return { response: new Response(stream), cancelled, waiting: waiting.promise, counts };
}

function units(limit: number): SubrequestBudget {
  let used = 0;
  return {
    used: () => used,
    remaining: () => limit - used,
    tryConsume(n = 1) {
      if (!Number.isInteger(n) || n < 1 || used + n > limit) return false;
      used += n;
      return true;
    },
  };
}

function job(id: string, changes: Partial<JobConfig> = {}): JobConfig {
  return {
    id, name: id, repo: "alex_acme/repo", workflow: `${id}.yml`, ref: "main",
    cron: "0 0 1 1 *", timezone: "UTC", keepAlive: false, maxRetries: 0,
    ...changes,
  };
}

function tracker(j: JobConfig, changes: Partial<Tracker> = {}): Tracker {
  return {
    jobId: j.id, jobName: j.name, repo: j.repo, workflow: j.workflow, ref: j.ref ?? "main",
    extractRegex: j.extractRegex, dispatchedAt: iso(NOW - MINUTE),
    dispatchRequestStartedAt: iso(NOW - MINUTE), dispatchOutcome: "accepted",
    status: "dispatched", conclusion: null, redeliverCount: 0, retryCount: 0,
    maxRetries: j.maxRetries ?? 0, timeoutMinutes: 75, ...changes,
  };
}

function batch(id: string, items: Tracker[], changes: Partial<Batch> = {}): Batch {
  return {
    batchId: id, source: "cron", label: id, createdAt: iso(NOW - MINUTE), items, ...changes,
  };
}

function run(id: number, changes: Partial<ExtendedRun> = {}): ExtendedRun {
  return {
    id, status: "completed", conclusion: "success", event: "workflow_dispatch",
    head_branch: "main", run_attempt: 1, created_at: iso(NOW - MINUTE),
    updated_at: iso(NOW), html_url: `https://github.com/alex_acme/repo/actions/runs/${id}`,
    ...changes,
  };
}

function running(id: number, created = NOW - MINUTE): ExtendedRun {
  return run(id, { status: "in_progress", conclusion: null, created_at: iso(created) });
}

interface Harness {
  kv: SimulatedKV;
  env: AppEnv;
}

function fixture(jobs: JobConfig[], changes: Partial<State> = {}, telegram = false): Harness {
  const kv = new SimulatedKV();
  kv.seed(CONFIG, { title: "Scheduler tests", timezone: "UTC", jobs });
  kv.seed(STATE, { firedMap: {}, pausedJobs: [], activeBatches: [], latestRuns: {}, ...changes });
  return {
    kv,
    env: {
      STATE_KV: kv as unknown as AppEnv["STATE_KV"],
      DEFAULT_TIMEZONE: "UTC",
      GITHUB_PAT: PAT,
      ...(telegram ? { TG_BOT_TOKEN: BOT, TG_CHAT_ID: "123456" } : {}),
    },
  };
}

function fork(h: Harness): Harness {
  const kv = h.kv.fork();
  return { kv, env: { ...h.env, STATE_KV: kv as unknown as AppEnv["STATE_KV"] } };
}

const stored = (h: Harness) => h.kv.inspect<State>(STATE);
const config = (h: Harness) => h.kv.inspect<HubConfig>(CONFIG);
const workflowUrl = (j: JobConfig) => `${API}/repos/${j.repo}/actions/workflows/${encodeURIComponent(j.workflow)}`;
const dispatchUrl = (j: JobConfig) => `${workflowUrl(j)}/dispatches`;
const runUrl = (j: JobConfig, id: number) => `${API}/repos/${j.repo}/actions/runs/${id}`;
const jobsUrl = (j: JobConfig, id: number) => `${runUrl(j, id)}/jobs?per_page=10`;
const logUrl = (j: JobConfig, id: number) => `${API}/repos/${j.repo}/actions/jobs/${id}/logs`;
const rerunUrl = (j: JobConfig, id: number) => `${runUrl(j, id)}/rerun-failed-jobs`;
const dispatchList = (j: JobConfig) => `${workflowUrl(j)}/runs?per_page=100&event=workflow_dispatch&branch=main`;
const latestList = (j: JobConfig) => `${workflowUrl(j)}/runs?per_page=100&branch=main`;
const targetKey = (j: JobConfig) => JSON.stringify([j.repo.toLowerCase(), j.workflow, j.ref ?? "main"]);
const params = (j: JobConfig) => ({ pat: PAT, repo: j.repo, workflow: j.workflow });
const logParams = (j: JobConfig, runId: number) => ({ pat: PAT, repo: j.repo, runId, maxLines: 4 });

function serveJobs(j: JobConfig, runId: number, jobId: number): void {
  http.once("GET", jobsUrl(j, runId), () => json({
    jobs: [{ id: jobId, name: "build", status: "completed", conclusion: "success" }],
  }));
}

function payload(a: Attempt): { text: string; parse_mode?: string; chat_id?: string } {
  return JSON.parse(a.body ?? "") as { text: string; parse_mode?: string; chat_id?: string };
}

function sync(h: Harness, at = NOW) {
  vi.setSystemTime(at);
  return syncActiveBatchesNow(h.env, at);
}

async function tick(h: Harness, at = NOW, options?: Parameters<typeof runScheduledTick>[2]) {
  vi.setSystemTime(at);
  const start = http.attempts.length;
  const drainer = new WaitUntilDrainer();
  const result = runScheduledTick(h.env, at, options);
  drainer.waitUntil(result);
  await drainer.drain();
  const summary = await result;
  expect(summary.ok).toBe(true);
  expect(summary.subrequestsUsed).toBe(http.attempts.length - start);
  expect(summary.subrequestsUsed).toBeLessThanOrEqual(40);
  expect(h.kv.totalPutAttempts).toBe(summary.kvWritten ? 1 : 0);
  return summary;
}

describe("G1 repository and workflow references", () => {
  it("validates repository segments and workflow references [PR2-D4] [F10] [V7-F02]", () => {
    for (const name of ["repo", ".github", ".dotfiles"]) {
      expect(parseRepoSlug(`alex_acme/${name}`)).toEqual({ owner: "alex_acme", name });
    }
    for (const slug of [
      "alex_acme/.", "alex_acme/..", "alex_acme/repo.", "alex_acme/a/b",
      "alex_acme/a\\b", "alex_acme/re\u0001po", "alex_acme/\ud800", "/repo",
    ]) {
      expect(() => parseRepoSlug(slug)).toThrow(/repo slug/i);
    }
    for (const good of ["Daily Build.yml", "123456", "build #1?.yml"]) {
      expect(validateWorkflowRef(good)).toBe(good);
    }
    for (const bad of [".", "..", "a/b", "a\\b", "a\u0000b", "a\u007fb", "a\ud800b", "\udfff"]) {
      expect(() => validateWorkflowRef(bad)).toThrow(/workflow reference/i);
    }
  });

  it("preserves the three-field request and the fourth ref field with per_page first [F12]", async () => {
    const repo = "alex_acme/.github";
    const prefix = `${API}/repos/alex_acme/.github/actions/workflows`;
    http.once("GET", `${prefix}/Daily%20Build.yml/runs?per_page=1`, () => json({ workflow_runs: [run(1)] }));
    http.once("GET", `${prefix}/123456/runs?per_page=100&branch=release%2Fqa`, () => json({
      workflow_runs: [run(2), run(3, { head_branch: "release/qa" })],
    }));
    http.once("GET", `${prefix}/build%20%231%3F.yml/runs?per_page=1`, () => json({ workflow_runs: [run(4)] }));

    expect((await getLatestWorkflowRun({ pat: PAT, repo, workflow: "Daily Build.yml" }))?.id).toBe(1);
    expect((await getLatestWorkflowRun({ pat: PAT, repo, workflow: "123456", ref: "refs/heads/release/qa" }))?.id).toBe(3);
    expect((await getLatestWorkflowRun({ pat: PAT, repo, workflow: "build #1?.yml" }))?.id).toBe(4);
    expect(http.attempts).toHaveLength(3);
  });
});

describe("G2 regex validation and log windows", () => {
  it("enforces deterministic regex syntax and repetition boundaries [PR2-D5] [PR5-T1] [V7-F03]", () => {
    const accepted = [
      "a".repeat(256), "a{128}", "a+b+c+", "a.*b", "([a+])+",
      "ERROR|WARN", "sha256=[a-f0-9]{64}", String.raw`(?:ERROR|WARN):\s+\S+`, "(?:a|b)?",
    ];
    const rejected = [
      "a".repeat(257), "a{129}", "a+b+c+d+", "a.*b.*c", String.raw`(\[a+)+`,
      String.raw`(a)\1`, String.raw`(a)\10`, String.raw`(?<n>a)\k<n>`,
      "(?=a)b", "(?!a)b", "(?<=a)b", "(?<!a)b", "(a|aa)+b",
      "([a-z]|[a-z0-9])+!", "(.*a){10}", "a.*a.*a.*a.*b", "a*a*a*a*b",
    ];
    for (const pattern of accepted) expect(validateExtractRegex(pattern).ok, pattern).toBe(true);
    for (const pattern of rejected) {
      expect(validateExtractRegex(pattern), pattern).toMatchObject({ ok: false, reason: expect.any(String) });
    }
  });

  it("scans only the last 1000 cleaned lines of a 1201-line log [PR2-D6] [F03]", () => {
    const normal = Array.from({ length: 1200 }, (_, i) => `normal ${i + 1}`.padEnd(32, "."));
    const result = extractCleanActionLogDetailed(["ERROR: outside window", ...normal].join("\n"), {
      extractRegex: "^ERROR:", maxLines: 1000, maxRegexInspectChars: 32_000,
    });
    expect(result.text.split("\n")).toEqual(normal.slice(-1000));
    expect(result.truncated).toBeUndefined();
  });

  it("retains the first matched error when a 950-line log reaches the scan budget", () => {
    const normal = Array.from({ length: 949 }, (_, i) => `normal ${i + 1}`.padEnd(32, "."));
    const raw = ["ERROR: upload failed", ...normal].join("\n");
    expect(raw.length).toBeGreaterThan(30_000);
    expect(raw.length).toBeLessThan(32_000);
    const result = extractCleanActionLogDetailed(raw, {
      extractRegex: "^ERROR:", maxLines: 4, maxRegexInspectChars: 30_000,
    });
    expect(result.truncated).toBe(true);
    const lines = result.text.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("ERROR: upload failed");
    expect(lines[1]).toMatch(/预算上限/);
  });

  it("bounds cleaned lines at 4096 characters and regex inspection at 512", () => {
    for (const length of [4096, 4097]) {
      expect(extractCleanActionLog("a".repeat(length), 1)).toBe("a".repeat(4096));
    }
    const at512 = `${"a".repeat(511)}X retained detail`;
    const at513 = `${"b".repeat(512)}X`;
    expect(extractCleanActionLogDetailed(`${at512}\n${at513}\nnormal`, {
      extractRegex: "X", maxLines: 3,
    }).text).toBe(at512);

    const noise = `[command]${"runner detail ".repeat(10_000)}`;
    expect(extractCleanActionLogDetailed(`${noise}\nfinal line`, { forDigest: true }).text).toBe("final line");
  });

  it("reports rejected legacy regexes in both the cleaner and the downloaded result [FIX-09]", async () => {
    const raw = "line one\nline two\nline three";
    const result = extractCleanActionLogDetailed(raw, 2, "(a|aa)+");
    expect(result.regexRejected).toBe(true);
    expect(result.text).toContain("extractRegex 已跳过");
    expect(result.text.endsWith("\nline two\nline three")).toBe(true);
    expect(extractCleanActionLog(raw, 2, "(a|aa)+")).toBe(result.text);

    const j = job("legacy-regex");
    serveJobs(j, 10, 11);
    http.once("GET", logUrl(j, 11), () => new Response(raw));
    expect(await fetchRunLogTailDetailed({ ...logParams(j, 10), maxLines: 2, extractRegex: "(a|aa)+" }))
      .toMatchObject({ text: result.text, regexRejected: true, logFetchState: "regexRejected" });
  });
});

describe("G3 response bodies and controlled redirects", () => {
  it("preserves the final unterminated line across 256 chunks totaling 770 bytes [PR2-D8] [F17]", async () => {
    const chunks = Array.from({ length: 255 }, () => encoder.encode("ok\n"));
    chunks.push(encoder.encode("FINAL"));
    const body = chunked(chunks);
    expect(await readResponseTailTextDetailed(body.response, 770)).toEqual({
      text: `${"ok\n".repeat(255)}FINAL`, truncated: false,
    });
    expect(body.counts.eof).toBe(1);
  });

  it("probes EOF at exactly 4 MiB and strips a partial UTF-8 character one byte over [F13]", async () => {
    const exact = new Uint8Array(LOG_LIMIT).fill(0x61);
    const first = chunked([exact]);
    const full = await readResponseTailText(first.response);
    expect(full.truncated).toBe(false);
    expect(full.text === "a".repeat(LOG_LIMIT)).toBe(true);
    expect(first.counts.eof).toBe(1);

    const prefix = exact.slice();
    prefix.set([0xe2, 0x82, 0xac]);
    const second = chunked([prefix, Uint8Array.of(0x5a)]);
    const tail = await readResponseTailTextDetailed(second.response);
    expect(tail.truncated).toBe(true);
    expect(tail.text === `${"a".repeat(LOG_LIMIT - 3)}Z`).toBe(true);
    expect(second.counts.eof).toBe(1);
    const lines = chunked([encoder.encode("drop\nA"), encoder.encode("\nFINAL")]);
    expect(await readResponseTailText(lines.response, 8)).toEqual({ text: "A\nFINAL", truncated: true });
  });

  it("cancels a stalled reader at its 12-second deadline and releases its lock [PR3-D10]", async () => {
    const j = job("stalled");
    serveJobs(j, 20, 21);
    // This source leaves its read pending until the consumer cancels it.
    const body = chunked([encoder.encode("last available line")], { holdOpen: true });
    http.once("GET", logUrl(j, 21), () => body.response);
    const pending = fetchRunLogTailDetailed(logParams(j, 20));
    await body.waiting;
    const signal = http.matching("GET", logUrl(j, 21))[0]!.signal;
    await vi.advanceTimersByTimeAsync(11_999);
    expect(signal?.aborted).toBe(false);
    expect(body.cancelled).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({
      text: "last available line", truncated: true, logFetchState: "error",
    });
    expect(signal?.aborted).toBe(true);
    expect(body.cancelled).toHaveBeenCalledTimes(1);
    expect(body.response.body?.locked).toBe(false);
  });

  it("follows one same-origin API 301 or 307 with authorization [PR2-D9] [V7-F08]", async () => {
    const j = job("moved");
    for (const code of [301, 307] as const) {
      const first = `${workflowUrl(j)}/runs?per_page=1`;
      const moved = `${API}/repositories/123/actions/workflows/${code}/runs?per_page=1`;
      http.once("GET", first, () => redirect(code, moved));
      http.once("GET", moved, () => json({ workflow_runs: [run(code)] }));
      expect((await getLatestWorkflowRun(params(j)))?.id).toBe(code);
      const hops = http.attempts.slice(-2);
      expect(hops.map(a => a.url)).toEqual([first, moved]);
      expect(hops.map(a => new Headers(a.headers).get("Authorization"))).toEqual([`Bearer ${PAT}`, `Bearer ${PAT}`]);
    }
  });

  it("stops at the second same-origin redirect and rejects an external API redirect", async () => {
    const j = job("redirect-limit");
    const first = `${workflowUrl(j)}/runs?per_page=100`;
    const second = `${API}/repositories/7/runs`;
    http.once("GET", first, () => redirect(301, second));
    http.once("GET", second, () => redirect(307, `${API}/repositories/8/runs`));
    expect(await listWorkflowRunsDetailed(params(j))).toMatchObject({ ok: false, status: 307, runs: [] });
    http.once("GET", first, () => redirect(302, "https://downloads.example.test/runs"));
    expect(await listWorkflowRunsDetailed(params(j))).toMatchObject({ ok: false, status: 302, runs: [] });
    expect(http.attempts.map(a => a.url)).toEqual([first, second, first]);
  });

  it("follows two signed HTTPS download hops without forwarding API credentials", async () => {
    const j = job("signed");
    const first = "https://logs.example.test/object?ticket=test";
    const second = "https://storage.example.test/final?ticket=test";
    serveJobs(j, 30, 31);
    http.once("GET", logUrl(j, 31), () => redirect(302, first));
    http.once("GET", first, () => redirect(307, second));
    http.once("GET", second, a => chunked([encoder.encode("done")], { signal: a.signal }).response);
    expect(await fetchRunLogTailDetailed(logParams(j, 30))).toMatchObject({ text: "done", logFetchState: "fetched" });
    expect(http.attempts.map(a => a.url)).toEqual([jobsUrl(j, 30), logUrl(j, 31), first, second]);
    expect(http.attempts.map(a => new Headers(a.headers).get("Authorization")))
      .toEqual([`Bearer ${PAT}`, `Bearer ${PAT}`, null, null]);
  });

  it("rejects a third signed download hop", async () => {
    const j = job("signed-limit");
    const a = "https://a.example.test/log";
    const b = "https://b.example.test/log";
    serveJobs(j, 32, 33);
    http.once("GET", logUrl(j, 33), () => redirect(302, a));
    http.once("GET", a, () => redirect(301, b));
    http.once("GET", b, () => redirect(307, "https://c.example.test/log"));
    expect(await fetchRunLogTailDetailed(logParams(j, 32))).toMatchObject({ text: "", logFetchState: "error" });
    expect(http.attempts.map(attempt => attempt.url)).toEqual([jobsUrl(j, 32), logUrl(j, 33), a, b]);
  });

  it.each([
    "http://logs.example.test/object", "https://localhost/object", "https://a.localhost/object",
    "https://127.0.0.1/object", "https://10.0.0.1/object", "https://192.168.1.2/object",
    "https://[::1]/object", "https://user:sample@logs.example.test/object",
  ])("rejects the signed redirect destination %s before fetching it", async destination => {
    const j = job("destination");
    const first = "https://first.example.test/log";
    serveJobs(j, 34, 35);
    http.once("GET", logUrl(j, 35), () => redirect(302, first));
    http.once("GET", first, () => redirect(307, destination));
    expect(await fetchRunLogTailDetailed(logParams(j, 34))).toMatchObject({ logFetchState: "error", text: "" });
    expect(http.attempts.map(a => a.url)).toEqual([jobsUrl(j, 34), logUrl(j, 35), first]);
    expect(http.attempts[2]!.headers.has("Authorization")).toBe(false);
  });

  it("charges each redirect hop before fetching the next URL", async () => {
    const j = job("last-unit");
    const url = `${workflowUrl(j)}/runs?per_page=100`;
    for (const code of [301, 302] as const) {
      const budget = units(1);
      http.once("GET", url, () => redirect(code, `${API}/repositories/9/runs`));
      expect(await listWorkflowRunsDetailed({ ...params(j), budget })).toMatchObject({
        ok: false, budgetExhausted: true, runs: [],
      });
      expect(budget.used()).toBe(1);
    }
    const budget = units(2);
    serveJobs(j, 36, 37);
    http.once("GET", logUrl(j, 37), () => redirect(302, "https://logs.example.test/object"));
    expect(await fetchRunLogTailDetailed({ ...logParams(j, 36), budget })).toMatchObject({ logFetchState: "deferred" });
    expect(budget.used()).toBe(2);
    expect(http.attempts.map(a => a.url)).toEqual([url, url, jobsUrl(j, 36), logUrl(j, 37)]);
  });
});

const reposUrl = (page: number, size: number) =>
  `${API}/user/repos?per_page=${size}&page=${page}&sort=updated&affiliation=owner`;

describe("G4 workflow discovery", () => {
  it("propagates network, server and JSON errors from the repository list [PR2-D10] [F12]", async () => {
    const replies: Reply[] = [
      () => { throw new TypeError("network unavailable"); },
      () => status(503),
      () => new Response("{"),
      () => json({ repositories: [] }),
    ];
    for (const reply of replies) {
      http.once("GET", reposUrl(1, 12), reply);
      const result = discoverUserWorkflows({ pat: PAT, managedKeys: new Set() });
      await expect(result).rejects.toBeInstanceOf(Error);
      await expect(result).rejects.toThrow(/\/user\/repos/);
    }
    expect(http.attempts).toHaveLength(replies.length);
  });

  it("reports a repository-list timeout as an Error [V7-F08]", async () => {
    const entered = gate();
    http.once("GET", reposUrl(1, 12), a => { entered.open(); return untilAbort(a); });
    const result = discoverUserWorkflows({ pat: PAT, managedKeys: new Set() });
    const failure = expect(result).rejects.toThrow(/\/user\/repos.*timed out/i);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(12_000);
    await failure;
    expect(http.attempts[0]!.signal?.aborted).toBe(true);
  });

  it("follows pagination metadata and deduplicates repository names without case sensitivity", async () => {
    const repo = { full_name: "Alex_Acme/Build", private: true, default_branch: "stable" };
    http.once("GET", reposUrl(1, 3), () => json([repo, { ...repo, full_name: "ALEX_ACME/BUILD" }], 200, {
      Link: `<${reposUrl(2, 3)}>; rel="next"`,
    }));
    http.once("GET", `${API}/repos/Alex_Acme/Build/actions/workflows?per_page=10`, () => json({
      workflows: [
        { name: "Daily Build", path: ".github/workflows/Daily Build.yml" },
        { name: "CI", path: ".github/workflows/ci.yaml" },
        { name: "Nested", path: ".github/workflows/nested/other.yml" },
      ],
    }));
    const managedKeys = new Set(["alex_acme/BUILD#Daily Build.yml"]);
    const first = await discoverUserWorkflows({ pat: PAT, managedKeys, page: 1, perPage: 3 });
    expect(first).toMatchObject({ scannedRepos: 1, page: 1, perPage: 3, hasMore: true, nextPage: 2 });
    expect(first.candidates).toHaveLength(2);
    expect(first.candidates[0]).toMatchObject({
      repo: repo.full_name, workflowFile: "Daily Build.yml", repoPrivate: true,
      defaultBranch: "stable", alreadyManaged: true,
    });
    expect(first.candidates[1]).toMatchObject({ workflowFile: "ci.yaml", alreadyManaged: false, likelyCi: true });
    http.once("GET", reposUrl(2, 3), () => json([], 200, { Link: `<${reposUrl(1, 3)}>; rel="prev"` }));
    expect(await discoverUserWorkflows({ pat: PAT, managedKeys, page: first.nextPage!, perPage: 3 }))
      .toMatchObject({ candidates: [], scannedRepos: 0, page: 2, hasMore: false, nextPage: null });
  });

  it("normalizes nonfinite page values before constructing a request", async () => {
    for (const [page, perPage] of [[NaN, Infinity], [Infinity, -Infinity], [-Infinity, NaN]] as const) {
      http.once("GET", reposUrl(1, 12), () => json([]));
      expect(await discoverUserWorkflows({ pat: PAT, managedKeys: new Set(), page, perPage }))
        .toMatchObject({ page: 1, perPage: 12, scannedRepos: 0, hasMore: false });
    }
    http.once("GET", reposUrl(2, 18), () => json([]));
    expect(await discoverUserWorkflows({ pat: PAT, managedKeys: new Set(), page: 2.9, maxRepos: 99 }))
      .toMatchObject({ page: 2, perPage: 18 });
  });
});

describe("G5 Cron persistence and invocation budgets", () => {
  it("writes once on an active tick and leaves an idle tick write-free [PR3-C1] [PR3-C2] [PR5-D1] [F01]", async () => {
    const j = job("daily", { cron: "0 12 * * *" });
    const h = fixture([j]);
    http.once("POST", dispatchUrl(j), () => status(204));
    expect(await tick(h)).toMatchObject({ dispatchedJobs: [j.id], kvWritten: true, subrequestsUsed: 1 });
    expect(stored(h).firedMap[j.id]).toBe(NOW);
    expect(stored(h).activeBatches[0]!.items[0]).toMatchObject({ jobId: j.id, dispatchOutcome: "accepted" });
    const idle = fork(h);
    expect(await tick(idle, NOW + 1000)).toMatchObject({ dispatchedJobs: [], kvWritten: false, subrequestsUsed: 0 });
    expect(idle.kv.totalPutAttempts).toBe(0);
  });

  it("bounds the KV ledger across 288 five-minute ticks with a real dispatch and settlement [F13] [V7-F06]", async () => {
    const j = job("daily-ledger", { cron: "0 12 * * *" });
    const root = fixture([j], {}, true);
    http.once("POST", dispatchUrl(j), () => status(204));
    http.once("GET", dispatchList(j), () => json({
      workflow_runs: [run(101, { created_at: iso(NOW), updated_at: iso(NOW + MINUTE) })],
    }));
    http.once("GET", jobsUrl(j, 101), () => status(404));
    http.once("POST", TELEGRAM, () => json({ ok: true }));
    const ledger: number[] = [];
    const dispatched: string[] = [];
    let completed = 0;
    for (let i = 0; i < 288; i++) {
      const h = fork(root);
      const result = await tick(h, NOW + i * 5 * MINUTE);
      ledger.push(h.kv.totalPutAttempts);
      dispatched.push(...result.dispatchedJobs);
      completed += result.completedBatches;
    }
    expect(ledger).toHaveLength(288);
    expect(ledger.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(288);
    expect(ledger.filter(n => n === 1)).toHaveLength(2);
    expect(dispatched).toEqual([j.id]);
    expect(completed).toBe(1);
    expect(stored(root).latestRuns[j.id]).toMatchObject({ runId: 101, conclusion: "success" });
    expect(stored(root).activeBatches).toEqual([]);
  }, 30_000);

  it("drains a burst across two ticks in oldest-minute order inside the six-minute window [PR3-D7]", async () => {
    const oldest = job("z-oldest", { cron: "55 11 * * *" });
    const outside = job("outside", { cron: "54 11 * * *" });
    const fresh = job("a-new", { cron: "4 12 * * *" });
    const burst = Array.from({ length: 46 }, (_, i) => job(`burst-${String(i).padStart(2, "0")}`, { cron: "0 12 * * *" }));
    const order = [oldest, ...burst, fresh];
    const root = fixture([fresh, ...burst.slice().reverse(), outside, oldest]);
    for (const [i, j] of order.entries()) {
      http.once("POST", dispatchUrl(j), () => status(204));
      http.on("GET", dispatchList(j), () => json({ workflow_runs: [running(200 + i, NOW)] }));
    }
    const first = await tick(root);
    const second = await tick(fork(root), NOW + 5 * MINUTE);
    expect(first.dispatchedJobs).toEqual(order.slice(0, 40).map(j => j.id));
    expect(second.dispatchedJobs).toEqual(order.slice(40).map(j => j.id));
    expect(http.attempts.filter(a => a.method === "POST").map(a => a.url)).toEqual(order.map(dispatchUrl));
    const fired = stored(root).firedMap;
    expect(fired[oldest.id]).toBe(NOW - 5 * MINUTE);
    expect(fired[outside.id]).toBeUndefined();
    expect(fired[fresh.id]).toBe(NOW + 4 * MINUTE);
    for (const j of burst) expect(fired[j.id]).toBe(NOW);
  });

  it("commits completed dispatches when the fake clock reaches the 20_000 ms soft deadline", async () => {
    const jobs = ["a", "b", "c"].map(id => job(id, { cron: "0 12 * * *" }));
    const h = fixture(jobs);
    h.kv.beforeGet(CONFIG, 3, () => { vi.setSystemTime(NOW + 19_999); });
    h.kv.beforeGet(CONFIG, 4, () => { vi.setSystemTime(NOW + 20_000); });
    for (const j of jobs.slice(0, 2)) http.once("POST", dispatchUrl(j), () => status(204));
    expect(await tick(h)).toMatchObject({ dispatchedJobs: ["a", "b"], kvWritten: true, subrequestsUsed: 2 });
    expect(stored(h).firedMap).toEqual({ a: NOW, b: NOW });
    expect(stored(h).activeBatches.flatMap(b => b.items.map(t => t.jobId))).toEqual(["a", "b"]);
  });

  it("counts HTML 400 and plain-text fallback requests and resumes a multi-chunk digest", async () => {
    const due = ["due-a", "due-b"].map(id => job(id, { cron: "0 12 * * *" }));
    const done = job("already-settled");
    const text = "completed line\n".repeat(5_400);
    const ready = batch("ready", [tracker(done, { status: "completed", conclusion: "success" })], {
      digestHtml: `<b>${text}</b>`,
    });
    const h = fixture([...due, done], { activeBatches: [ready] }, true);
    for (const j of due) http.once("POST", dispatchUrl(j), () => status(204));
    http.on("POST", TELEGRAM, a => payload(a).parse_mode === "HTML"
      ? json({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }, 400)
      : json({ ok: true }));

    const first = await tick(h);
    expect(first.dispatchedJobs).toEqual(due.map(j => j.id));
    expect(first.subrequestsUsed).toBe(40);
    expect(http.attempts.length).toBeLessThan(50);
    expect(first.completedBatches).toBe(0);
    expect(stored(h).activeBatches.find(b => b.batchId === "ready")?.digestChunksSent).toBe(19);

    const second = await tick(fork(h), NOW + 1000);
    expect(second.completedBatches).toBe(1);
    expect(stored(h).activeBatches.some(b => b.batchId === "ready")).toBe(false);
    const messages = http.matching("POST", TELEGRAM).map(payload);
    expect(messages.length % 2).toBe(0);
    const delivered: string[] = [];
    for (let i = 0; i < messages.length; i += 2) {
      expect(messages[i]!.parse_mode).toBe("HTML");
      expect(messages[i + 1]!.parse_mode).toBeUndefined();
      expect(messages[i + 1]!.text).toBe(messages[i]!.text.replace(/<\/?b>/g, ""));
      delivered.push(messages[i + 1]!.text);
    }
    expect(delivered.join("") === text).toBe(true);
  });

  it("records a failed state write and allows the next invocation to persist settlement", async () => {
    const j = job("persist");
    const h = fixture([j], { activeBatches: [batch("done", [tracker(j, { status: "completed", conclusion: "success" })])] });
    const original = h.kv.raw(STATE);
    h.kv.fail("put", STATE, 1, new Error("KV write unavailable"));
    await expect(tick(h)).rejects.toThrow("KV write unavailable");
    expect(h.kv.putAttempts.get(STATE)).toBe(1);
    expect(h.kv.raw(STATE)).toBe(original);
    expect(await tick(fork(h))).toMatchObject({ completedBatches: 1, kvWritten: true });
    expect(stored(h).activeBatches).toEqual([]);
  });
});

describe("G6 concurrent state reconciliation", () => {
  it("merges Point A pause, manual dispatch and keepalive progress without regressing latestRuns [PR3-D6] [PR3-D12] [F01]", async () => {
    const old = job("tracked");
    const paused = job("paused");
    const manual = job("manual");
    const keep = job("keep", { keepAlive: true });
    const next = job("next", { keepAlive: true });
    const h = fixture([old, paused, manual, keep, next], {
      activeBatches: [batch("old", [tracker(old, { status: "running", runId: 301 })])],
    });
    const newer: Summary = {
      jobId: old.id, runId: 302, status: "completed", conclusion: "success",
      finishedAt: iso(NOW + MINUTE), summary: "newer result", targetKey: targetKey(old),
    };
    http.once("GET", runUrl(old, 301), () => json(run(301)));
    http.once("GET", jobsUrl(old, 301), () => status(404));
    http.once("POST", dispatchUrl(manual), () => status(204));
    http.once("GET", workflowUrl(keep), () => json({ state: "active" }));
    let manualId = "";

    h.kv.afterGet(STATE, 1, async () => {
      const editor = fork(h);
      const value = (await editor.kv.get<State>(STATE, "json"))!;
      value.pausedJobs.push(paused.id);
      value.latestRuns[old.id] = newer;
      await editor.kv.put(STATE, JSON.stringify(value));

      const dispatch = await triggerManualBatch({ env: fork(h).env, jobs: [manual], source: "http", nowMs: NOW });
      expect(dispatch.accepted).toBe(1);
      manualId = dispatch.batch.batchId;
      const sweep = await runKeepAliveSweep(fork(h).env, config(h), NOW, { batchSize: 1 });
      expect(sweep).toMatchObject({ checkedCount: 1, remainingCount: 1 });
    });

    expect(await sync(h)).toEqual({ completedBatches: 1, activeRemaining: 0 });
    const state = stored(h);
    expect(state.pausedJobs).toEqual([paused.id]);
    expect(state.activeBatches.find(b => b.batchId === manualId)?.items[0]?.jobId).toBe(manual.id);
    expect(state.activeBatches.find(b => b.batchId === "old")?.items[0]).toMatchObject({ status: "completed", runId: 301 });
    expect(state.latestRuns[old.id]).toEqual(newer);
    expect(state.lastKeepAliveAt).toBe(iso(NOW));
    expect(state.keepAliveCursor).toBe(1);
    expect(h.kv.history.filter(e => e.key === STATE).map(e => `${e.operation}${e.ordinal}`))
      .toEqual(["get1", "get2", "put1"]);
  });

  it("delivers exactly one settled digest on the Cron tick after concurrent manual sync [PR3-D13] [V7-F06] [FIX-10]", async () => {
    const ready = job("settle-on-sync");
    const manual = job("new-manual");
    const h = fixture([ready, manual], {
      activeBatches: [batch("to-settle", [tracker(ready, { status: "running", runId: 303 })])],
    }, true);
    http.once("POST", dispatchUrl(manual), () => status(204));
    http.once("GET", runUrl(ready, 303), () => json(run(303)));
    http.once("GET", jobsUrl(ready, 303), () => status(404));
    http.once("POST", TELEGRAM, () => json({ ok: true }));
    h.kv.beforeGet(STATE, 2, async () => {
      expect(await sync(fork(h))).toEqual({ completedBatches: 1, activeRemaining: 0 });
      expect(http.matching("POST", TELEGRAM)).toHaveLength(0);
      expect(stored(h).activeBatches[0]!.items[0]!.status).toBe("completed");
    });

    const manualResult = await triggerManualBatch({ env: h.env, jobs: [manual], source: "telegram", nowMs: NOW });
    expect(manualResult.accepted).toBe(1);
    expect(stored(h).activeBatches).toHaveLength(2);
    expect(http.matching("POST", TELEGRAM)).toHaveLength(0);
    expect(await tick(fork(h), NOW + 1000)).toMatchObject({ completedBatches: 1, activeBatchesRemaining: 1 });
    expect(stored(h).activeBatches.map(b => b.batchId)).toEqual([manualResult.batch.batchId]);
    expect(stored(h).latestRuns[ready.id]).toMatchObject({ runId: 303, status: "completed" });
    expect(await tick(fork(h), NOW + 2000)).toMatchObject({ completedBatches: 0, kvWritten: false });
    const sent = http.matching("POST", TELEGRAM);
    expect(sent).toHaveLength(1);
    expect(payload(sent[0]!)).toMatchObject({ parse_mode: "HTML", chat_id: "123456", text: expect.any(String) });
    expect(payload(sent[0]!).text.length).toBeGreaterThan(0);
  });

  it("bounds local progress when Point B serves a stale second state read", async () => {
    const j = job("local");
    const known = job("already-paused");
    const concurrent = job("concurrent");
    const h = fixture([j, known, concurrent], { pausedJobs: [known.id], firedMap: { local: NOW - DAY } });
    const stale = h.kv.raw(STATE);
    h.kv.afterGet(STATE, 1, async () => {
      const peer = fork(h);
      const value = (await peer.kv.get<State>(STATE, "json"))!;
      value.pausedJobs.push(concurrent.id);
      await peer.kv.put(STATE, JSON.stringify(value));
      expect(stored(peer).pausedJobs).toContain(concurrent.id);
    });
    h.kv.staleGet(STATE, 2, stale);
    http.once("POST", dispatchUrl(j), () => status(204));
    const result = await triggerManualBatch({ env: h.env, jobs: [j], source: "http", nowMs: NOW });
    expect(result).toMatchObject({ ok: true, accepted: 1, unattempted: 0 });
    expect(h.kv.staleReads).toBe(1);
    expect(h.kv.getAttempts.get(STATE)).toBe(2);
    expect(h.kv.putAttempts.get(STATE)).toBe(1);
    // An eventually consistent read can guarantee preservation only of visible state.
    expect(stored(h).pausedJobs).toContain(known.id);
    expect(stored(h).firedMap[j.id]).toBe(NOW - DAY);
    expect(stored(h).activeBatches.map(b => b.batchId)).toEqual([result.batch.batchId]);
    expect(await tick(fork(h), NOW + 1000)).toMatchObject({ dispatchedJobs: [], kvWritten: false });
    expect(http.attempts).toHaveLength(1);
  });
});

describe("G7 dispatch outcomes, redelivery and attribution", () => {
  it("classifies definitive and ambiguous HTTP dispatch responses [PR2-D2] [PR3-D1] [F08]", async () => {
    const j = job("classify");
    for (const [codes, outcome] of [
      [[200, 201, 204], "accepted"],
      [[400, 401, 403, 404, 422], "dispatch_failed"],
      [[502, 504], "indeterminate"],
    ] as const) {
      for (const code of codes) {
        http.once("POST", dispatchUrl(j), () => status(code));
        expect(await dispatchWorkflowDetailed({ ...params(j), ref: "main" })).toMatchObject({
          outcome, status: code, startedAtMs: NOW,
        });
      }
    }
    expect(http.attempts.every(a => JSON.parse(a.body!).ref === "main")).toBe(true);
  });

  it.each(["502", "504", "timeout", "network"] as const)(
    "keeps an indeterminate %s dispatch single and records a missed run after ten minutes",
    async mode => {
      const j = job("uncertain", { maxRetries: 2 });
      const h = fixture([j]);
      const entered = gate();
      http.once("POST", dispatchUrl(j), a => {
        entered.open();
        if (mode === "network") throw new TypeError("network unavailable");
        if (mode === "timeout") return untilAbort(a);
        return status(Number(mode));
      });
      const pending = triggerManualBatch({ env: h.env, jobs: [j], source: "http", nowMs: NOW });
      await entered.promise;
      if (mode === "timeout") await vi.advanceTimersByTimeAsync(12_000);
      expect(await pending).toMatchObject({ ok: true, indeterminate: 1, accepted: 0, failed: 0 });
      expect(stored(h).activeBatches[0]!.items[0]).toMatchObject({
        dispatchOutcome: "indeterminate", dispatchRequestStartedAt: iso(NOW),
      });
      http.on("GET", dispatchList(j), () => json({ workflow_runs: [] }));
      expect(await sync(fork(h), NOW + 4 * MINUTE)).toMatchObject({ activeRemaining: 1 });
      expect(await sync(fork(h), NOW + 10 * MINUTE)).toMatchObject({ completedBatches: 1 });
      expect(stored(h).activeBatches[0]!.items[0]).toMatchObject({ status: "missed", redeliverCount: 0, retryCount: 0 });
      expect(stored(h).latestRuns[j.id]?.status).toBe("missed");
      expect(http.attempts.filter(a => a.method === "POST").map(a => a.url)).toEqual([dispatchUrl(j)]);
    },
  );

  it("settles an attributed failed run without rerunning an indeterminate dispatch [V7-F08]", async () => {
    const j = job("indeterminate-run", { maxRetries: 2 });
    const h = fixture([j], { activeBatches: [batch("uncertain", [tracker(j, { dispatchOutcome: "indeterminate" })])] });
    http.once("GET", dispatchList(j), () => json({ workflow_runs: [run(401, { conclusion: "failure" })] }));
    http.once("GET", jobsUrl(j, 401), () => status(404));
    expect(await sync(h)).toMatchObject({ completedBatches: 1 });
    expect(stored(h).latestRuns[j.id]).toMatchObject({ runId: 401, status: "completed", conclusion: "failure" });
    expect(stored(h).activeBatches[0]!.items[0]!.retryCount).toBe(0);
    expect(http.attempts.filter(a => a.method === "POST")).toHaveLength(0);
  });

  it.each(["empty", "yesterday", "full page", "HTTP 500", "HTTP 403"] as const)(
    "uses the accepted-dispatch redelivery evidence for %s",
    async evidence => {
      const j = job("accepted");
      const h = fixture([j]);
      const eligible = evidence === "empty" || evidence === "yesterday";
      http.once("POST", dispatchUrl(j), () => status(204));
      if (eligible) http.once("POST", dispatchUrl(j), () => status(204));
      const original = await triggerManualBatch({ env: h.env, jobs: [j], source: "http", nowMs: NOW });
      expect(original.accepted).toBe(1);
      const yesterday = (i: number) => run(410 + i, { created_at: iso(NOW - DAY) });
      http.on("GET", dispatchList(j), () => {
        if (evidence === "HTTP 500") return status(500);
        if (evidence === "HTTP 403") return status(403);
        const rows = evidence === "empty" ? [] : evidence === "yesterday" ? [yesterday(0)]
          : Array.from({ length: 100 }, (_, i) => yesterday(i));
        return json({ workflow_runs: rows });
      });
      await sync(fork(h), NOW + 3 * MINUTE + 1);
      expect(stored(h).activeBatches[0]!.items[0]!.redeliverCount).toBe(eligible ? 1 : 0);
      await sync(fork(h), NOW + 7 * MINUTE);
      expect(stored(h).activeBatches[0]!.items[0]).toMatchObject({
        status: "dispatched", dispatchOutcome: "accepted", redeliverCount: eligible ? 1 : 0,
      });
      await sync(fork(h), NOW + 14 * MINUTE);
      expect(stored(h).activeBatches[0]!.items[0]!.status).toBe(eligible ? "missed" : "dispatched");
      expect(http.matching("GET", dispatchList(j))).toHaveLength(3);
      expect(http.matching("POST", dispatchUrl(j))).toHaveLength(eligible ? 2 : 1);
    },
  );

  it("respects the two-second boundary between T1 and T2 and assigns two candidates separately [PR3-D2] [PR3-D3]", async () => {
    for (const both of [false, true]) {
      const j = job(both ? "two-runs" : "one-run");
      const t1 = NOW - MINUTE;
      const t2 = NOW - 30_000;
      const h = fixture([j], { activeBatches: [
        batch("T1", [tracker(j, { dispatchRequestStartedAt: t1 })]),
        batch("T2", [tracker(j, { dispatchRequestStartedAt: iso(t2) })]),
      ] });
      const later = running(522, t2 - 2000);
      const earlier = running(521, t2 - 2001);
      http.on("GET", dispatchList(j), () => json({ workflow_runs: both ? [later, earlier] : [later] }));
      expect(await sync(h)).toMatchObject({ activeRemaining: 2 });
      const [first, second] = stored(h).activeBatches;
      expect(first!.items[0]!.runId).toBe(both ? earlier.id : undefined);
      expect(first!.items[0]!.status).toBe(both ? "running" : "dispatched");
      expect(second!.items[0]).toMatchObject({ runId: later.id, status: "running" });
      expect(http.matching("GET", dispatchList(j))).toHaveLength(2);
    }
  });

  it("normalizes branch filters and attributes legacy trackers without dispatch metadata [FIX-02]", async () => {
    const branch = job("branch", { ref: "refs/heads/main" });
    const tag = job("tag", { ref: "refs/tags/v1.0" });
    const legacy = tracker(branch);
    delete legacy.dispatchOutcome;
    delete legacy.dispatchRequestStartedAt;
    const h = fixture([branch, tag], { activeBatches: [batch("refs", [legacy, tracker(tag)])] });
    http.once("GET", `${workflowUrl(branch)}/runs?per_page=100&event=workflow_dispatch&branch=main`, () => json({
      workflow_runs: [running(530, NOW - DAY), running(531)],
    }));
    http.once("GET", `${workflowUrl(tag)}/runs?per_page=100&event=workflow_dispatch`, () => json({
      workflow_runs: [running(532), { ...running(533), head_branch: "v1.0" }],
    }));
    await sync(h);
    expect(stored(h).activeBatches[0]!.items.map(t => [t.runId, t.status, t.redeliverCount]))
      .toEqual([[531, "running", 0], [533, "running", 0]]);
  });

  it("allows a same-second fast run from an unclaimed live snapshot", async () => {
    const j = job("fast");
    const cached: Summary = {
      jobId: j.id, runId: 540, status: "completed", conclusion: "success",
      finishedAt: iso(NOW), targetKey: targetKey(j), summary: "fast result",
      extractRegexSig: "", runAttempt: 1, logFetchState: "fetched",
    };
    const h = fixture([j], {
      activeBatches: [batch("fast", [tracker(j, { dispatchedAt: iso(NOW + 850), dispatchRequestStartedAt: iso(NOW + 850) })])],
      latestRuns: { [j.id]: cached },
    });
    http.once("GET", dispatchList(j), () => json({ workflow_runs: [run(540, { created_at: iso(NOW) })] }));
    expect(await sync(h, NOW + MINUTE)).toMatchObject({ completedBatches: 1 });
    expect(stored(h).activeBatches[0]!.items[0]).toMatchObject({ runId: 540, status: "completed", logSummary: "fast result" });
    expect(stored(h).latestRuns[j.id]?.claimed).toBe(true);
  });

  it("persists a definitive dispatch failure in latestRuns", async () => {
    const j = job("invalid-input");
    const h = fixture([j]);
    http.once("POST", dispatchUrl(j), () => json({ message: "invalid workflow input" }, 422));
    expect(await triggerManualBatch({ env: h.env, jobs: [j], source: "http", nowMs: NOW }))
      .toMatchObject({ accepted: 0, indeterminate: 0, failed: 1 });
    expect(stored(h).latestRuns[j.id]).toMatchObject({ status: "dispatch_failed", summary: expect.stringContaining("HTTP 422") });
    expect(stored(h).activeBatches[0]!.items[0]).toMatchObject({ status: "dispatch_failed", dispatchOutcome: "dispatch_failed" });
  });
});

describe("G8 rerun attempts, log refresh and timestamps", () => {
  it("retains a pending rerun across a failed five-minute poll and settles attempt two [PR2-D1] [PR3-D4] [F18]", async () => {
    for (const failure of ["503", "network"] as const) {
      const j = job(`retry-${failure}`, { maxRetries: 1 });
      const id = failure === "503" ? 601 : 602;
      const h = fixture([j], { activeBatches: [batch("retry", [tracker(j, { runId: id, status: "running" })])] });
      http.once("GET", runUrl(j, id), () => json(run(id, { conclusion: "failure" })));
      http.once("POST", rerunUrl(j, id), () => status(201));
      expect(await sync(h)).toMatchObject({ activeRemaining: 1 });
      expect(stored(h).activeBatches[0]!.items[0]).toMatchObject({
        status: "running", retryCount: 1, rerunFromAttempt: 1, rerunTriedAttempt: 1,
      });

      http.once("GET", runUrl(j, id), () => {
        if (failure === "network") throw new TypeError("network unavailable");
        return status(503);
      });
      expect(await sync(fork(h), NOW + 5 * MINUTE)).toMatchObject({ activeRemaining: 1, completedBatches: 0 });
      expect(stored(h).activeBatches[0]!.items[0]!.status).toBe("running");
      expect(stored(h).latestRuns[j.id]).toBeUndefined();

      http.once("GET", runUrl(j, id), () => json(run(id, { run_attempt: 2, updated_at: iso(NOW + 6 * MINUTE) })));
      serveJobs(j, id, id + 1000);
      http.once("GET", logUrl(j, id + 1000), () => new Response("attempt two result"));
      expect(await sync(fork(h), NOW + 10 * MINUTE)).toMatchObject({ completedBatches: 1, activeRemaining: 0 });
      expect(stored(h).latestRuns[j.id]).toMatchObject({
        runId: id, runAttempt: 2, conclusion: "success", summary: "attempt two result",
      });
      expect(http.matching("POST", rerunUrl(j, id))).toHaveLength(1);
    }
  });

  it("refreshes run_attempt after a log-budget wait before fetching output [PR2-D3]", async () => {
    const j = job("manual-rerun");
    const id = 610;
    const h = fixture([j], { activeBatches: [batch("waiting", [tracker(j, { runId: id, status: "running" })])] });
    http.once("GET", runUrl(j, id), () => json(run(id, { conclusion: "failure" })));
    expect(await tick(h, NOW, { subrequestLimit: 1 })).toMatchObject({ completedBatches: 0, subrequestsUsed: 1 });
    expect(stored(h).activeBatches[0]!.items[0]).toMatchObject({ runAttempt: 1, status: "running" });
    expect(stored(h).latestRuns[j.id]).toBeUndefined();

    http.once("GET", runUrl(j, id), () => json(run(id, { run_attempt: 2, updated_at: iso(NOW + MINUTE) })));
    serveJobs(j, id, 611);
    http.once("GET", logUrl(j, 611), () => new Response("manual attempt two"));
    expect(await tick(fork(h), NOW + 5 * MINUTE)).toMatchObject({ completedBatches: 1 });
    expect(http.attempts.map(a => a.url)).toEqual([runUrl(j, id), runUrl(j, id), jobsUrl(j, id), logUrl(j, 611)]);
    expect(stored(h).latestRuns[j.id]).toMatchObject({ runAttempt: 2, conclusion: "success", summary: "manual attempt two" });
  });

  it("preserves a same-run legacy summary on log 404 and clears it for a different run [FIX-01]", async () => {
    const j = job("refresh");
    const summary = "previous build output";
    const h = fixture([j], { latestRuns: { [j.id]: {
      jobId: j.id, runId: 620, status: "completed", conclusion: "success", finishedAt: iso(NOW), summary,
    } } });
    for (const id of [620, 621]) {
      http.once("GET", latestList(j), () => json({ workflow_runs: [run(id)] }));
      serveJobs(j, id, id + 1000);
      http.once("GET", logUrl(j, id + 1000), () => status(404));
      const html = await generateLiveDigestHtml(fork(h).env, NOW, true);
      const snapshot = stored(h).latestRuns[j.id]!;
      expect(snapshot).toMatchObject({ runId: id, logFetchState: "unavailable", status: "completed" });
      if (id === 620) {
        expect(snapshot.summary).toBe(summary);
        expect(html).toContain(summary);
      } else {
        expect(snapshot.summary).toBeUndefined();
        expect(html).not.toContain(summary);
      }
    }
  });

  it("keys reusable log results by run ID, run attempt and regex signature", async () => {
    const j = job("cache", { extractRegex: "^ALPHA" });
    const h = fixture([j]);
    let current = run(630);
    http.on("GET", latestList(j), () => json({ workflow_runs: [current] }));
    for (const id of [630, 631]) {
      http.on("GET", jobsUrl(j, id), () => json({ jobs: [{ id: id + 1000, conclusion: "success" }] }));
      http.on("GET", logUrl(j, id + 1000), () => new Response(`ALPHA ${id}/${current.run_attempt}\nBETA ${id}/${current.run_attempt}`));
    }
    const refresh = async () => {
      await generateLiveDigestHtml(fork(h).env, NOW);
      return stored(h).latestRuns[j.id]!;
    };
    expect(await refresh()).toMatchObject({ summary: "ALPHA 630/1", extractRegexSig: "^ALPHA", logFetchState: "fetched" });
    expect(await refresh()).toMatchObject({ summary: "ALPHA 630/1" });
    expect(http.matching("GET", logUrl(j, 1630))).toHaveLength(1);
    current = run(630, { run_attempt: 2 });
    expect(await refresh()).toMatchObject({ summary: "ALPHA 630/2", runAttempt: 2 });
    const cfg = config(h);
    cfg.jobs[0]!.extractRegex = "^BETA";
    await fork(h).kv.put(CONFIG, JSON.stringify(cfg));
    expect(await refresh()).toMatchObject({ summary: "BETA 630/2", extractRegexSig: "^BETA" });
    expect(http.matching("GET", logUrl(j, 1630))).toHaveLength(3);
    current = run(631, { run_attempt: 2 });
    expect(await refresh()).toMatchObject({ runId: 631, summary: "BETA 631/2", logFetchState: "fetched" });
    expect(http.matching("GET", logUrl(j, 1631))).toHaveLength(1);
  });

  it("excludes nonfinite timestamps from attribution, duration and latest-run ordering", async () => {
    const j = job("dates");
    const lookup = { ...params(j), ref: "main" };
    expect(await findMatchingWorkflowRun({ ...lookup, dispatchedAtIso: "invalid" })).toEqual({ kind: "error", status: 0 });
    expect(http.attempts).toHaveLength(0);
    http.once("GET", dispatchList(j), () => json({
      workflow_runs: [run(640, { created_at: "invalid" }), run(641)],
    }));
    expect(await findMatchingWorkflowRun({ ...lookup, dispatchedAtIso: iso(NOW - MINUTE) }))
      .toMatchObject({ kind: "found", run: { id: 641 } });

    const previous: Summary = {
      jobId: j.id, runId: 639, status: "completed", conclusion: "success", finishedAt: iso(NOW - DAY),
    };
    for (const validEnd of [false, true]) {
      const h = fixture([j], {
        activeBatches: [batch("dates", [tracker(j, { status: "running", runId: 641 })])],
        latestRuns: { [j.id]: previous },
      });
      http.once("GET", runUrl(j, 641), () => json(run(641, {
        run_started_at: "invalid", updated_at: validEnd ? iso(NOW) : "invalid",
      })));
      http.once("GET", jobsUrl(j, 641), () => status(404));
      expect(await sync(h)).toMatchObject({ completedBatches: 1 });
      const latest = stored(h).latestRuns[j.id]!;
      if (validEnd) {
        expect(latest.runId).toBe(641);
        expect(latest.durationSeconds).toBeUndefined();
      } else expect(latest).toEqual(previous);
    }
  });
});

const changes = ["deleted", "disabled", "paused", "retargeted"] as const;
type Change = typeof changes[number];

async function changeJob(h: Harness, j: JobConfig, change: Change): Promise<void> {
  const peer = fork(h);
  if (change === "paused") {
    const state = (await peer.kv.get<State>(STATE, "json"))!;
    state.pausedJobs.push(j.id);
    await peer.kv.put(STATE, JSON.stringify(state));
    return;
  }
  const cfg = (await peer.kv.get<HubConfig>(CONFIG, "json"))!;
  if (change === "deleted") cfg.jobs = cfg.jobs.filter(candidate => candidate.id !== j.id);
  else {
    const target = cfg.jobs.find(candidate => candidate.id === j.id)!;
    if (change === "disabled") target.enabled = false;
    else target.workflow = "replacement.yml";
  }
  await peer.kv.put(CONFIG, JSON.stringify(cfg));
}

function expectChange(h: Harness, j: JobConfig, change: Change): void {
  const current = config(h).jobs.find(candidate => candidate.id === j.id);
  if (change === "deleted") expect(current).toBeUndefined();
  if (change === "disabled") expect(current?.enabled).toBe(false);
  if (change === "retargeted") expect(current?.workflow).toBe("replacement.yml");
  if (change === "paused") expect(stored(h).pausedJobs).toContain(j.id);
}

describe("G9 polling reserve, follow-up work and current eligibility", () => {
  it("uses the 30% polling reserve before dispatch and spends spare requests on retries [PR3-D5] [PR3-D8] [F09]", async () => {
    const watches = Array.from({ length: 5 }, (_, i) => job(`watch-${i}`, { maxRetries: 1 }));
    const due = ["due-a", "due-b"].map(id => job(id, { cron: "0 12 * * *" }));
    const h = fixture([...due, ...watches], {
      activeBatches: [batch("watching", watches.map((j, i) => tracker(j, { runId: 700 + i, status: "running" })))],
    });
    for (const [i, j] of watches.entries()) {
      const failed = i === 0 || i === 4;
      http.once("GET", runUrl(j, 700 + i), () => json(failed ? run(700 + i, { conclusion: "failure" }) : running(700 + i)));
      if (failed) http.once("POST", rerunUrl(j, 700 + i), () => status(201));
    }
    for (const j of due) http.once("POST", dispatchUrl(j), () => status(204));
    expect(await tick(h, NOW, { subrequestLimit: 10 })).toMatchObject({ dispatchedJobs: due.map(j => j.id), subrequestsUsed: 9 });
    expect(http.attempts.map(a => a.url)).toEqual([
      ...watches.slice(0, 3).map((j, i) => runUrl(j, 700 + i)),
      ...due.map(dispatchUrl), rerunUrl(watches[0]!, 700),
      runUrl(watches[3]!, 703), runUrl(watches[4]!, 704), rerunUrl(watches[4]!, 704),
    ]);
    expect(stored(h).activeBatches.find(b => b.batchId === "watching")!.items.map(t => t.retryCount))
      .toEqual([1, 0, 0, 0, 1]);
  });

  it("rechecks eligibility before the first Cron POST while dispatching an eligible peer [PR3-D9] [PR5-D2] [F19]", async () => {
    for (const change of changes) {
      const candidate = job(`a-${change}`, { cron: "0 12 * * *" });
      const control = job(`z-${change}`, { cron: "0 12 * * *" });
      const h = fixture([candidate, control]);
      h.kv.afterGet(STATE, 1, () => changeJob(h, candidate, change));
      http.once("POST", dispatchUrl(control), () => status(204));
      expect(await tick(h)).toMatchObject({ dispatchedJobs: [control.id], subrequestsUsed: 1 });
      expectChange(h, candidate, change);
      expect(stored(h).firedMap).toEqual({ [control.id]: NOW });
      expect(http.matching("POST", dispatchUrl(candidate))).toHaveLength(0);
    }
  });

  it.each(changes)("rechecks a %s job after the list response before redelivery", async change => {
    const j = job("redelivery");
    const h = fixture([j], { activeBatches: [batch("accepted", [tracker(j, { dispatchedAt: iso(NOW - 4 * MINUTE) })])] });
    http.once("GET", dispatchList(j), async () => {
      await changeJob(h, j, change);
      return json({ workflow_runs: [] });
    });
    expect(await sync(h)).toMatchObject({ activeRemaining: 1 });
    expectChange(h, j, change);
    expect(stored(h).activeBatches[0]!.items[0]).toMatchObject({ status: "dispatched", redeliverCount: 0 });
    expect(http.matching("POST", dispatchUrl(j))).toHaveLength(0);
  });

  it.each(changes)("rechecks a %s job after the failed-run response before automatic rerun", async change => {
    const j = job("rerun-eligibility", { maxRetries: 1 });
    const h = fixture([j], { activeBatches: [batch("running", [tracker(j, { runId: 710, status: "running" })])] });
    http.once("GET", runUrl(j, 710), async () => {
      await changeJob(h, j, change);
      return json(run(710, { conclusion: "failure" }));
    });
    http.on("GET", jobsUrl(j, 710), () => status(404));
    await sync(h);
    expectChange(h, j, change);
    expect(http.matching("POST", rerunUrl(j, 710))).toHaveLength(0);
    expect(stored(h).activeBatches[0]!.items[0]!.retryCount).toBe(0);
  });

  it.each(changes)("rechecks a %s job before enabling its workflow", async change => {
    const j = job("enable-eligibility", { keepAlive: true });
    const h = fixture([j]);
    http.once("GET", workflowUrl(j), async () => {
      await changeJob(h, j, change);
      return json({ state: "disabled_inactivity" });
    });
    expect(await runKeepAliveSweep(h.env, config(h), NOW)).toMatchObject({ checkedCount: 1, rescued: [] });
    expectChange(h, j, change);
    expect(http.matching("PUT", `${workflowUrl(j)}/enable`)).toHaveLength(0);
    expect(stored(h).lastKeepAliveAt).toBe(iso(NOW));
  });

  it.each(changes)("rechecks a %s job before committing a newly fetched latestRuns summary", async change => {
    const j = job("summary-eligibility");
    const prior: Summary = {
      jobId: j.id, runId: 719, status: "completed", conclusion: "success", finishedAt: iso(NOW - DAY),
      summary: "prior output", targetKey: targetKey(j),
    };
    const h = fixture([j], {
      latestRuns: { [j.id]: prior },
      activeBatches: [batch("finishing", [tracker(j, { runId: 720, status: "running" })])],
    });
    http.once("GET", runUrl(j, 720), () => json(run(720)));
    serveJobs(j, 720, 721);
    http.once("GET", logUrl(j, 721), async () => {
      await changeJob(h, j, change);
      return new Response("new output");
    });
    expect(await sync(h)).toMatchObject({ completedBatches: 1 });
    expectChange(h, j, change);
    expect(stored(h).latestRuns[j.id]).toEqual(prior);
  });

  it("enables only workflows disabled for inactivity [PR5-D10]", async () => {
    const states = ["disabled_inactivity", "disabled_manually", "active", "disabled_fork", "deleted"];
    const jobs = states.map(state => job(state, { keepAlive: true }));
    const h = fixture(jobs);
    for (const [i, j] of jobs.entries()) http.once("GET", workflowUrl(j), () => json({ state: states[i] }));
    const inactive = jobs[0]!;
    http.once("PUT", `${workflowUrl(inactive)}/enable`, () => status(204));
    expect(await runKeepAliveSweep(h.env, config(h), NOW)).toEqual({
      checkedCount: jobs.length, totalTargets: jobs.length, remainingCount: 0, failedCount: 0,
      rescued: [{ name: inactive.name, repo: inactive.repo, workflow: inactive.workflow }],
    });
    expect(http.attempts.filter(a => a.method === "PUT").map(a => a.url)).toEqual([`${workflowUrl(inactive)}/enable`]);
  });
});

describe("G10 live digests, keepalive sweeps and manual budgets", () => {
  it("checks all 12 statuses before spending the default 34-request digest budget on logs [PR2-D7] [F13] [V7-F01]", async () => {
    const jobs = Array.from({ length: 12 }, (_, i) => job(`digest-${String(i + 1).padStart(2, "0")}`));
    const h = fixture(jobs);
    const padding = new Uint8Array(LOG_LIMIT).fill(0x78);
    for (const [i, j] of jobs.entries()) {
      const id = 800 + i;
      http.once("GET", latestList(j), () => json({ workflow_runs: [run(id)] }));
      if (i >= 10) continue;
      serveJobs(j, id, id + 1000);
      if (i < 2) {
        const signed = `https://storage.example.test/${j.id}`;
        http.once("GET", logUrl(j, id + 1000), () => redirect(302, signed));
        http.once("GET", signed, a => chunked([padding, encoder.encode(`\nfinished ${j.id}`)], { signal: a.signal }).response);
      } else http.once("GET", logUrl(j, id + 1000), () => status(404));
    }
    const html = await generateLiveDigestHtml(h.env, NOW);
    expect(http.attempts.slice(0, 12).map(a => a.url)).toEqual(jobs.map(latestList));
    expect(http.attempts).toHaveLength(34);
    const latest = stored(h).latestRuns;
    expect(Object.keys(latest)).toHaveLength(12);
    for (const [i, j] of jobs.entries()) {
      expect(latest[j.id]).toMatchObject({ runId: 800 + i, status: "completed", conclusion: "success" });
      if (i < 2) expect(latest[j.id]).toMatchObject({ truncated: true, logFetchState: "fetched", summary: `finished ${j.id}` });
      else if (i < 10) expect(latest[j.id]!.logFetchState).toBe("unavailable");
      else {
        expect(latest[j.id]!.logFetchState).toBe("deferred");
        expect(html).toContain(j.name);
      }
    }
    expect(html).toContain("部分运行状态或日志未刷新");
  });

  it("runs keepalive with zero due dispatches and timestamps a checked target [PR3-D11] [F19] [V7-F09]", async () => {
    const j = job("keep", { keepAlive: true });
    const h = fixture([j], { lastKeepAliveAt: iso(NOW - 8 * DAY) });
    http.once("GET", workflowUrl(j), () => json({ state: "active" }));
    expect(await tick(h)).toMatchObject({ dispatchedJobs: [], subrequestsUsed: 1, kvWritten: true });
    expect(stored(h).lastKeepAliveAt).toBe(iso(NOW));
    expect(stored(h).keepAliveCursor).toBeUndefined();
    expect(await tick(fork(h), NOW + 5 * MINUTE)).toMatchObject({ subrequestsUsed: 0, kvWritten: false });

    const empty = fixture([job("excluded")], { lastKeepAliveAt: iso(NOW - DAY), keepAliveCursor: 77 });
    expect(await runKeepAliveSweep(empty.env, config(empty), NOW)).toMatchObject({ checkedCount: 0, totalTargets: 0 });
    expect(stored(empty).lastKeepAliveAt).toBe(iso(NOW - DAY));
    expect(stored(empty).keepAliveCursor).toBeUndefined();
  });

  it("continues from the cursor after a single-repository 403 [V7-F08]", async () => {
    const jobs = ["a", "b", "c"].map(id => job(id, { repo: `alex_acme/${id}`, keepAlive: true }));
    const h = fixture(jobs, { keepAliveCursor: 1 });
    http.once("GET", workflowUrl(jobs[1]!), () => status(403));
    expect(await runKeepAliveSweep(h.env, config(h), NOW, { batchSize: 1 })).toMatchObject({
      checkedCount: 1, failedCount: 1, remainingCount: 1, rescued: [],
    });
    expect(stored(h).keepAliveCursor).toBe(2);
    expect(stored(h).lastKeepAliveAt).toBe(iso(NOW));
    http.once("GET", workflowUrl(jobs[2]!), () => json({ state: "active" }));
    expect(await tick(fork(h), NOW + 5 * MINUTE)).toMatchObject({ kvWritten: true, dispatchedJobs: [] });
    expect(stored(h).keepAliveCursor).toBeUndefined();
    expect(http.attempts.map(a => a.url)).toEqual([workflowUrl(jobs[1]!), workflowUrl(jobs[2]!)]);
  });

  it.each([401, 429, 503])("backs off a fully systemic HTTP %i sweep and restarts from the beginning", async code => {
    const jobs = ["a", "b", "c", "d"].map(id => job(id, { keepAlive: true }));
    const h = fixture(jobs, { keepAliveCursor: 1 });
    for (const j of jobs.slice(1, 3)) http.once("GET", workflowUrl(j), () => status(code));
    expect(await runKeepAliveSweep(h.env, config(h), NOW, { batchSize: 2 })).toMatchObject({
      checkedCount: 2, failedCount: 2, remainingCount: 1, rescued: [],
    });
    expect(stored(h).keepAliveCursor).toBeUndefined();
    expect(stored(h).lastKeepAliveAt).toBe(iso(NOW));
    expect(await tick(fork(h), NOW + 5 * MINUTE)).toMatchObject({ subrequestsUsed: 0, kvWritten: false });
    http.once("GET", workflowUrl(jobs[0]!), () => json({ state: "active" }));
    expect(await tick(fork(h), NOW + 7 * DAY, { keepAliveBatchSize: 1 })).toMatchObject({ subrequestsUsed: 1 });
    expect(stored(h).keepAliveCursor).toBe(1);
  });

  it("reports an enable failure and preserves the unvisited portion of the sweep", async () => {
    const a = job("a", { keepAlive: true });
    const b = job("b", { keepAlive: true });
    const h = fixture([a, b]);
    http.once("GET", workflowUrl(a), () => json({ state: "disabled_inactivity" }));
    http.once("PUT", `${workflowUrl(a)}/enable`, () => status(403));
    expect(await runKeepAliveSweep(h.env, config(h), NOW, { batchSize: 1 })).toEqual({
      checkedCount: 1, totalTargets: 2, remainingCount: 1, failedCount: 1, rescued: [],
    });
    expect(stored(h).keepAliveCursor).toBe(1);
    expect(stored(h).lastKeepAliveAt).toBe(iso(NOW));
  });

  it("resets an out-of-range cursor before checking the first target", async () => {
    const jobs = ["first", "second"].map(id => job(id, { keepAlive: true }));
    const h = fixture(jobs, { keepAliveCursor: 99 });
    http.once("GET", workflowUrl(jobs[0]!), () => json({ state: "active" }));
    expect(await runKeepAliveSweep(h.env, config(h), NOW, { batchSize: 1 })).toMatchObject({
      checkedCount: 1, failedCount: 0, remainingCount: 1,
    });
    expect(stored(h).keepAliveCursor).toBe(1);
    expect(stored(h).lastKeepAliveAt).toBe(iso(NOW));
  });

  it("accounts for every manual target when the subrequest limit is reached", async () => {
    const jobs = Array.from({ length: 6 }, (_, i) => job(`manual-${i}`, { inputs: { original: "yes" } }));
    const h = fixture(jobs);
    const codes = [204, 502, 422];
    for (const [i, code] of codes.entries()) http.once("POST", dispatchUrl(jobs[i]!), () => status(code));
    const result = await triggerManualBatch({
      env: h.env, jobs, source: "telegram", nowMs: NOW, subrequestLimit: 3, extraInputs: { manual: "yes" },
    });
    expect(result).toMatchObject({
      ok: true, batch: { source: "telegram", createdAt: iso(NOW) },
      accepted: 1, indeterminate: 1, failed: 1, unattempted: 3, deferred: 3,
    });
    expect(result.accepted + result.indeterminate + result.failed + result.unattempted).toBe(jobs.length);
    expect(result.deferred).toBe(result.unattempted);
    expect(result.batch.items.map(t => t.jobId)).toEqual(jobs.slice(0, 3).map(j => j.id));
    const saved = stored(h);
    expect(saved.activeBatches[0]!.batchId).toBe(result.batch.batchId);
    expect(saved.activeBatches[0]!.items.map(t => t.dispatchOutcome)).toEqual(["accepted", "indeterminate", "dispatch_failed"]);
    expect(saved.latestRuns[jobs[2]!.id]?.status).toBe("dispatch_failed");
    expect(http.attempts.map(a => a.url)).toEqual(jobs.slice(0, 3).map(dispatchUrl));
    for (const a of http.attempts) {
      expect(JSON.parse(a.body!)).toEqual({ ref: "main", inputs: { original: "yes", manual: "yes" } });
    }
  });
});

describe("L4B regression verification", () => {
  it.each([
    {
      name: "extract regex",
      validate: validateExtractRegex,
      plain: "abcdefg",
      inputs: ["a?b?c?", "a?b?c?d?", " ".repeat(250) + "abcdefg"],
      expected: [true, false, false],
    },
    {
      name: "workflow ref",
      validate: validateWorkflowRef,
      plain: "daily.yml",
      inputs: ["daily.yml", "daily.yml\t"],
      expected: [true, false],
    },
  ])("checks $name boundaries", ({ validate, plain, inputs, expected }) => {
    const validResult: unknown = validate(plain);
    const accepted = inputs.map(input => {
      try {
        const result: unknown = validate(input);
        if (typeof result === "boolean") return result;
        if (result !== null && typeof result === "object") {
          if ("ok" in result) return result.ok;
          if ("valid" in result) return result.valid;
        }
        return Boolean(result) === Boolean(validResult);
      } catch {
        return false;
      }
    });
    expect(accepted).toEqual(expected);
  });

  it("keeps the last 20 log lines when options are omitted", () => {
    const lines = Array.from({ length: 25 }, (_, i) => `line-${i + 1}`);
    expect(extractCleanActionLog(lines.join("\n"))).toBe(lines.slice(-20).join("\n"));
  });

  it("reports a read error after receiving a partial log", async () => {
    const j = job("a");
    let sentChunk = false;
    let abortedAtError: boolean | undefined;

    serveJobs(j, 11, 12);
    http.once("GET", logUrl(j, 12), ({ signal }) => new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sentChunk) {
            sentChunk = true;
            controller.enqueue(encoder.encode("partial output\n"));
            return;
          }
          abortedAtError = signal?.aborted ?? false;
          controller.error(new Error("connection reset"));
        },
      }, { highWaterMark: 0 }),
    ));

    const result = await fetchRunLogTailDetailed(logParams(j, 11));
    expect(abortedAtError).toBe(false);
    expect(result.logFetchState).toBe("error");
  });

  it("defers a mismatched attempt before requesting its job log", async () => {
    const j = job("a");
    http.once("GET", jobsUrl(j, 21), () => json({
      jobs: [{ id: 22, name: "build", status: "completed", conclusion: "success", run_attempt: 2 }],
    }));

    const result = await fetchRunLogTailDetailed({ ...logParams(j, 21), expectedAttempt: 1 });
    expect(result).toMatchObject({ text: "", logFetchState: "deferred", attemptMismatch: true });
    expect(http.matching("GET", logUrl(j, 22))).toHaveLength(0);
  });

  it("preserves a concurrent firedMap deletion while saving another job", async () => {
    const a = job("a", { cron: "0 12 * * *" });
    const b = job("b", { cron: a.cron });
    for (const j of [a, b]) {
      http.once("POST", dispatchUrl(j), () => status(204));
      http.on("GET", dispatchList(j), () => json({ workflow_runs: [] }));
    }

    const prior = fixture([a]);
    await tick(prior);
    const h = fixture([a, b], { firedMap: stored(prior).firedMap });
    expect(stored(h).firedMap).toHaveProperty(a.id);

    h.kv.beforeGet(STATE, 2, () => {
      const live = stored(h);
      delete live.firedMap[a.id];
      h.kv.seed(CONFIG, { ...config(h), jobs: [b] });
      h.kv.seed(STATE, live);
    });

    await tick(h);
    expect(config(h).jobs.map(j => j.id)).toEqual([b.id]);
    const { firedMap } = stored(h);
    expect(firedMap).toHaveProperty(b.id);
    expect(firedMap).not.toHaveProperty(a.id);
  });

  it("assigns the earlier run in the second tracker's window to that tracker", async () => {
    const j = job("a");
    const secondStart = NOW - 30_000;
    const stamp = iso(secondStart);
    const earlier = running(31, secondStart - 1_500);
    const later = running(32, secondStart - 500);
    const h = fixture([j], {
      activeBatches: [
        batch("T1", [tracker(j)]),
        batch("T2", [tracker(j, { dispatchedAt: stamp, dispatchRequestStartedAt: stamp })], {
          createdAt: stamp,
        }),
      ],
    });
    http.on("GET", dispatchList(j), () => json({ workflow_runs: [later, earlier] }));
    http.on("GET", runUrl(j, earlier.id), () => json(earlier));

    await sync(h);
    const claims = Object.fromEntries(
      stored(h).activeBatches.map(b => [b.batchId, b.items[0]!.runId]),
    );
    expect(claims).toStrictEqual({ T1: undefined, T2: earlier.id });
  });

  it("skips enable when the checked job is replaced during the workflow lookup", async () => {
    const a = job("a", { ref: "main", keepAlive: true });
    const h = fixture([a]);
    http.once("GET", workflowUrl(a), () => {
      h.kv.seed(CONFIG, {
        ...config(h),
        jobs: [{ ...a, id: "a-replacement", ref: "release" }],
      });
      return json({ id: 41, state: "disabled_inactivity" });
    });

    await runKeepAliveSweep(h.env, config(h), NOW);
    expect(http.matching("PUT", `${workflowUrl(a)}/enable`)).toHaveLength(0);
  });
  it("uses at most 34 GitHub requests to sync 40 active items with default options", async () => {
    const jobs = Array.from({ length: 40 }, (_, i) => job(`job-${i + 1}`));
    const items = jobs.map((j, i) => {
      const runId = 100 + i;
      http.on("GET", runUrl(j, runId), () => json(running(runId)));
      return tracker(j, { runId, runAttempt: 1 });
    });
    const h = fixture(jobs, { activeBatches: [batch("active", items)] });

    await syncActiveBatchesNow(h.env, NOW);
    expect(http.attempts.length).toBeGreaterThan(0);
    expect(http.attempts.length).toBeLessThanOrEqual(34);
  });
});

describe("R3 regression verification", () => {
  it("R01 rejects the three braced patterns and accepts fixed-width escapes", () => {
    const literal = validateExtractRegex("AB");
    const accepted = literal !== null && typeof literal === "object" && "ok" in literal
      ? expect.objectContaining({ ok: true })
      : literal;

    expect(validateExtractRegex("\\u0041\\x42")).toEqual(accepted);
    for (const pattern of ["\\p{(a|aa)+}", "\\P{(a+)+}", "\\u{(a|aa)+}"]) {
      expect(validateExtractRegex(pattern), pattern).not.toEqual(accepted);
    }
  });

  it("R05 clears the cached digest and cursor when a peer removes an item before save", async () => {
    const kept = job("kept");
    const removed = job("removed");
    const h = fixture([kept, removed], {
      activeBatches: [
        batch("edited", [
          tracker(kept, { runId: 501 }),
          tracker(removed, { runId: 502 }),
        ], {
          digestHtml: `${kept.name}\n\n${`${removed.name} completed\n\n`.repeat(400)}`,
          digestChunksSent: 1,
        }),
      ],
    });
    const peer = fork(h);
    h.kv.beforeGet(STATE, 2, async () => {
      const live = stored(peer);
      const edited = live.activeBatches[0]!;
      edited.items = edited.items.filter(item => item.jobId !== removed.id);
      await peer.kv.put(STATE, JSON.stringify(live));
    });

    http.on("GET", runUrl(kept, 501), () => json(running(501)));
    http.on("GET", runUrl(removed, 502), () => json(running(502)));
    await tick(h);

    expect(peer.kv.putAttempts.get(STATE)).toBe(1);
    expect(h.kv.putAttempts.get(STATE)).toBe(1);
    const saved = stored(h).activeBatches.find(b => b.batchId === "edited");
    expect(saved?.items.map(item => item.jobId)).toEqual([kept.id]);
    expect(saved?.digestHtml).toBeUndefined();
    expect(saved?.digestChunksSent ?? 0).toBe(0);
  });

  it.each([
    { name: "a tag with an omitted branch", refs: ["refs/tags/v1.0"], headBranch: undefined },
    { name: "a tag with an empty branch", refs: ["refs/tags/v1.0"], headBranch: "" },
    { name: "two active refs with an omitted branch", refs: ["main", "release"], headBranch: undefined },
  ])("R06 leaves the run unassigned for $name", async ({ refs, headBranch }) => {
    const jobs = refs.map((ref, i) => job(`ref-${i}`, { workflow: "shared.yml", ref }));
    const h = fixture(jobs, {
      activeBatches: jobs.map(j => batch(j.id, [tracker(j)])),
    });
    const candidate = { ...running(601, NOW - MINUTE + 1_000), head_branch: headBranch };
    const listRuns = vi.fn(() => json({ total_count: 1, workflow_runs: [candidate] }));
    const list = `${workflowUrl(jobs[0]!)}/runs?per_page=100`;
    const branches = new Set(["", ...refs, ...refs.map(ref => ref.replace(/^refs\/tags\//, ""))]);
    for (const branch of branches) {
      const filter = branch ? `&branch=${encodeURIComponent(branch)}` : "";
      http.on("GET", `${list}&event=workflow_dispatch${filter}`, listRuns);
      http.on("GET", `${list}${filter}`, listRuns);
    }

    await sync(h);

    expect(listRuns).toHaveBeenCalled();
    const items = stored(h).activeBatches.flatMap(b => b.items);
    for (const j of jobs) {
      const item = items.find(t => t.jobId === j.id);
      expect(item).toBeDefined();
      expect(item?.runId ?? null).toBeNull();
    }
  });

  it.each([
    { name: "the default budget", budgetLimit: undefined, ceiling: 34 },
    { name: "a requested budget of 100", budgetLimit: 100, ceiling: 40 },
  ])("R09 stays within $ceiling requests with $name", async ({ budgetLimit, ceiling }) => {
    const jobs = Array.from({ length: 40 }, (_, i) =>
      job(`keep-${i}`, { repo: `alex_acme/keep-${i}`, keepAlive: true }),
    );
    const h = fixture(jobs);
    for (const [i, j] of jobs.entries()) {
      const url = workflowUrl(j);
      http.on("GET", url, () => json({ id: i + 1, name: j.name, state: "disabled_inactivity" }));
      http.on("PUT", `${url}/enable`, () => status(204));
    }

    if (budgetLimit === undefined) {
      await runKeepAliveSweep(h.env, config(h), NOW, { batchSize: 40 });
    } else {
      await runKeepAliveSweep(h.env, config(h), NOW, { batchSize: 40, budgetLimit });
    }

    expect(http.attempts.some(a => a.method === "PUT" && a.url.endsWith("/enable"))).toBe(true);
    expect(http.attempts.length).toBeLessThanOrEqual(ceiling);
  });
  it.each([
    { mib: 1, expected: "fetched" },
    { mib: 17, expected: "error" },
  ])("R10 reports $expected for a $mib MiB log stream", async ({ mib, expected }) => {
    const j = job("log-tail");
    const block = encoder.encode(`${"build".padEnd(1023, ".")}\n`.repeat(1024));
    const queueLog = () => {
      const body = chunked(Array.from({ length: mib }, () => block));
      serveJobs(j, 1001, 1002);
      http.once("GET", logUrl(j, 1002), () => body.response);
    };

    queueLog();
    const result = await fetchRunLogTailDetailed(logParams(j, 1001));
    expect(result.logFetchState).toBe(expected);

    if (mib === 17) {
      expect(result.truncated).toBe(true);
      expect(result.text).toContain("16 MiB");
      expect(result.text).not.toContain("build...");

      const { fetchRunLogTail } = await import("../src/github");
      queueLog();
      const pub = await fetchRunLogTail(logParams(j, 1001));
      expect(pub).toContain("16 MiB");
      expect(pub).not.toContain("build...");
    }
  });

  it("R11 settles at least three completed items within the default 34 requests", async () => {
    const jobs = Array.from({ length: 35 }, (_, i) =>
      job(`settle-${i}`, { extractRegex: "result=(\\w+)" }),
    );
    const activeBatches = jobs.map((j, i) => {
      const runId = 1100 + i;
      const jobId = 2100 + i;
      http.on("GET", runUrl(j, runId), () => json(run(runId)));
      http.on("GET", jobsUrl(j, runId), () => json({
        jobs: [{ id: jobId, name: "build", status: "completed", conclusion: "success" }],
      }));
      http.on("GET", logUrl(j, jobId), () => new Response(`${iso(NOW)} result=done\n`));
      return batch(j.id, [tracker(j, { runId })]);
    });
    const h = fixture(jobs, { activeBatches });

    await sync(h);

    expect(http.attempts.length).toBeLessThanOrEqual(34);
    const settled = Object.values(stored(h).latestRuns).filter(s => s.logFetchState === "fetched");
    expect(settled.length).toBeGreaterThanOrEqual(3);
  });

  it.each([
    { peerTried: false, posts: 1 },
    { peerTried: true, posts: 0 },
  ])("R12 sends $posts rerun requests when peerTried is $peerTried", async ({ peerTried, posts }) => {
    const j = job("retry", { maxRetries: 1 });
    const runId = 1201;
    const jobId = 1202;
    const h = fixture([j], {
      activeBatches: [batch("retry", [tracker(j, { runId, runAttempt: 1 })])],
    });
    if (peerTried) {
      const peer = fork(h);
      h.kv.afterGet(STATE, 1, async () => {
        const live = stored(peer);
        live.activeBatches[0]!.items[0]!.rerunTriedAttempt = 1;
        await peer.kv.put(STATE, JSON.stringify(live));
      });
    }

    http.on("GET", runUrl(j, runId), () => json(run(runId, { conclusion: "failure" })));
    http.on("GET", jobsUrl(j, runId), () => json({
      jobs: [{ id: jobId, name: "build", status: "completed", conclusion: "failure" }],
    }));
    http.on("GET", logUrl(j, jobId), () => new Response(`${iso(NOW)} build failed\n`));
    http.on("POST", rerunUrl(j, runId), () => status(201));

    await tick(h);

    expect(http.matching("GET", runUrl(j, runId)).length).toBeGreaterThan(0);
    expect(http.matching("POST", rerunUrl(j, runId))).toHaveLength(posts);
  });

  it.each([
    { name: "HTML", reply: () => new Response("<html>ok</html>", { headers: { "Content-Type": "text/html" } }) },
    { name: "an empty JSON object", reply: () => json({}) },
  ])("R17 retains the batch and its cursor after HTTP 200 with $name", async ({ reply }) => {
    const j = job("delivery");
    const runId = 1701;
    const jobId = 1702;
    const h = fixture([j], {
      activeBatches: [
        batch("delivery", [tracker(j, { runId, runAttempt: 1, status: "completed", conclusion: "success" })], {
          digestHtml: "Scheduled build completed.\n\n".repeat(250),
          digestChunksSent: 1,
        }),
      ],
    }, true);
    http.on("GET", runUrl(j, runId), () => json(run(runId)));
    http.on("GET", jobsUrl(j, runId), () => json({
      jobs: [{ id: jobId, name: "build", status: "completed", conclusion: "success" }],
    }));
    http.on("GET", logUrl(j, jobId), () => new Response(`${iso(NOW)} build completed\n`));
    http.on("POST", TELEGRAM, reply);

    await runScheduledTick(h.env, NOW);

    expect(http.matching("POST", TELEGRAM).length).toBeGreaterThan(0);
    expect(stored(h).activeBatches).toContainEqual(expect.objectContaining({
      batchId: "delivery",
      digestChunksSent: 1,
    }));
  });
});

describe("R4 regression verification", () => {
  it("F10 rejects repeated grouped wildcards and accepts a literal character class", () => {
    for (const pattern of ["(.)+(.)+", "(?:.)+foo(?:.)+", String.raw`([\s\S])+foo([\s\S])+`]) {
      expect(validateExtractRegex(pattern).ok, pattern).toBe(false);
    }
    expect(validateExtractRegex("([a+])+").ok).toBe(true);
  });

  it.each(["https://internal/log", "https://host.local/log", "https://svc.internal/log"])(
    "F17 rejects a signed-log redirect to %s before fetching it", async destination => {
      const j = job("log");
      serveJobs(j, 1, 2);
      http.once("GET", logUrl(j, 2), () => redirect(302, destination));

      expect(await fetchRunLogTailDetailed(logParams(j, 1))).toMatchObject({ logFetchState: "error", text: "" });
      expect(http.attempts.map(a => a.url)).toEqual([jobsUrl(j, 1), logUrl(j, 2)]);
    },
  );

  it("F09 isolates cached summaries when # moves between a workflow and its ref", async () => {
    const original = job("retargeted", { workflow: "a#b.yml", ref: "c" });
    const replacement = { ...original, workflow: "a", ref: "b.yml#c" };
    const h = fixture([original]);
    const summary = "output from a#b.yml";
    const originalRuns = `${workflowUrl(original)}/runs?per_page=100&branch=c`;
    http.once("GET", originalRuns, () => json({ workflow_runs: [run(1, { head_branch: original.ref })] }));
    serveJobs(original, 1, 2);
    http.once("GET", logUrl(original, 2), () => new Response(summary));
    await generateLiveDigestHtml(h.env, NOW);
    expect(stored(h).latestRuns[original.id]?.summary).toBe(summary);

    const noRuns = () => json({ workflow_runs: [] });
    http.once("GET", originalRuns, noRuns);
    expect(await generateLiveDigestHtml(fork(h).env, NOW)).toContain(summary);
    h.kv.seed(CONFIG, { ...config(h), jobs: [replacement] });
    http.once("GET", `${workflowUrl(replacement)}/runs?per_page=100&branch=b.yml%23c`, noRuns);
    expect(await generateLiveDigestHtml(fork(h).env, NOW)).not.toContain(summary);
  });

  it("F04 drops a new manual batch when its only job is deleted during dispatch", async () => {
    const j = job("removed");
    const h = fixture([j]);
    h.kv.afterGet(STATE, 1, () => changeJob(h, j, "deleted"));
    http.once("POST", dispatchUrl(j), () => status(204));

    const result = await triggerManualBatch({ env: h.env, jobs: [j], source: "http", nowMs: NOW });
    expect(result).toMatchObject({ accepted: 1, batch: { items: [{ jobId: j.id }] } });
    expectChange(h, j, "deleted");
    expect(stored(h).activeBatches).toEqual([]);
  });

  it("F14 limits Telegram manual batches to 35 dispatch attempts by default", async () => {
    const jobs = Array.from({ length: 38 }, (_, i) => job(`manual-${i}`));
    const h = fixture(jobs);
    for (const j of jobs) http.on("POST", dispatchUrl(j), () => status(204));

    const result = await triggerManualBatch({ env: h.env, jobs, source: "telegram", nowMs: NOW });
    expect(http.attempts).toHaveLength(35);
    expect(result).toMatchObject({ accepted: 35, unattempted: 3 });
  });
});

describe("R5 regression verification", () => {
  it.each([
    { limit: undefined, scanned: 18, fetches: 38 },
    { limit: 4, scanned: 1, fetches: 4 },
  ])("scans $scanned of 25 repositories within $fetches requests including redirects", async ({ limit, scanned, fetches }) => {
    const perPage = 18;
    const repos = Array.from({ length: 25 }, (_, i) => ({ full_name: `owner/repo-${i}`, private: false }));
    const list = reposUrl(2, perPage);
    http.once("GET", list, () => redirect(302, `${list}&redirected=1`));
    http.once("GET", `${list}&redirected=1`, () => json(repos, 200, { Link: `<${reposUrl(1, perPage)}>; rel="prev"` }));
    for (const { full_name } of repos.slice(0, scanned)) {
      const url = `${API}/repos/${full_name}/actions/workflows?per_page=10`;
      http.once("GET", url, () => redirect(302, `${url}&redirected=1`));
      http.once("GET", `${url}&redirected=1`, () => json({ workflows: [] }));
    }

    const options = limit === undefined ? {} : { budget: units(limit) };
    const result = await discoverUserWorkflows({ pat: PAT, managedKeys: new Set(), page: 2, perPage, ...options });
    expect(result).toMatchObject({ perPage, scannedRepos: scanned, hasMore: true, nextPage: 3 });
    expect(http.attempts).toHaveLength(fetches);
  });

  it("settles a tracker with a legacy non-string regex and evicts its stale summary", async () => {
    const j = job("legacy-regex");
    const inFlight = tracker({ ...j, extractRegex: 123 as unknown as string }, { runId: 1 });
    const h = fixture([j], {
      activeBatches: [batch(j.id, [inFlight])],
      latestRuns: {
        [j.id]: {
          jobId: j.id,
          runId: 1,
          runAttempt: 1,
          status: "completed",
          conclusion: "success",
          finishedAt: iso(NOW),
          extractRegexSig: "__invalid_type__",
          logFetchState: "fetched",
          summary: "previous literal __invalid_type__ match",
        },
      },
    });
    const configuredJob = (await loadHubConfig(h.env)).jobs.find(({ id }) => id === j.id)!;
    expect(configuredJob.extractRegex).toBeUndefined();

    http.once("GET", runUrl(j, 1), () => json(run(1)));
    serveJobs(j, 1, 2);
    http.once("GET", logUrl(j, 2), () => new Response("build finished"));

    expect(await sync(h)).toEqual({ completedBatches: 1, activeRemaining: 0 });
    const latest = stored(h).latestRuns[j.id]!;
    expect(latest.status).toBe("completed");
    expect(latest.summary).toBeUndefined();
    expect(latest.extractRegexSig).toBeUndefined();
    expect(latest.logFetchState).toBeUndefined();

    const text = extractCleanActionLog("build finished", 8, 123 as unknown as string);
    expect(text).toContain("extractRegex 已跳过");
    expect(text).toContain("build finished");

    http.once("GET", latestList(j), () => json({ workflow_runs: [run(1)] }));
    serveJobs(j, 1, 2);
    http.once("GET", logUrl(j, 2), () => new Response("refreshed log"));
    const html = await generateLiveDigestHtml(fork(h).env, NOW, true);
    expect(html).toContain("refreshed log");
    expect(html).not.toContain("extractRegex 已跳过");
  });

  it("rejects an interior C1 control character in a workflow reference", () => {
    expect(() => validateWorkflowRef("ci\u0085.yml")).toThrow(/workflow reference/i);
  });
});

describe("R7 regression verification", () => {
it("#2 reports the 16 MiB limit for a 17 MiB stream through both tail readers", async () => {
  const encoder = new TextEncoder();
  const block = encoder.encode("build...".repeat((1024 * 1024) / 8));
  const stream1 = chunked(Array.from({ length: 17 }, () => block));
  const stream2 = chunked(Array.from({ length: 17 }, () => block));
  const detailed = await readResponseTailTextDetailed(stream1.response);
  const tail = await readResponseTailText(stream2.response);

  for (const result of [detailed, tail]) {
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("16 MiB");
    expect(result.text).not.toContain("build...");
  }
});

it("#6 rejects a 257-character regex even when its trimmed form matches the cached signature", async () => {
  const j = job("pad-rx", { extractRegex: " ".repeat(254) + "ok!" });
  const h = fixture([j], {
    latestRuns: {
      [j.id]: {
        jobId: j.id, runId: 600, runAttempt: 1, status: "completed", conclusion: "success",
        finishedAt: iso(NOW), targetKey: targetKey(j), summary: "ok!",
        extractRegexSig: "ok!", logFetchState: "fetched",
      },
    },
    activeBatches: [batch("b6", [tracker(j, { runId: 600, status: "running" })])],
  });
  http.once("GET", runUrl(j, 600), () => json(run(600)));
  serveJobs(j, 600, 601);
  http.once("GET", logUrl(j, 601), () => new Response("ok!\n"));

  await sync(h);
  expect(stored(h).latestRuns[j.id]?.logFetchState).toBe("regexRejected");
});

it("#7 preserves another job's pause when recording a completed run", async () => {
  const j = job("keep-pause");
  const h = fixture([j], {
    pausedJobs: ["other-paused"],
    activeBatches: [batch("b7", [tracker(j, { runId: 700, status: "running" })])],
  });
  http.once("GET", runUrl(j, 700), () => json(run(700)));
  serveJobs(j, 700, 701);
  http.once("GET", logUrl(j, 701), () => new Response("done\n"));

  await sync(h);
  const state = stored(h);
  expect(state.pausedJobs).toContain("other-paused");
  expect(state.latestRuns[j.id]?.runId).toBe(700);
});

it("#8 skips runs with an unknown branch and unkeyed cache entries for a shared workflow", async () => {
  const jMain = job("s-main", { workflow: "shared.yml", ref: "main" });
  const jRel = job("s-rel", { workflow: "shared.yml", ref: "release" });
  const h = fixture([jMain, jRel], {
    latestRuns: {
      [jMain.id]: {
        jobId: jMain.id, runId: 801, status: "completed", conclusion: "success",
        finishedAt: iso(NOW - DAY), summary: "legacy-unkeyed",
      },
    },
  });
  http.once("GET", latestList(jMain), () => json({ workflow_runs: [run(810, { head_branch: undefined })] }));
  http.once("GET", `${workflowUrl(jRel)}/runs?per_page=100&branch=release`, () => json({ workflow_runs: [] }));

  const html = await generateLiveDigestHtml(h.env, NOW);
  expect(html).not.toContain("legacy-unkeyed");
  expect(stored(h).latestRuns[jMain.id]?.runId).not.toBe(810);
});

it("#9 rechecks completion after dispatch and tracks the running second attempt", async () => {
  const w = job("watch-delay");
  const d = job("due-now", { cron: "0 12 * * *" });
  const h = fixture([w, d], {
    activeBatches: [batch("b9", [tracker(w, { runId: 900, status: "running", runAttempt: 1 })])],
  });
  http.once("GET", runUrl(w, 900), () => json(run(900, { run_attempt: 1 })));
  http.once("POST", dispatchUrl(d), () => status(204));
  http.once("GET", runUrl(w, 900), () => json({ ...running(900, NOW - MINUTE), run_attempt: 2 }));

  const result = await tick(h, NOW, { subrequestLimit: 10 });
  expect(result).toMatchObject({ ok: true, dispatchedJobs: [d.id] });
  expect(http.matching("GET", runUrl(w, 900))).toHaveLength(2);
  expect(http.matching("GET", jobsUrl(w, 900))).toHaveLength(0);
  expect(stored(h).activeBatches.find(b => b.batchId === "b9")!.items[0]).toMatchObject({
    status: "running", runAttempt: 2,
  });
});

it("#10 preserves the v1.4.2 summary when a log fetch fails with empty text", async () => {
  const j = job("keep-v142");
  const h = fixture([j], {
    latestRuns: {
      [j.id]: {
        jobId: j.id, runId: 950, status: "completed", conclusion: "success",
        finishedAt: iso(NOW), summary: "keep-v142",
      },
    },
    activeBatches: [batch("b10", [tracker(j, { runId: 950, status: "running" })])],
  });
  http.once("GET", runUrl(j, 950), () => json(run(950)));
  http.once("GET", jobsUrl(j, 950), () => status(500));

  await sync(h);
  expect(http.matching("GET", jobsUrl(j, 950))).not.toHaveLength(0);
  expect(stored(h).latestRuns[j.id]?.summary).toBe("keep-v142");
});
});

describe("PR-1 round 8", () => {
  it("F05 leaves a branchless run unattributed when two refs share a workflow", async () => {
    const jMain = job("s-main", { workflow: "shared.yml", ref: "main" });
    const jRel = job("s-rel", { workflow: "shared.yml", ref: "release" });
    const h = fixture([jMain, jRel], {
      activeBatches: [batch("f05", [tracker(jMain, {
        runId: undefined, status: "dispatched", dispatchedAt: iso(NOW - 30_000),
      })])],
    });
    const listUrl = dispatchList(jMain);
    http.once("GET", listUrl, () => json({
      workflow_runs: [run(810, { created_at: iso(NOW - 10_000), head_branch: undefined })],
    }));

    await sync(h);
    expect(http.matching("GET", listUrl)).toHaveLength(1);
    expect(stored(h).activeBatches[0]!.items[0]!.runId).toBeUndefined();
  });

  it("F06 keeps watch-delay running when the post-dispatch recheck fails", async () => {
    const w = job("watch-delay");
    const d = job("due-now", { cron: "0 12 * * *" });
    const h = fixture([w, d], {
      activeBatches: [batch("f06", [tracker(w, { runId: 900, status: "running", runAttempt: 1 })])],
    });
    http.once("GET", runUrl(w, 900), () => json(run(900, { run_attempt: 1 })));
    http.once("POST", dispatchUrl(d), () => status(204));
    http.once("GET", runUrl(w, 900), () => status(500));

    await tick(h, NOW, { subrequestLimit: 10 });
    expect(http.matching("POST", dispatchUrl(d))).toHaveLength(1);
    expect(http.matching("GET", runUrl(w, 900))).toHaveLength(2);
    expect(http.matching("GET", jobsUrl(w, 900))).toHaveLength(0);
    expect(stored(h).activeBatches.find(b => b.batchId === "f06")?.items[0]?.status).toBe("running");
  });

  it("P2-01 preserves keep-alive progress when enabling the workflow is deferred", async () => {
    const ka = job("ka", { cron: "0 3 * * *", keepAlive: true });
    const h = fixture([ka], { lastKeepAliveAt: undefined, keepAliveCursor: undefined });
    http.once("GET", workflowUrl(ka), () => json({ state: "disabled_inactivity" }));

    await tick(h, NOW, { subrequestLimit: 1 });
    expect(http.matching("GET", workflowUrl(ka))).toHaveLength(1);
    expect(http.matching("PUT", `${workflowUrl(ka)}/enable`)).toHaveLength(0);
    expect(stored(h).lastKeepAliveAt).toBeUndefined();
    expect(stored(h).keepAliveCursor).toBeUndefined();
  });
});
