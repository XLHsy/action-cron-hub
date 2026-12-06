import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyAiConfigPlan,
  formatAiPlanHtml,
  isSubFiveMinCron,
  planAiConfigChange,
  planWithBuiltinNlp,
} from "../src/ai-config";
import type {
  ActiveBatch,
  AiConfigPlan,
  AppEnv,
  HubConfig,
  HubPersistedState,
  JobConfig,
  JobRunTracker,
  LatestRunSummary,
} from "../src/types";

const NOW_MS = Date.UTC(2025, 0, 15, 12);
const RUN_AT = new Date(NOW_MS).toISOString();
const MODEL_BASE_URL = "https://planner.example.test/v1";
const MODEL_ENDPOINT = `${MODEL_BASE_URL}/chat/completions`;
const MODEL_KEY = "test-ai-api-key";
const encoder = new TextEncoder();

type Preview = ReturnType<typeof planWithBuiltinNlp>;
type TargetType = "pause_job" | "resume_job" | "remove_job";

function countAttempt(attempts: Map<string, number>, key: string): void {
  attempts.set(key, (attempts.get(key) ?? 0) + 1);
}

class SimulatedKV {
  private readonly values = new Map<string, string>();
  private readonly putErrors = new Map<string, Error>();
  readonly getAttempts = new Map<string, number>();
  readonly putAttempts = new Map<string, number>();
  readonly deleteAttempts = new Map<string, number>();

  // Fixture setup and independent edits do not count as application writes.
  seedJson(key: string, value: HubConfig | HubPersistedState): void {
    this.values.set(key, JSON.stringify(value));
  }

  readJson<T>(key: string): T {
    const raw = this.values.get(key);
    if (raw === undefined) throw new Error(`Missing stored value for ${key}`);
    return JSON.parse(raw) as T;
  }

  async get(key: string, type: "text" | "json" = "text"): Promise<unknown> {
    countAttempt(this.getAttempts, key);
    const raw = this.values.get(key);
    if (raw === undefined) return null;
    return type === "json" ? JSON.parse(raw) : raw;
  }

  failNextPut(key: string, error: Error): void {
    this.putErrors.set(key, error);
  }

  async put(key: string, value: string): Promise<void> {
    countAttempt(this.putAttempts, key);
    const error = this.putErrors.get(key);
    if (error !== undefined) {
      this.putErrors.delete(key);
      throw error;
    }
    if (typeof value !== "string") throw new TypeError("KV value must be text");
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    countAttempt(this.deleteAttempts, key);
    this.values.delete(key);
  }
}

interface FetchAttempt {
  url: string;
  method: string;
  headers: Headers;
  redirect: string | undefined;
  signal: AbortSignal | null;
}

type FetchReply = (attempt: FetchAttempt) => Response | Promise<Response>;

class StrictMockFetch {
  private readonly posts = new Map<string, FetchReply>();
  readonly attempts: FetchAttempt[] = [];
  unexpectedAttempts = 0;

  constructor() {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const attempt: FetchAttempt = {
        url: request?.url ?? String(input),
        method: (init?.method ?? request?.method ?? "GET").toUpperCase(),
        headers: new Headers(input instanceof Request ? input.headers : init?.headers),
        redirect: init?.redirect ?? request?.redirect,
        signal: init?.signal ?? request?.signal ?? null,
      };
      this.attempts.push(attempt);
      const reply = this.posts.get(attempt.url);
      if (attempt.method !== "POST" || reply === undefined) {
        this.unexpectedAttempts++;
        throw new Error(`Unexpected fetch ${attempt.method} ${attempt.url}`);
      }
      return reply(attempt);
    });
  }

  post(url: string, reply: FetchReply): void {
    this.posts.set(url, reply);
  }
}

let http: StrictMockFetch;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(NOW_MS);
  http = new StrictMockFetch();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  expect(http.unexpectedAttempts).toBe(0);
});

function job(id: string, fields: Partial<JobConfig> = {}): JobConfig {
  return {
    id,
    name: id,
    repo: "acme/service",
    workflow: `${id}.yml`,
    ref: "main",
    cron: "0 8 * * *",
    timezone: "UTC",
    ...fields,
  };
}

function hub(jobs: JobConfig[] = []): HubConfig {
  return { timezone: "UTC", jobs };
}

function emptyState(): HubPersistedState {
  return { pausedJobs: [], firedMap: {}, latestRuns: {}, activeBatches: [] };
}

function setup(jobs: JobConfig[] = [], state = emptyState()) {
  const kv = new SimulatedKV();
  kv.seedJson("config:jobs", hub(jobs));
  kv.seedJson("hub:state", state);
  const env: AppEnv = {
    STATE_KV: kv as unknown as AppEnv["STATE_KV"],
    DEFAULT_TIMEZONE: "UTC",
  };
  return { env, kv };
}

function storedConfig(kv: SimulatedKV): HubConfig {
  return kv.readJson<HubConfig>("config:jobs");
}

function storedState(kv: SimulatedKV): HubPersistedState {
  return kv.readJson<HubPersistedState>("hub:state");
}

function expectNoWrites(kv: SimulatedKV): void {
  expect(kv.putAttempts.size).toBe(0);
  expect(kv.deleteAttempts.size).toBe(0);
}

async function expectStatus(operation: Promise<unknown>, status: 400 | 409): Promise<void> {
  await expect(operation).rejects.toBeInstanceOf(Error);
  await expect(operation).rejects.toMatchObject({ status });
}

function target(type: TargetType, jobId: string) {
  return { type, jobId, jobName: jobId };
}

function upsert(value: unknown) {
  return { type: "upsert_job", job: value };
}

function webPlan(...actions: unknown[]): Preview {
  const payload = {
    engine: "builtin-nlp",
    summary: "Confirmed configuration changes",
    createdAtMs: NOW_MS,
    actions,
  };
  return JSON.parse(JSON.stringify(payload)) as Preview;
}

function expectTargets(plan: AiConfigPlan, type: TargetType, ...ids: string[]): void {
  expect(plan.actions).toHaveLength(ids.length);
  for (const jobId of ids) {
    expect(plan.actions).toContainEqual(expect.objectContaining({ type, jobId }));
  }
}

function singleUpsert(plan: AiConfigPlan): JobConfig {
  expect(plan.actions).toHaveLength(1);
  const action = plan.actions[0];
  if (action?.type !== "upsert_job") throw new Error("Expected one upsert_job action");
  return action.job;
}

function serviceJobs(): JobConfig[] {
  return [
    job("alpha"),
    job("beta"),
    job("nightly"),
    job("missing", { repo: "acme/other" }),
  ];
}

const releaseJob = job("repo", {
  repo: "acme/repo",
  workflow: "ci.yml",
  ref: "release",
  cron: "0,30 9 * * *",
  timezone: "Asia/Tokyo",
});
const releasePrompt = "add acme/repo ci.yml at 0,30 9 * * * ref=release timezone=Asia/Tokyo";

function actionMessage(actions: readonly unknown[]): string {
  return JSON.stringify({ summary: "Requested configuration changes", actions });
}

function modelEnvelope(content: string, padding?: string): string {
  return JSON.stringify({ choices: [{ message: { content } }], padding });
}

function replyWithActions(actions: readonly unknown[]): void {
  http.post(MODEL_ENDPOINT, () => new Response(modelEnvelope(actionMessage(actions)), {
    headers: { "Content-Type": "application/json" },
  }));
}

async function providerPreview(prompt: string, jobs: JobConfig[] = []): Promise<Preview> {
  const { env } = setup(jobs);
  const plan = await planAiConfigChange(prompt, {
    ...env,
    AI_API_KEY: MODEL_KEY,
    AI_BASE_URL: MODEL_BASE_URL,
    AI_MODEL: "test-planner",
  });
  expect(http.attempts).toHaveLength(1);
  expect(http.attempts[0]).toMatchObject({ method: "POST", url: MODEL_ENDPOINT });
  expect(http.attempts[0]?.headers.get("authorization")).toBe(`Bearer ${MODEL_KEY}`);
  return plan;
}

function expectReleaseFallback(plan: AiConfigPlan, cron = releaseJob.cron): void {
  expect(plan.engine).toBe("builtin-nlp");
  expect(singleUpsert(plan)).toMatchObject({ ...releaseJob, cron });
}

describe("A1 planning limits", () => {
  it("[PR1-M1][F15] accepts 4096 characters and rejects 4097 with status 400", async () => {
    const { env, kv } = setup([job("alpha"), job("beta")]);
    const last = "pause beta";
    const boundary = "pause alpha".padEnd(4096 - last.length, "\n") + last;
    const oversized = boundary.replace("\n", "\n\n");

    expect(boundary).toHaveLength(4096);
    expectTargets(await planAiConfigChange(boundary, env), "pause_job", "alpha", "beta");
    expect(oversized).toHaveLength(4097);
    await expectStatus(planAiConfigChange(oversized, env), 400);
    expectNoWrites(kv);
  });

  it("[PR1-M1][F15][V7-F05] bounds the UTF-8 confirmation envelope for a short request", async () => {
    const prompt = "update alpha and beta ref=release";
    const jobs = [job("alpha"), job("beta")];
    const control = await planAiConfigChange(prompt, setup(jobs).env);
    expect(control.actions).toHaveLength(2);

    const inputs = { payload: "界".repeat(21 * 1024) };
    const plan = {
      ...control,
      actions: control.actions.map((action) => {
        if (action.type !== "upsert_job") throw new Error("Expected a ref update");
        return { ...action, job: { ...action.job, inputs } };
      }),
    };
    const serialized = JSON.stringify({ plan });
    expect(prompt.length).toBeLessThan(64);
    expect(serialized.length).toBeLessThan(120 * 1024);
    expect(encoder.encode(serialized).byteLength).toBeGreaterThan(120 * 1024);

    const { env, kv } = setup(jobs.map((entry) => ({ ...entry, inputs })));
    await expectStatus(planAiConfigChange(prompt, env), 400);
    expectNoWrites(kv);
  });
});

describe("A2 built-in intent parsing", () => {
  it("[PR1-L1][F14][V7-F02] removes the repository targets except nightly without an all qualifier", () => {
    const plan = planWithBuiltinNlp("remove acme/service except nightly", hub(serviceJobs()));
    expectTargets(plan, "remove_job", "alpha", "beta");
  });

  it("[PR1-L1][PR1-O1] requests clarification for an unresolved target or exclusion", () => {
    const config = hub(serviceJobs());
    for (const [prompt, unresolved] of [
      ["remove missing from acme/service", "missing"],
      ["remove acme/service except ghost", "ghost"],
    ] as const) {
      const plan = planWithBuiltinNlp(prompt, config);
      expect(plan.actions, prompt).toEqual([]);
      expect(plan.summary).toContain(unresolved);
      expect(plan.summary).toMatch(/请|clarif|specify/i);
    }
  });

  it("[PR1-O2][F14] resolves both named jobs for each pause synonym", () => {
    for (const verb of ["pause", "disable", "stop", "停用", "关闭"]) {
      const plan = planWithBuiltinNlp(`${verb} alpha and beta`, hub(serviceJobs()));
      expectTargets(plan, "pause_job", "alpha", "beta");
    }
  });

  it("[PR1-O3][V7-F02] parses a five-field cron after at and rejects a six-field schedule", () => {
    const plan = planWithBuiltinNlp("add acme/build daily.yml at 15 9 * * 1", hub());
    expect(singleUpsert(plan)).toMatchObject({
      repo: "acme/build", workflow: "daily.yml", cron: "15 9 * * 1",
    });

    const six = planWithBuiltinNlp("add acme/build daily.yml at 0 15 9 * * 1", hub());
    expect(six.actions).toEqual([]);
    expect(six.summary).toMatch(/cron|field|字段|表达式|五段|5/i);
  });

  it("[PR1-O3] preserves slash-containing refs and quoted workflow filenames", () => {
    const branch = planWithBuiltinNlp("add acme/site ci.yml ref=feature/build", hub());
    expect(singleUpsert(branch)).toMatchObject({
      repo: "acme/site", workflow: "ci.yml", ref: "feature/build",
    });

    const quoted = planWithBuiltinNlp('add acme/site "Daily Build.yml"', hub());
    expect(singleUpsert(quoted)).toMatchObject({ repo: "acme/site", workflow: "Daily Build.yml" });
  });

  it("[V7-F02] plans a workflow for an enterprise managed user account", () => {
    const plan = planWithBuiltinNlp("add alex_acme/repo ci.yml", hub());
    expect(singleUpsert(plan)).toMatchObject({ id: "repo", repo: "alex_acme/repo", workflow: "ci.yml" });
  });
});

describe("A3 external model validation and cron semantics", () => {
  it("[PR1-R1][F14][V7-F09] accepts equivalent reordered minutes and preserves the requested ref", async () => {
    replyWithActions([upsert({ ...releaseJob, cron: "30,0 9 * * *" })]);
    const plan = await providerPreview(releasePrompt);
    expect(plan.engine).toBe("llm");
    const planned = singleUpsert(plan);
    expect(planned).toMatchObject({ repo: "acme/repo", workflow: "ci.yml", ref: "release", timezone: "Asia/Tokyo" });
    expect(["0,30 9 * * *", "30,0 9 * * *"]).toContain(planned.cron);
  });

  it.each([
    {
      label: "an appended removal", prompt: "pause alpha",
      reply: [target("pause_job", "alpha"), target("remove_job", "beta")],
      type: "pause_job", ids: ["alpha"],
    },
    {
      label: "a substituted removal", prompt: "pause alpha",
      reply: [target("remove_job", "alpha")],
      type: "pause_job", ids: ["alpha"],
    },
    {
      label: "an additional pause target", prompt: "pause alpha",
      reply: [target("pause_job", "alpha"), target("pause_job", "beta")],
      type: "pause_job", ids: ["alpha"],
    },
    {
      label: "a substituted pause target", prompt: "pause alpha",
      reply: [target("pause_job", "beta")],
      type: "pause_job", ids: ["alpha"],
    },
    {
      label: "an excluded removal target", prompt: "remove acme/service except nightly",
      reply: [target("remove_job", "alpha"), target("remove_job", "nightly")],
      type: "remove_job", ids: ["alpha", "beta"],
    },
  ] as const)("[PR1-R1][F14] rejects $label and returns the requested targets", async (sample) => {
    replyWithActions(sample.reply);
    const plan = await providerPreview(sample.prompt, serviceJobs());
    expect(plan.engine).toBe("builtin-nlp");
    expectTargets(plan, sample.type, ...sample.ids);
  });

  it("[PR1-R1] rejects an additional upsert for another repository", async () => {
    replyWithActions([
      upsert(releaseJob),
      upsert({ ...releaseJob, id: "second", repo: "acme/second" }),
    ]);
    expectReleaseFallback(await providerPreview(releasePrompt));
  });

  it.each([
    { label: "a substituted repository", fields: { id: "second", repo: "acme/second" } },
    { label: "an omitted ref", fields: { ref: undefined } },
    { label: "a changed ref", fields: { ref: "main" } },
    { label: "an omitted timezone", fields: { timezone: undefined } },
    { label: "a changed timezone", fields: { timezone: "Europe/Paris" } },
    { label: "an unsafe extraction pattern", fields: { extractRegex: "(a|aa)+b" } },
    { label: "a non-string input", fields: { inputs: { retries: 2 } } },
  ])("[PR1-R1][V7-F09] preserves the explicit request after $label", async ({ fields }) => {
    replyWithActions([upsert({ ...releaseJob, ...fields })]);
    const plan = await providerPreview(releasePrompt);
    expectReleaseFallback(plan);
    const planned = singleUpsert(plan);
    expect(planned.extractRegex).toBeUndefined();
    expect(planned.inputs).toBeUndefined();
  });

  it.each(["ref", "timezone"] as const)(
    "[V7-F09] requires an explicit %s even when the stored value matches",
    async (field) => {
      replyWithActions([upsert({ ...releaseJob, [field]: undefined })]);
      const plan = await providerPreview("update repo ref=release timezone=Asia/Tokyo", [releaseJob]);
      expectReleaseFallback(plan);
    },
  );

  it.each([
    { field: "day of month", requested: "0 9 * * 1", returned: "0 9 1-31 * 1" },
    { field: "day of week", requested: "0 9 1 * *", returned: "0 9 1 * 0-6" },
  ])("[F16][V7-F09] rejects a changed $field wildcard flag", async ({ requested, returned }) => {
    const prompt = `add acme/repo ci.yml at ${requested} ref=release timezone=Asia/Tokyo`;
    replyWithActions([upsert({ ...releaseJob, cron: returned })]);
    expectReleaseFallback(await providerPreview(prompt), requested);
  });

  it.each([
    { layer: "response", body: "{" },
    { layer: "message", body: modelEnvelope("{") },
  ])("[PR1-R1] preserves the requested job after malformed $layer JSON", async ({ body }) => {
    http.post(MODEL_ENDPOINT, () => new Response(body, { headers: { "Content-Type": "application/json" } }));
    expectReleaseFallback(await providerPreview(releasePrompt));
  });

  it("[PR1-R1] cancels an unadvertised response stream after crossing 256 KiB", async () => {
    const limit = 256 * 1024;
    const message = actionMessage([upsert(releaseJob)]);
    const text = modelEnvelope(message, "界".repeat(120 * 1024));
    const bytes = encoder.encode(text);
    expect(text.length).toBeLessThan(limit);
    expect(bytes.byteLength).toBeGreaterThan(limit);

    let delivered = 0;
    let cancellations = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = bytes.subarray(delivered, delivered + 32 * 1024);
        if (chunk.byteLength === 0) {
          controller.close();
          return;
        }
        delivered += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        cancellations++;
      },
    }, { highWaterMark: 0 });
    const response = new Response(stream, { headers: { "Content-Type": "application/json" } });
    expect(response.headers.get("content-length")).toBeNull();

    http.post(MODEL_ENDPOINT, () => response);
    expectReleaseFallback(await providerPreview(releasePrompt));
    expect(delivered).toBeGreaterThan(limit);
    expect(delivered).toBeLessThan(bytes.byteLength);
    expect(cancellations).toBe(1);
  });

  it("[PR1-R1] aborts the provider request at 12 seconds and completes the built-in plan", async () => {
    let aborts = 0;
    http.post(MODEL_ENDPOINT, ({ signal }) => {
      if (!signal) throw new Error("Expected a request signal");
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborts++;
          reject(new Error("Model request aborted"));
        }, { once: true });
      });
    });

    const planning = providerPreview(releasePrompt);
    await vi.advanceTimersByTimeAsync(0);
    expect(http.attempts).toHaveLength(1);
    const signal = http.attempts[0]?.signal;
    await vi.advanceTimersByTimeAsync(11_999);
    expect(signal?.aborted).toBe(false);
    expect(aborts).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(aborts).toBe(1);
    expectReleaseFallback(await planning);
  });

  it("[PR1-R1] handles a cross-origin 302 with manual redirect handling", async () => {
    const location = "https://secondary.example.test/completions";
    http.post(MODEL_ENDPOINT, () => new Response(null, { status: 302, headers: { Location: location } }));
    expectReleaseFallback(await providerPreview(releasePrompt));
    expect(http.attempts[0]?.redirect).toBe("manual");
    const providerOrigin = new URL(MODEL_ENDPOINT).origin;
    expect(http.attempts.filter((attempt) =>
      new URL(attempt.url).origin !== providerOrigin && attempt.headers.has("authorization"),
    )).toEqual([]);
  });

  it("[F16] checks the five-minute boundary across hours, midnight and selected weekdays", () => {
    const samples: Array<[string, boolean]> = [
      ["2,58 8 * * *", false],
      ["0,59 8 * * *", false],
      ["0,5 8 * * *", false],
      ["0,4 8 * * *", true],
      ["0,59 8,9 * * *", true],
      ["0,59 0,23 * * *", true],
      ["0,59 0,23 * * 5,6", true],
      ["0,59 0,23 * * 5", false],
      ["0,59 0,23 * * 1", false],
    ];
    for (const [expression, expected] of samples) {
      expect(isSubFiveMinCron(expression), expression).toBe(expected);
    }
  });
});

async function expectInvalidApply(action: unknown): Promise<void> {
  const existing = job("existing");
  const { env, kv } = setup([existing]);
  const plan = webPlan(upsert(job("valid")), target("pause_job", "existing"), action);
  await expectStatus(applyAiConfigPlan(env, plan), 400);
  expectNoWrites(kv);
  expect(storedConfig(kv).jobs).toEqual([existing]);
  expect(storedState(kv)).toEqual(emptyState());
}

describe("A4 insert identity and apply validation", () => {
  it("[PR1-L5][F04][V7-F02] adds a release job alongside the main job for the same workflow", async () => {
    const prod = job("prod-publish", { repo: "acme/repo", workflow: "publish.yml" });
    const { env, kv } = setup([prod]);
    const plan = await planAiConfigChange("add acme/repo publish.yml id=release-publish ref=release", env);
    const added = singleUpsert(plan);
    expect(added).toMatchObject({ id: "release-publish", repo: prod.repo, workflow: prod.workflow, ref: "release" });
    expect(plan.actions[0]).toMatchObject({ expected: { existed: false } });
    expectNoWrites(kv);

    const result = await applyAiConfigPlan(env, plan);
    expect(result.appliedCount).toBe(1);
    const jobs = storedConfig(kv).jobs;
    expect(jobs).toHaveLength(2);
    expect(jobs).toContainEqual(expect.objectContaining(prod));
    expect(jobs).toContainEqual(expect.objectContaining({ id: added.id, repo: prod.repo, workflow: prod.workflow, ref: "release" }));
  });

  it("[PR1-L5][F05] allocates reports-2 and a 16-character hexadecimal plan ID at preview", async () => {
    const original = job("reports", { repo: "one/reports", workflow: "ci.yml" });
    const { env, kv } = setup([original]);
    const plan = await planAiConfigChange("add two/reports ci.yml", env);
    const added = singleUpsert(plan);
    expect(added).toMatchObject({ id: "reports-2", repo: "two/reports" });
    expect(encoder.encode(added.id).byteLength).toBeLessThanOrEqual(60);
    expect(plan.planId).toMatch(/^[0-9a-f]{16}$/i);
    expect(formatAiPlanHtml(plan)).toContain("reports-2");
    expectNoWrites(kv);

    await applyAiConfigPlan(env, plan);
    expect(storedConfig(kv).jobs.map(({ id, repo }) => [id, repo]).sort()).toEqual([
      ["reports", "one/reports"], ["reports-2", "two/reports"],
    ].sort());
  });

  it("[F05] reserves suffix space when a generated ID already occupies 60 bytes", () => {
    const base = "r".repeat(60);
    const plan = planWithBuiltinNlp(`add two/${base} ci.yml`, hub([job(base)]));
    const added = singleUpsert(plan);
    expect(added.id).toBe(`${base.slice(0, 58)}-2`);
    expect(encoder.encode(added.id).byteLength).toBe(60);
  });

  it("[PR1-L2][F03] rejects a parent path in a submitted workflow before writing", async () => {
    await expectInvalidApply(upsert(job("new-job", { workflow: "../x.yml" })));
  });

  it.each(["(a|aa)+b", "a.*a.*a.*a.*b", "(?=foo)bar", "a{129}"])(
    "[PR1-L2][F03] rejects the submitted extraction pattern %s before writing",
    async (extractRegex) => {
      await expectInvalidApply(upsert(job("new-job", { extractRegex })));
    },
  );

  it("[PR1-L2][F05] rejects a brand-new 61-byte ID before writing", async () => {
    const id = "j".repeat(61);
    expect(encoder.encode(id).byteLength).toBe(61);
    await expectInvalidApply(upsert(job(id)));
  });

  it("[PR1-L2][F03] rejects a non-string dispatch input before writing", async () => {
    await expectInvalidApply(upsert({ ...job("new-job"), inputs: { count: 2 } }));
  });

  it("[PR1-L2][F03] rejects a submitted pause for an unknown job before writing", async () => {
    await expectInvalidApply(target("pause_job", "absent"));
  });

  it("[FIX-09] inserts and updates an unrelated job alongside a legacy extraction pattern", async () => {
    const legacy = job("legacy", { extractRegex: "(a|aa)+b" });
    const { env, kv } = setup([legacy]);
    const insert = await planAiConfigChange("add acme/repo ci.yml id=build ref=release", env);
    expect(singleUpsert(insert)).toMatchObject({ id: "build", ref: "release" });
    expect((await applyAiConfigPlan(env, insert)).appliedCount).toBe(1);

    const update = await planAiConfigChange("update build ref=stable", env);
    expect(singleUpsert(update)).toMatchObject({ id: "build", ref: "stable" });
    expect((await applyAiConfigPlan(env, update)).appliedCount).toBe(1);
    const jobs = storedConfig(kv).jobs;
    expect(jobs).toHaveLength(2);
    expect(jobs).toContainEqual(expect.objectContaining(legacy));
    expect(jobs).toContainEqual(expect.objectContaining({ id: "build", repo: "acme/repo", ref: "stable" }));
  });
});

function tracker(entry: JobConfig): JobRunTracker {
  return {
    jobId: entry.id, jobName: entry.name, repo: entry.repo, workflow: entry.workflow,
    ref: entry.ref ?? "main", dispatchedAt: RUN_AT, status: "running", conclusion: null,
    redeliverCount: 0, retryCount: 0, maxRetries: 1, timeoutMinutes: 75,
  };
}

function batch(batchId: string, items: JobRunTracker[]): ActiveBatch {
  return { batchId, source: "cron", label: batchId, createdAt: RUN_AT, items };
}

function latest(jobId: string): LatestRunSummary {
  return { jobId, status: "completed", conclusion: "success", finishedAt: RUN_AT };
}

function expectPuts(kv: SimulatedKV, keys: string[]): void {
  expect([...kv.putAttempts]).toEqual(keys.map((key) => [key, 1]));
}

async function checkHalfCommit(change: "remove" | "insert", failedKey: "hub:state" | "config:jobs" = "hub:state"): Promise<void> {
  const jobs = [job("beta"), job("gamma")];
  if (change === "remove") jobs.push(job("alpha"));
  const before = { ...emptyState(), pausedJobs: ["alpha", "gamma"] };
  const { env, kv } = setup(jobs, before);
  const clause = change === "remove" ? "remove alpha" : "add acme/repo ci.yml id=alpha ref=release";
  const plan = await planAiConfigChange(`${clause}; pause beta`, env);
  expect(plan.actions).toHaveLength(2);
  expect(plan.actions).toContainEqual(expect.objectContaining({ type: "pause_job", jobId: "beta" }));

  const writeOrder = change === "insert" ? ["hub:state", "config:jobs"] : ["config:jobs", "hub:state"];
  const failedAt = writeOrder.indexOf(failedKey);
  kv.failNextPut(failedKey, new Error("429"));
  await expect(applyAiConfigPlan(env, plan)).rejects.toThrow(/^429$/);
  expectPuts(kv, writeOrder.slice(0, failedAt + 1));
  const committed = storedConfig(kv);
  if (change === "remove") {
    expect(committed.jobs.map((entry) => entry.id)).toEqual(["beta", "gamma"]);
  } else {
    expect(committed).toEqual(hub(jobs));
  }
  if (failedKey === "hub:state") expect(storedState(kv)).toEqual(before);
  else expect(storedState(kv).pausedJobs.sort()).toEqual(["beta", "gamma"]);

  const gammaEdit = { ref: "maintenance", cron: "45 13 * * *" };
  const edited = {
    ...committed,
    jobs: committed.jobs.map((entry) => entry.id === "gamma" ? { ...entry, ...gammaEdit } : entry),
  };
  kv.seedJson("config:jobs", edited);

  kv.putAttempts.clear();
  const retry = await applyAiConfigPlan(env, plan);
  expect(retry.appliedCount).toBe(2);
  expectPuts(kv, writeOrder.slice(failedAt));
  expect(storedConfig(kv)).toEqual(retry.config);
  expect(retry.config.jobs.find((entry) => entry.id === "gamma")).toMatchObject(gammaEdit);
  if (change === "remove") {
    expect(retry.config).toEqual(edited);
  } else {
    expect(retry.config.jobs.find((entry) => entry.id === "alpha")).toMatchObject({
      repo: "acme/repo", workflow: "ci.yml", ref: "release",
    });
  }
  expect(storedState(kv).pausedJobs.sort()).toEqual(["beta", "gamma"]);
  expect(kv.deleteAttempts.size).toBe(0);
}

describe("A5 preconditions, recovery and persisted state", () => {
  it("[PR1-L3][F02][V7-F05] rejects a stale removal when either the repo or the ref changed", async () => {
    const nightly = job("nightly");
    for (const replacement of [
      { ...nightly, repo: "acme/replacement" },
      { ...nightly, ref: "release" },
    ]) {
      const { env, kv } = setup([nightly]);
      const plan = await planAiConfigChange("remove nightly", env);
      expectTargets(plan, "remove_job", "nightly");
      expect(plan.actions[0]).toMatchObject({
        expected: { existed: true, repo: nightly.repo, workflow: nightly.workflow, ref: "main" },
      });
      kv.seedJson("config:jobs", hub([replacement]));

      await expectStatus(applyAiConfigPlan(env, plan), 409);
      expectNoWrites(kv);
      expect(storedConfig(kv).jobs).toEqual([replacement]);
    }
  });

  it("[PR1-L3][F05] rejects an insert when another repo took the allocated preview ID", async () => {
    const original = job("reports", { repo: "one/reports" });
    const { env, kv } = setup([original]);
    const plan = await planAiConfigChange("add two/reports ci.yml", env);
    expect(singleUpsert(plan).id).toBe("reports-2");
    const occupant = job("reports-2", { repo: "three/reports", workflow: "ci.yml", cron: "30 8 * * *" });
    kv.seedJson("config:jobs", hub([original, occupant]));

    await expectStatus(applyAiConfigPlan(env, plan), 409);
    expectNoWrites(kv);
    expect(storedConfig(kv).jobs).toEqual([original, occupant]);
  });

  it("[PR5-D4][PR5-D8][FIX-05][F02] commits each key once and replays a completed delete and insert", async () => {
    const before = { ...emptyState(), pausedJobs: ["nightly", "beta", "ghost-job"] };
    const { env, kv } = setup([job("alpha"), job("beta"), job("nightly")], before);
    const prompt = "remove nightly; add acme/repo ci.yml id=ghost-job ref=release; pause alpha; resume beta";
    const plan = await planAiConfigChange(prompt, env);
    expect(plan.actions).toHaveLength(4);
    expectNoWrites(kv);

    const first = await applyAiConfigPlan(env, plan);
    expect(first.appliedCount).toBe(4);
    const committed = storedConfig(kv);
    expect(committed.jobs.map((entry) => entry.id).sort()).toEqual(["alpha", "beta", "ghost-job"]);
    expect(committed.jobs.find((entry) => entry.id === "ghost-job")).toMatchObject({
      repo: "acme/repo", workflow: "ci.yml", ref: "release",
    });
    const state = storedState(kv);
    expect(state.pausedJobs).toEqual(["alpha"]);
    expect(kv.putAttempts.get("config:jobs") ?? 0).toBeLessThanOrEqual(1);
    expect(kv.putAttempts.get("hub:state") ?? 0).toBeLessThanOrEqual(1);

    const writes = new Map(kv.putAttempts);
    const replay = await applyAiConfigPlan(env, plan);
    expect(replay.appliedCount).toBe(4);
    expect(storedConfig(kv)).toEqual(committed);
    expect(storedState(kv)).toEqual(state);
    expect(kv.putAttempts).toEqual(writes);
    expect(kv.deleteAttempts.size).toBe(0);
  });

  it("[PR1-L4][F09] recovers a delete and pause after the state write fails", async () => {
    await checkHalfCommit("remove");
  });

  it.each(["hub:state", "config:jobs"] as const)("[PR1-L4][F09] recovers an insert and pause after %s fails", async (key) => {
    await checkHalfCommit("insert", key);
  });

  it("[PR5-D8][FIX-05] cleans removed and retargeted jobs from all four state collections", async () => {
    const alpha = job("alpha");
    const beta = job("beta");
    const gamma = job("gamma");
    const keptRun = tracker(gamma);
    const mixed = batch("mixed", [tracker(alpha), keptRun, tracker(beta)]);
    const emptied = batch("emptied", [tracker(alpha), tracker(beta)]);
    const untouched = batch("untouched", [keptRun]);
    const before: HubPersistedState = {
      pausedJobs: ["alpha", "beta", "gamma"],
      firedMap: { alpha: NOW_MS, beta: NOW_MS, gamma: NOW_MS - 60_000 },
      latestRuns: { alpha: latest("alpha"), beta: latest("beta"), gamma: latest("gamma") },
      activeBatches: [mixed, emptied, untouched],
    };
    const { env, kv } = setup([alpha, beta, gamma], before);
    const plan = await planAiConfigChange("remove alpha; update beta ref=release", env);
    expect((await applyAiConfigPlan(env, plan)).appliedCount).toBe(2);

    const jobs = storedConfig(kv).jobs;
    expect(jobs.map((entry) => entry.id).sort()).toEqual(["beta", "gamma"]);
    expect(jobs.find((entry) => entry.id === "beta")?.ref).toBe("release");
    const state = storedState(kv);
    expect(state.pausedJobs).toEqual(["gamma"]);
    expect(state.firedMap).toEqual({ gamma: NOW_MS - 60_000 });
    expect(state.latestRuns).toEqual({ gamma: latest("gamma") });
    expect(state.activeBatches).toEqual([{ ...mixed, items: [keptRun] }, untouched]);
  });

  it("[PR1-C2] preserves an existing extension field omitted from the submitted update", async () => {
    const base = job("reports", { repo: "acme/repo" });
    const { env, kv } = setup([{ ...base, customNote: "keep" } as JobConfig & { customNote: string }]);
    const preview = await planAiConfigChange("update reports ref=release", env);
    expect(singleUpsert(preview).ref).toBe("release");
    const action = preview.actions[0];
    if (action?.type !== "upsert_job") throw new Error("Expected a reports update");
    const submitted = {
      ...preview,
      actions: [{ ...action, job: { ...base, ref: "release" } }],
    };
    expect(submitted.actions[0]).toMatchObject({ expected: { existed: true } });
    expect(submitted.actions[0]).not.toHaveProperty("job.customNote");

    expect((await applyAiConfigPlan(env, submitted)).appliedCount).toBe(1);
    expect(storedConfig(kv).jobs).toEqual([
      expect.objectContaining({ id: "reports", ref: "release", customNote: "keep" }),
    ]);
  });

  it("[PR1-C1][FIX-06] applies a pre-upgrade Web plan without a plan ID or action preconditions", async () => {
    const existing = job("reports", { repo: "acme/repo" });
    const { env, kv } = setup([existing]);
    const legacy = webPlan({
      type: "update_cron", jobId: existing.id, jobName: existing.name,
      oldCron: existing.cron, newCron: "15 9 * * 1",
    }, target("pause_job", "reports"));
    expect(legacy).not.toHaveProperty("planId");
    for (const action of legacy.actions) expect(action).not.toHaveProperty("expected");

    const result = await applyAiConfigPlan(env, legacy);
    expect(result.appliedCount).toBe(2);
    expect(storedConfig(kv).jobs).toEqual([
      expect.objectContaining({ id: "reports", repo: "acme/repo", cron: "15 9 * * 1" }),
    ]);
    expect(storedState(kv).pausedJobs).toEqual(["reports"]);
  });
});

describe("L4B regression verification", () => {
  it.each([
    ["optional-only extractRegex", { extractRegex: "a?b?c?d?" }],
    ["overlength padded extractRegex", { extractRegex: " ".repeat(250) + "abcdefg" }],
    ["workflow ending in a tab", { workflow: "daily.yml\t" }],
  ] as const)("rejects %s before writing", async (_, fields) => {
    const { env, kv } = setup();
    const plan = await planAiConfigChange(releasePrompt, env);
    Object.assign(singleUpsert(plan), fields);

    await expectStatus(applyAiConfigPlan(env, plan), 400);
    expectNoWrites(kv);
  });

  it("clears a mixed batch's digest and keeps its surviving items in order", async () => {
    const jobs = ["beta", "alpha", "gamma"].map((id) => job(id));
    const items = jobs.map(tracker);
    const mixed = {
      ...batch("mixed", items),
      digestHtml: "<p>beta, alpha, gamma</p>",
      digestChunksSent: 1,
    };
    const { env, kv } = setup(jobs, { ...emptyState(), activeBatches: [mixed] });

    const plan = await planAiConfigChange("remove alpha", env);
    await applyAiConfigPlan(env, plan);

    const batches = storedState(kv).activeBatches ?? [];
    expect(batches).toHaveLength(1);
    expect(batches[0]?.items).toEqual([items[0], items[2]]);
    expect(batches[0]).not.toHaveProperty("digestHtml");
    expect(batches[0]).not.toHaveProperty("digestChunksSent");
  });

  it.each([
    ["name", { name: "Locally renamed" }],
    ["maxRetries", { maxRetries: 5 }],
  ] as const)("rejects a create collision differing only in %s", async (_, change) => {
    const { env, kv } = setup();
    const plan = await planAiConfigChange(releasePrompt, env);
    const planned = singleUpsert(plan);
    expect(planned).not.toMatchObject(change);
    kv.seedJson("config:jobs", hub([{ ...planned, ...change }]));

    await expectStatus(applyAiConfigPlan(env, plan), 409);
    expectNoWrites(kv);
  });

  it.each([0, 60_000])("keeps a later pause and run state recorded %i ms after preview", async (offset) => {
    const { env, kv } = setup();
    const create = await planAiConfigChange(releasePrompt, env);
    const added = singleUpsert(create);
    expect(create.createdAtMs).toBe(NOW_MS);
    await applyAiConfigPlan(env, create);

    const recordedAtMs = NOW_MS + offset;
    const runAt = new Date(recordedAtMs).toISOString();
    vi.setSystemTime(recordedAtMs);
    const pause = await planAiConfigChange(`pause ${added.id}`, env);
    await applyAiConfigPlan(env, pause);

    const configBeforeReplay = storedConfig(kv);
    const stateBeforeReplay = {
      ...storedState(kv),
      firedMap: { [added.id]: recordedAtMs },
      latestRuns: {
        [added.id]: {
          ...latest(added.id),
          runId: 42,
          finishedAt: runAt,
          targetKey: JSON.stringify([added.repo.toLowerCase(), added.workflow, added.ref || "main"]),
        },
      },
      activeBatches: [batch("later", [{ ...tracker(added), dispatchedAt: runAt }])],
    };
    expect(stateBeforeReplay.pausedJobs).toEqual([added.id]);
    kv.seedJson("hub:state", stateBeforeReplay);

    await applyAiConfigPlan(env, create);
    expect(storedConfig(kv)).toEqual(configBeforeReplay);
    expect(storedState(kv)).toEqual(stateBeforeReplay);
  });
  it.each([
    ["remove", "remove_job"],
    ["pause", "pause_job"],
    ["resume", "resume_job"],
  ] as const)("%s records the previewed cron and rejects a later cron change", async (verb, type) => {
    const alpha = job("alpha");
    const { env, kv } = setup([alpha], {
      ...emptyState(),
      pausedJobs: verb === "resume" ? [alpha.id] : [],
    });
    const plan = await planAiConfigChange(`${verb} alpha`, env);
    expect(plan.actions).toMatchObject([{ type, jobId: alpha.id, expected: { cron: alpha.cron } }]);

    kv.seedJson("config:jobs", hub([{ ...alpha, cron: "15 9 * * *" }]));
    await expectStatus(applyAiConfigPlan(env, plan), 409);
    expectNoWrites(kv);
  });

  it("applies a cron update followed by a pause of the same job", async () => {
    const { env, kv } = setup([job("alpha")]);
    const plan = await planAiConfigChange("update alpha 15 9 * * *; pause alpha", env);
    expect(plan.actions.map((action) => action.type)).toEqual(["update_cron", "pause_job"]);

    await applyAiConfigPlan(env, plan);
    expect(storedConfig(kv).jobs).toMatchObject([{ id: "alpha", cron: "15 9 * * *" }]);
    expect(storedState(kv).pausedJobs).toEqual(["alpha"]);
  });

  it.each([
    ["0,59 0,23 * * 5", false],
    ["0,59 0,23 28,1 2,3 *", true],
    ["0,59 0,23 * * 1,2", true],
  ] as const)("checks midnight spacing for %s", (cron, expected) => {
    expect(isSubFiveMinCron(cron)).toBe(expected);
  });

  it.each([
    { enabled: false },
    { keepAlive: false },
    { maxRetries: 5 },
  ])("uses the builtin create plan when the model adds %j", async (change) => {
    const builtin = await planAiConfigChange(releasePrompt, setup().env);
    replyWithActions([upsert({ ...singleUpsert(builtin), ...change })]);

    const plan = await providerPreview(releasePrompt);
    expect(plan.engine).toBe("builtin-nlp");
    expect(plan.actions).toEqual(builtin.actions);
  });

  it("keeps builtin order when the model reverses pause and resume", async () => {
    const pause = target("pause_job", "alpha");
    const resume = target("resume_job", "alpha");
    replyWithActions([resume, pause]);

    const plan = await providerPreview("pause alpha; resume alpha", [job("alpha")]);
    expect(plan.engine).toBe("builtin-nlp");
    expect(plan.actions).toMatchObject([pause, resume]);
  });

  it("omits local values from the model request and preserves them when applying the ref update", async () => {
    const alpha = { ...job("alpha"), inputs: { secretFlag: "keep-local" }, customNote: "internal" };
    const { env, kv } = setup([alpha]);
    const prompt = "update alpha ref=release";
    replyWithActions([upsert(job("alpha", { ref: "release" }))]);

    const plan = await planAiConfigChange(prompt, {
      ...env,
      AI_API_KEY: MODEL_KEY,
      AI_BASE_URL: MODEL_BASE_URL,
      AI_MODEL: "test-planner",
    });
    await applyAiConfigPlan(env, plan);

    expect(http.attempts).toMatchObject([{ method: "POST", url: MODEL_ENDPOINT }]);
    const [input, init] = vi.mocked(globalThis.fetch).mock.calls[0]!;
    const body = JSON.stringify(await new Request(input, init).json());
    expect(body).toContain("alpha");
    expect(body).not.toContain("keep-local");
    expect(body).not.toContain("internal");
    expect(storedConfig(kv).jobs).toMatchObject([{ ...alpha, ref: "release" }]);
  });
});

describe("R3 regression verification", () => {
  it.each([
    "\\p{(a|aa)+}",
    "\\P{(a+)+}",
    "\\u{(a|aa)+}",
  ])("R01 returns 400 for extractRegex %s", async (extractRegex) => {
    const { env, kv } = setup();
    const plan = webPlan(upsert(job("report", { extractRegex })));

    await expectStatus(applyAiConfigPlan(env, plan), 400);
    expectNoWrites(kv);
  });

  it("R01 accepts fixed-width Unicode and hexadecimal escapes", async () => {
    const { env, kv } = setup();
    const extractRegex = "\\u0041\\x42";
    const plan = webPlan(upsert(job("report", { extractRegex })));

    await applyAiConfigPlan(env, plan);
    expect(storedConfig(kv).jobs).toMatchObject([
      { id: "report", extractRegex },
    ]);
  });

  it("R03 clears the existing ghost pause before committing the new job on retry", async () => {
    const { env, kv } = setup([], { ...emptyState(), pausedJobs: ["ghost"] });
    const plan = await planAiConfigChange("add acme/repo ci.yml id=ghost", env);
    const ghost = singleUpsert(plan);
    expect(ghost).toMatchObject({ id: "ghost", repo: "acme/repo", workflow: "ci.yml" });

    kv.failNextPut("hub:state", Object.assign(
      new Error("KV PUT failed: 429 Too Many Requests"),
      { status: 429 },
    ));
    await expect(applyAiConfigPlan(env, plan)).rejects.toMatchObject({ status: 429 });
    expect([...kv.putAttempts]).toEqual([["hub:state", 1]]);
    expect(storedConfig(kv).jobs).toEqual([]);
    expect(storedState(kv).pausedJobs).toEqual(["ghost"]);

    kv.putAttempts.clear();
    await applyAiConfigPlan(env, plan);
    expect([...kv.putAttempts]).toEqual([["hub:state", 1], ["config:jobs", 1]]);
    expect(storedState(kv).pausedJobs).toEqual([]);
    expect(storedConfig(kv).jobs).toEqual([ghost]);
  });

  it("R03 preserves a later pause and release run when replaying a committed ref change", async () => {
    const alpha = job("alpha", { repo: "acme/alpha", workflow: "daily.yml" });
    const { env, kv } = setup([alpha]);
    const plan = await planAiConfigChange("update alpha ref=release", env);
    expect(plan.createdAtMs).toBe(NOW_MS);

    const release = { ...alpha, ref: "release" };
    await applyAiConfigPlan(env, plan);
    expect(storedConfig(kv).jobs).toMatchObject([release]);

    const recordedAtMs = NOW_MS + 1_000;
    const runAt = new Date(recordedAtMs).toISOString();
    vi.setSystemTime(recordedAtMs);
    const pause = await planAiConfigChange("pause alpha", env);
    await applyAiConfigPlan(env, pause);

    const configBeforeReplay = storedConfig(kv);
    const stateBeforeReplay = {
      ...storedState(kv),
      firedMap: { alpha: recordedAtMs },
      latestRuns: {
        alpha: {
          ...latest("alpha"),
          runId: 42,
          finishedAt: runAt,
          targetKey: JSON.stringify([release.repo.toLowerCase(), release.workflow, release.ref]),
        },
      },
      activeBatches: [batch("later", [{ ...tracker(release), dispatchedAt: runAt }])],
    };
    expect(stateBeforeReplay.pausedJobs).toEqual(["alpha"]);
    kv.seedJson("hub:state", stateBeforeReplay);

    await applyAiConfigPlan(env, plan);
    expect(storedConfig(kv)).toEqual(configBeforeReplay);
    expect(storedState(kv)).toEqual(stateBeforeReplay);
  });
});

describe("R4 regression verification", () => {
  it.each([
    { change: "create", jobs: [], prompt: "add acme/alpha daily.yml ref=release" },
    { change: "retarget", jobs: [job("alpha")], prompt: "update alpha ref=release" },
  ])("F03 preserves an immediate pause when replaying a $change with no run history", async ({ jobs, prompt }) => {
    const { env, kv } = setup(jobs);
    const plan = await planAiConfigChange(prompt, env);
    await applyAiConfigPlan(env, plan);
    expect(storedConfig(kv).jobs).toMatchObject([{ id: "alpha", ref: "release" }]);

    const pause = await planAiConfigChange("pause alpha", env);
    await applyAiConfigPlan(env, pause);
    expect(storedState(kv)).toEqual({ ...emptyState(), pausedJobs: ["alpha"] });

    await applyAiConfigPlan(env, plan);
    expect(storedState(kv).pausedJobs).toEqual(["alpha"]);
  });

  it.each([
    ["a#b.yml", "c", true],
    ["a", "b.yml#c", false],
  ] as const)("F09 checks the recorded run against workflow %s at ref %s", async (workflow, ref, matches) => {
    const alpha = job("alpha", { workflow, ref });
    const run = { ...latest("alpha"), targetKey: JSON.stringify([alpha.repo, "a#b.yml", "c"]) };
    const { env, kv } = setup([alpha], { ...emptyState(), latestRuns: { alpha: run } });
    const replay = webPlan({ ...upsert(alpha), expected: { existed: false } });

    await applyAiConfigPlan(env, replay);
    expect(storedState(kv).latestRuns).toEqual(matches ? { alpha: run } : {});
  });

  it.each(["(.)+(.)+", "(?:.)+foo(?:.)+"])("F10 rejects extractRegex %s before writing", async (extractRegex) => {
    await expectInvalidApply(upsert(job("report", { extractRegex })));
  });

  it("F11 omits an unrequested customNote when persisting an LLM create", async () => {
    const { env, kv } = setup();
    replyWithActions([upsert({ ...releaseJob, customNote: "injected" })]);
    const plan = await providerPreview(releasePrompt);
    expect(plan.engine).toBe("llm");

    await applyAiConfigPlan(env, plan);
    const jobs = storedConfig(kv).jobs;
    expect(jobs).toMatchObject([releaseJob]);
    expect(jobs[0]).not.toHaveProperty("customNote");
  });
});

describe("R5 regression verification", () => {
  it.each(["hub:state", "config:jobs"] as const)("recovers a paused retarget with no run history after %s returns 429", async (key) => {
    const alpha = job("alpha");
    const before = { ...emptyState(), pausedJobs: ["alpha"] };
    const { env, kv } = setup([alpha], before);
    const plan = await planAiConfigChange("update alpha ref=release", env);
    kv.failNextPut(key, Object.assign(new Error("Too Many Requests"), { status: 429 }));

    await expect(applyAiConfigPlan(env, plan)).rejects.toMatchObject({ status: 429 });
    const stateFailed = key === "hub:state";
    expectPuts(kv, stateFailed ? ["hub:state"] : ["hub:state", "config:jobs"]);
    expect(storedConfig(kv)).toEqual(hub([alpha]));
    expect(storedState(kv)).toEqual(stateFailed ? before : emptyState());

    kv.putAttempts.clear();
    await applyAiConfigPlan(env, plan);
    expectPuts(kv, stateFailed ? ["hub:state", "config:jobs"] : ["config:jobs"]);
    expect(storedState(kv)).toEqual(emptyState());
    expect(storedConfig(kv).jobs).toMatchObject([{ ...alpha, ref: "release" }]);
  });

  it("keeps a later pause on alpha when replay reapplies beta's pause", async () => {
    const { env, kv } = setup([job("alpha"), job("beta")]);
    const plan = await planAiConfigChange("update alpha ref=release; pause beta", env);
    await applyAiConfigPlan(env, plan);
    expect(storedConfig(kv).jobs.find((entry) => entry.id === "alpha")?.ref).toBe("release");
    expect(storedState(kv).pausedJobs).toEqual(["beta"]);

    const operator = await planAiConfigChange("pause alpha; resume beta", env);
    await applyAiConfigPlan(env, operator);
    expect(storedState(kv).pausedJobs).toEqual(["alpha"]);

    await applyAiConfigPlan(env, plan);
    expect(storedState(kv).pausedJobs.sort()).toEqual(["alpha", "beta"]);
  });

  it("cleans stale run history on replay while preserving the current pause", async () => {
    const alpha = job("alpha", { ref: "release" });
    const { env, kv } = setup([alpha], {
      pausedJobs: ["alpha"],
      firedMap: { alpha: NOW_MS - 60_000 },
      latestRuns: { alpha: { ...latest("alpha"), targetKey: JSON.stringify([alpha.repo, alpha.workflow, "main"]) } as LatestRunSummary },
      activeBatches: [batch("old", [tracker({ ...alpha, ref: "main" })])],
    });
    await applyAiConfigPlan(env, webPlan({ ...upsert(alpha), expected: { existed: false } }));
    expect(storedState(kv)).toEqual({ ...emptyState(), pausedJobs: ["alpha"], firedMap: { alpha: NOW_MS - 60_000 } });
  });

  it("preserves customNote on a cron-only update", async () => {
    const alpha = { ...job("alpha"), customNote: "keep-on-cron" };
    const { env, kv } = setup([alpha]);
    const plan = await planAiConfigChange("update alpha 15 9 * * *", env);
    expect(plan.actions).toMatchObject([{ type: "update_cron" }]);

    await applyAiConfigPlan(env, plan);
    expect(storedConfig(kv).jobs).toMatchObject([{ ...alpha, cron: "15 9 * * *" }]);
  });

  it("rejects a workflow filename containing a C1 control character", async () => {
    await expectInvalidApply(upsert(job("report", { workflow: "ci\u0085.yml" })));
  });

  it("preserves an unchanged legacy extraction pattern through a cron update", async () => {
    const alpha = job("alpha", { extractRegex: "(a|aa)+b" });
    const { env, kv } = setup([alpha]);
    const plan = await planAiConfigChange("update alpha 15 9 * * *", env);
    expect(plan.actions).toMatchObject([{ type: "update_cron" }]);

    await applyAiConfigPlan(env, plan);
    expect(storedConfig(kv).jobs).toMatchObject([{ ...alpha, cron: "15 9 * * *" }]);
  });

  it("rejects changing an existing extraction pattern to an unsafe one", async () => {
    const alpha = job("alpha", { extractRegex: "success" });
    const { env, kv } = setup([alpha]);
    const plan = webPlan(upsert({ ...alpha, extractRegex: "(a|aa)+b" }));

    await expectStatus(applyAiConfigPlan(env, plan), 400);
    expectNoWrites(kv);
    expect(storedConfig(kv).jobs).toEqual([alpha]);
  });
});

describe("R6 regression verification", () => {
  it("A01a removes only the job named on", async () => {
    const config = hub([job("on"), job("alpha")]);
    const { actions } = await planWithBuiltinNlp("remove on from acme/service", config);
    expect(actions).toMatchObject([{ jobId: "on" }]);

    const { env, kv } = setup(config.jobs);
    await applyAiConfigPlan(env, webPlan(...actions));
    expect(storedConfig(kv).jobs.map(({ id }) => id)).toEqual(["alpha"]);
  });

  it("A01b returns no actions when the repo has no job named on", async () => {
    const plan = await planWithBuiltinNlp("remove on from acme/service", hub([job("alpha"), job("beta")]));
    expect(plan.actions).toEqual([]);
  });

  it("A03 retries state cleanup and job creation after a mixed plan hits a 429", async () => {
    const jobA = job("alpha");
    const jobB = job("beta");
    const before = { ...emptyState(), pausedJobs: [jobB.id] };
    const { env, kv } = setup([jobA], before);
    const plan = webPlan(
      { ...upsert(jobA), expected: { existed: false } },
      { ...upsert(jobB), expected: { existed: false } },
    );
    kv.failNextPut("hub:state", Object.assign(new Error("Too Many Requests"), { status: 429 }));

    await expect(applyAiConfigPlan(env, plan)).rejects.toMatchObject({ status: 429 });
    expectPuts(kv, ["hub:state"]);
    expect(storedConfig(kv)).toEqual(hub([jobA]));
    expect(storedState(kv)).toEqual(before);

    kv.putAttempts.clear();
    await applyAiConfigPlan(env, plan);
    expectPuts(kv, ["hub:state", "config:jobs"]);
    expect(storedState(kv)).toEqual(emptyState());
    expect(storedConfig(kv).jobs).toMatchObject([jobA, jobB]);
  });

  it("A04 preserves a fire time and a same-target run that predate a replayed create", async () => {
    const alpha = job("alpha");
    const { env, kv } = setup();
    const plan = webPlan({ ...upsert(alpha), expected: { existed: false } });
    await applyAiConfigPlan(env, plan);
    expect(storedConfig(kv).jobs).toMatchObject([alpha]);

    const beforeCreate = NOW_MS - 60_000;
    const history = {
      ...emptyState(),
      firedMap: { alpha: beforeCreate },
      latestRuns: {
        alpha: {
          ...latest("alpha"),
          targetKey: JSON.stringify([alpha.repo, alpha.workflow, alpha.ref]),
          finishedAt: new Date(beforeCreate).toISOString(),
        },
      },
    };
    kv.seedJson("hub:state", history);

    await applyAiConfigPlan(env, plan);
    expect(storedState(kv)).toEqual(history);
  });
});

describe("PR-2 round 7", () => {
  it("#1a requests clarification when 'on' matches no job to pause", async () => {
    const plan = await planWithBuiltinNlp("pause on in acme/service", hub([job("alpha"), job("beta")]));
    expect(plan.actions).toEqual([]);
  });

  it("#1b removes only the job named 'on'", async () => {
    const alpha = job("alpha");
    const jobs = [job("on"), alpha];
    const plan = await planWithBuiltinNlp("remove on in acme/service", hub(jobs));
    expect(plan.actions).toHaveLength(1);

    const { env, kv } = setup(jobs);
    await applyAiConfigPlan(env, webPlan(...plan.actions));
    expect(storedConfig(kv).jobs).toMatchObject([alpha]);
  });

  it("#3 updates customNote through a direct web edit", async () => {
    const alpha = { ...job("alpha"), customNote: "initial" };
    const updated = { ...alpha, customNote: "updated" };
    const { env, kv } = setup([alpha]);
    const plan = webPlan({
      ...upsert(updated),
      expected: { existed: true, repo: alpha.repo, workflow: alpha.workflow, ref: alpha.ref, cron: alpha.cron },
    });
    await applyAiConfigPlan(env, plan);
    expect(storedConfig(kv).jobs).toMatchObject([updated]);
  });

  it("#14 keeps alpha paused through a config 429 and commits both changes on retry", async () => {
    const alpha = job("alpha");
    const beta = job("beta");
    const before = { ...emptyState(), pausedJobs: [alpha.id] };
    const { env, kv } = setup([alpha], before);
    const plan = webPlan(target("remove_job", "alpha"), upsert(beta));
    kv.failNextPut("config:jobs", Object.assign(new Error("Too Many Requests"), { status: 429 }));

    await expect(applyAiConfigPlan(env, plan)).rejects.toMatchObject({ status: 429 });
    expectPuts(kv, ["config:jobs"]);
    expect(storedConfig(kv)).toEqual(hub([alpha]));
    expect(storedState(kv)).toEqual(before);

    kv.putAttempts.clear();
    await applyAiConfigPlan(env, plan);
    expectPuts(kv, ["config:jobs", "hub:state"]);
    expect(storedConfig(kv).jobs).toMatchObject([beta]);
    expect(storedState(kv)).toMatchObject({ pausedJobs: [] });
  });
});

describe("PR-2 round 8", () => {
  it("F01 produces no actions when two jobs match a repository removal", async () => {
    const plan = await planWithBuiltinNlp("remove a job from acme/service", hub([job("alpha"), job("beta")]));
    expect(plan.actions).toEqual([]);
  });

  it("F02 keeps alpha paused when its replacement config write returns 429", async () => {
    const alpha = job("alpha", { ref: "main" });
    const { env, kv } = setup([alpha], { ...emptyState(), pausedJobs: ["alpha"] });
    const plan = webPlan(target("remove_job", "alpha"), upsert(job("alpha", { ref: "release" })));
    kv.failNextPut("config:jobs", Object.assign(new Error("Too Many Requests"), { status: 429 }));

    await expect(applyAiConfigPlan(env, plan)).rejects.toMatchObject({ status: 429 });
    expectPuts(kv, ["config:jobs"]);
    expect(storedState(kv).pausedJobs).toContain("alpha");
  });

  it("F03 clears stale state on retry after removing alpha and retargeting beta", async () => {
    const alpha = job("alpha", { ref: "main" });
    const beta = job("beta", { ref: "main" });
    const betaRelease = { ...beta, ref: "release" };
    const { env, kv } = setup([alpha, beta], {
      ...emptyState(),
      pausedJobs: ["alpha", "beta"],
      firedMap: { alpha: NOW_MS - 60_000, beta: NOW_MS - 60_000 },
      latestRuns: { beta: latest("beta") },
    });
    const plan = webPlan(target("remove_job", "alpha"), {
      ...upsert(betaRelease),
      expected: { existed: true, repo: beta.repo, workflow: beta.workflow, ref: "main", cron: beta.cron },
    });
    kv.failNextPut("hub:state", Object.assign(new Error("Service Unavailable"), { status: 503 }));

    await expect(applyAiConfigPlan(env, plan)).rejects.toMatchObject({ status: 503 });
    expect(storedConfig(kv).jobs).toMatchObject([betaRelease]);
    expect(storedState(kv).pausedJobs).toContain("beta");

    kv.putAttempts.clear();
    await applyAiConfigPlan(env, plan);
    const state = storedState(kv);
    expect(state.pausedJobs).toEqual([]);
    expect(state.firedMap).toEqual({});
    expect(state.latestRuns).toEqual({});
  });
});
