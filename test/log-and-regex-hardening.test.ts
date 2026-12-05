import { afterEach, describe, expect, it, vi } from "vitest";
import { DYNAMIC_JOBS_KV_KEY, loadHubState, saveHubState } from "../src/config";
import {
  discoverUserWorkflows,
  dispatchWorkflow,
  ensureWorkflowActive,
  extractCleanActionLog,
  fetchRunLogTail,
  fetchRunLogTailDetailed,
  findMatchingWorkflowRun,
  getLatestWorkflowRun,
  getWorkflowRun,
  parseRepoSlug,
  readResponseTailText,
  readResponseTailTextDetailed,
  rerunFailedJobs,
  rerunFailedJobsDetailed,
  validateWorkflowRef,
  verifyGitHubPat,
} from "../src/github";
import {
  compileSafeExtractRegex,
  DEFAULT_REGEX_STEP_BUDGET,
  MAX_EXTRACT_REGEX_LENGTH,
  MAX_GROUP_DEPTH,
  MAX_NFA_STATES,
  MAX_QUANTIFIER_REPEAT,
  validateSafeExtractRegex,
} from "../src/safe-regex";
import {
  generateLiveDigestHtml,
  runKeepAliveSweep,
  runScheduledTick,
  syncActiveBatchesNow,
  triggerManualBatch,
} from "../src/scheduler";
import type { AppEnv, HubConfig, HubPersistedState } from "../src/types";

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
}

function createEnv(kv: MemoryKV, overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    STATE_KV: kv as unknown as KVNamespace,
    GITHUB_PAT: "github_pat_pr2_test",
    DEFAULT_TIMEZONE: "Asia/Shanghai",
    LOG_TAIL_LINES: "5",
    ...overrides,
  };
}

describe("PR #2: Repo slug, workflow ref, discovery NaN, and case-insensitive dedup", () => {
  afterEach(() => vi.restoreAllMocks());

  it("accepts valid GitHub repo slugs (including leading-dot repos and mixed case) and rejects path traversal", () => {
    expect(parseRepoSlug("org/.github")).toEqual({ owner: "org", name: ".github" });
    expect(parseRepoSlug("user/.dotfiles")).toEqual({ owner: "user", name: ".dotfiles" });
    expect(parseRepoSlug("B/New")).toEqual({ owner: "B", name: "New" });
    expect(parseRepoSlug("RayWangQvQ/BiliBiliToolPro")).toEqual({
      owner: "RayWangQvQ",
      name: "BiliBiliToolPro",
    });
    expect(parseRepoSlug("mon/2026")).toEqual({ owner: "mon", name: "2026" });
    expect(parseRepoSlug("octo/my-repo.git")).toEqual({ owner: "octo", name: "my-repo.git" });

    const invalidSlugs = [
      "../..",
      "owner/..",
      "owner/.",
      "./repo",
      "../repo",
      "owner/repo.",
      "-owner/repo",
      "owner-/repo",
      "owner.dot/repo",
      "owner/repo/extra",
      "owner/",
      "/repo",
      "plain",
    ];
    for (const slug of invalidSlugs) {
      expect(() => parseRepoSlug(slug), `expected reject: ${slug}`).toThrow(/Invalid GitHub repo slug/);
    }
  });

  it("validates workflow refs and blocks traversal before issuing any outbound fetch", async () => {
    expect(validateWorkflowRef("daily.yml")).toBe("daily.yml");
    expect(validateWorkflowRef(" 123456 ")).toBe("123456");

    for (const bad of ["", "   ", ".", "..", "a/b.yml", "a\\b.yml", "daily\n.yml"]) {
      expect(() => validateWorkflowRef(bad), `expected reject: ${bad}`).toThrow(
        /Invalid GitHub workflow reference/,
      );
    }

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      throw new Error(`Unexpected fetch to ${String(input)}`);
    });

    await expect(
      dispatchWorkflow({ pat: "pat", repo: "owner/..", workflow: "daily.yml", ref: "main" }),
    ).rejects.toThrow(/Invalid GitHub repo slug/);
    await expect(
      dispatchWorkflow({ pat: "pat", repo: "owner/repo", workflow: "..", ref: "main" }),
    ).rejects.toThrow(/Invalid GitHub workflow reference/);

    // Read/poll helpers degrade safely without throwing AND without calling fetch
    expect(
      await findMatchingWorkflowRun({
        pat: "pat",
        repo: "owner/repo",
        workflow: "..",
        ref: "main",
        dispatchedAtIso: "2026-12-03T00:00:00Z",
      }),
    ).toEqual({ kind: "error", status: 0 });
    expect(await getLatestWorkflowRun({ pat: "pat", repo: "owner/..", workflow: "a.yml" })).toBeNull();
    expect(await getWorkflowRun({ pat: "pat", repo: "owner/..", runId: 1 })).toBeNull();
    expect(await rerunFailedJobs({ pat: "pat", repo: "owner/..", runId: 1 })).toBe(false);
    expect(
      await fetchRunLogTailDetailed({ pat: "pat", repo: "owner/..", runId: 1, maxLines: 5 }),
    ).toEqual({ log: "", streamCapped: false, failed: true, regexBudgetExhausted: false });
    expect(
      await ensureWorkflowActive({ pat: "pat", repo: "owner/repo", workflow: ".." }),
    ).toMatchObject({ failed: true, subrequestsUsed: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("guards NaN pagination in discoverUserWorkflows and matches lowercase managedKeys", async () => {
    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith("https://api.github.com/user/repos?")) {
        return Response.json([
          { full_name: "XLHsy/action-cron-hub", private: false, default_branch: "main" },
          { full_name: "bad/..", private: false, default_branch: "main" },
        ]);
      }
      if (url === "https://api.github.com/repos/XLHsy/action-cron-hub/actions/workflows?per_page=10") {
        return Response.json({
          workflows: [
            { id: 1, name: "Daily Checkin", path: ".github/workflows/daily.yml", state: "active" },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const result = await discoverUserWorkflows({
      pat: "pat",
      managedKeys: new Set(["xlhsy/action-cron-hub#daily.yml"]),
      page: Number.NaN,
      perPage: Number.NaN,
    });

    expect(result.page).toBe(1);
    expect(result.perPage).toBe(12);
    expect(requestedUrls[0]).toContain("per_page=12&page=1");
    expect(requestedUrls).toHaveLength(2);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.alreadyManaged).toBe(true);
  });

  it.each([
    {
      operation: "keepalive",
      request: () => ensureWorkflowActive({ pat: "pat", repo: "octo/demo", workflow: "daily.yml" }),
      expected: {
        repo: "octo/demo",
        workflow: "daily.yml",
        previousState: "http_503",
        reEnabled: false,
        failed: true,
        subrequestsUsed: 1,
      },
    },
    {
      operation: "discovery",
      request: () => discoverUserWorkflows({ pat: "pat", managedKeys: new Set() }),
      expected: {
        candidates: [],
        page: 1,
        perPage: 12,
        scannedRepos: 0,
        hasMore: false,
        nextPage: null,
      },
    },
    {
      operation: "rerun",
      request: () => rerunFailedJobsDetailed({ pat: "pat", repo: "octo/demo", runId: 1 }),
      expected: "rejected",
    },
  ])("returns the $operation result while HTTP 503 body cancellation is pending", async ({
    request,
    expected,
  }) => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(new ReadableStream<Uint8Array>({ cancel }), { status: 503 }),
      );

      const settled = vi.fn();
      void request().then(settled, settled);
      await vi.advanceTimersByTimeAsync(0);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(settled).toHaveBeenCalledExactlyOnceWith(expected);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates keepalive targets case-insensitively by repo", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        { id: "a", name: "A", repo: "Octo/Demo", workflow: "daily.yml", cron: "0 8 * * *" },
        { id: "b", name: "B", repo: "octo/demo", workflow: "daily.yml", cron: "30 8 * * *" },
      ],
    };

    const wfCalls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      wfCalls.push(url);
      if (url === "https://api.github.com/repos/Octo/Demo/actions/workflows/daily.yml") {
        return Response.json({ id: 1, name: "daily", path: ".github/workflows/daily.yml", state: "active" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const sweep = await runKeepAliveSweep(env, config, Date.parse("2026-12-03T04:00:00Z"));
    expect(sweep.totalTargets).toBe(1);
    expect(sweep.checkedCount).toBe(1);
    expect(wfCalls).toHaveLength(1);
  });
});

describe("PR #2: Linear-time Thompson NFA & linear noise divider scan", () => {
  it("supports standard regex subset with JS /i semantics, Unicode BMP, and emoji surrogate pairs", () => {
    const cases: Array<[string, string, boolean]> = [
      ["签到|积分|余额", "✅ 今日签到成功 +10", true],
      ["签到|积分|余额", "ordinary log line", false],
      ["🎉.*金币", "2026 🎉 任务完成 +10 金币", true],
      ["^OK$", "ok", true],
      ["^OK$", " ok ", false],
      ["^$", "", true],
      ["\\b(?:pass|fail)\\b", "result: PASS!", true],
      ["\\b(?:pass|fail)\\b", "password", false],
      ["[a-z0-9_]{3,5}", "ID_42", true],
      ["[Z-a]", "A", true],
      ["[Z-a]", "b", false],
      ["[^0-9]+", "12345", false],
      ["[^0-9]+", "12a45", true],
      ["[-a]+", "-A-", true],
      ["[a-]+", "a-", true],
      ["\\d+\\s+MB", "12  mb", true],
      ["é", "É", true],
      // Non-Unicode /i compatibility: Kelvin sign U+212A must NOT match ASCII 'k'
      ["k", "\u212a", false],
      ["foo\\x41\\u4e2d", "FOOa中", true],
      ["a+?b", "aaab", true],
    ];

    for (const [pattern, input, expected] of cases) {
      const compiled = compileSafeExtractRegex(pattern);
      expect(compiled.ok, `compile failed for ${pattern}`).toBe(true);
      if (compiled.ok) {
        expect(compiled.regex.test(input), `${pattern} on ${input}`).toEqual({
          matched: expected,
          budgetExceeded: false,
        });
      }
    }
  });

  it("enforces compile-time syntax whitelist and complexity caps", () => {
    const rejectedPatterns = [
      "",
      "a".repeat(MAX_EXTRACT_REGEX_LENGTH + 1),
      `a{${MAX_QUANTIFIER_REPEAT + 1}}`,
      `a{1,${MAX_QUANTIFIER_REPEAT + 1}}`,
      "a{5,2}",
      `${"(".repeat(MAX_GROUP_DEPTH + 1)}a${")".repeat(MAX_GROUP_DEPTH + 1)}`,
      "(a{30}){20}", // exceeds MAX_NFA_STATES (512)
      "(?=foo)bar",
      "(?!foo)bar",
      "(?<=foo)bar",
      "(?<!foo)bar",
      "(?<name>foo)",
      "(a)\\1",
      "a++",
      "a**",
      "a*??",
      "a{1,2}+",
      "^*",
      "$+",
      "\\b*",
      "[unclosed",
      "(unclosed",
      "unmatched)",
      "[z-a]",
      "[a-\\d]",
      "\\p{L}",
      "\\01",
      "trailing\\",
    ];

    for (const pat of rejectedPatterns) {
      const res = validateSafeExtractRegex(pat);
      expect(res.ok, `expected rejection for ${pat.slice(0, 40)}`).toBe(false);
    }

    const okMax = compileSafeExtractRegex("a".repeat(MAX_EXTRACT_REGEX_LENGTH));
    expect(okMax.ok).toBe(true);
    if (okMax.ok) {
      expect(okMax.regex.stateCount).toBeLessThanOrEqual(MAX_NFA_STATES);
    }
  });

  it("executes nested-quantifier and epsilon-cycle patterns in strictly linear time", () => {
    const nestedQuant1 = compileSafeExtractRegex("(a+)+$");
    expect(nestedQuant1.ok).toBe(true);
    if (nestedQuant1.ok) {
      const t0 = performance.now();
      const res = nestedQuant1.regex.test(`${"a".repeat(5000)}!`);
      const elapsedMs = performance.now() - t0;
      expect(res).toEqual({ matched: false, budgetExceeded: false });
      expect(elapsedMs).toBeLessThan(200);
    }

    const nestedQuant2 = compileSafeExtractRegex("(?:a*)*b");
    expect(nestedQuant2.ok).toBe(true);
    if (nestedQuant2.ok) {
      const t0 = performance.now();
      const res = nestedQuant2.regex.test(`${"a".repeat(3000)}c`);
      const elapsedMs = performance.now() - t0;
      expect(res).toEqual({ matched: false, budgetExceeded: false });
      expect(elapsedMs).toBeLessThan(200);
    }
  });

  it("aborts cleanly without partial results when total call step budget is exceeded, and never falls back to RegExp", () => {
    const compiled = compileSafeExtractRegex("a+b");
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      const lines = ["aaab", "a".repeat(500), "aaab"];
      const res = compiled.regex.filterLines(lines, 120);
      expect(res).toEqual({ matched: [], budgetExceeded: true });
    }

    // Unsupported lookaround combined with nested quantifiers must fall back to cleaned tail, never native RegExp
    const raw = [
      "2026-12-03T00:00:01Z line-1",
      `2026-12-03T00:00:02Z ${"a".repeat(40)}!`,
      "2026-12-03T00:00:03Z final-summary-line",
    ].join("\n");
    const t0 = performance.now();
    const out = extractCleanActionLog(raw, {
      maxLines: 2,
      forDigest: true,
      extractRegex: "(?:(a+)+)(?=b)",
    });
    expect(performance.now() - t0).toBeLessThan(100);
    expect(out).toBe(`${"a".repeat(40)}!\nfinal-summary-line`);
  });

  it("filters banner dividers linearly while preserving JS line-terminator and minimum-length semantics", () => {
    const longNonClosing = `${"=".repeat(40_000)}x`;
    const raw = [
      "2026-12-03T00:00:01Z ==========",
      "2026-12-03T00:00:02Z =========结束=========",
      "2026-12-03T00:00:03Z =====",
      "2026-12-03T00:00:04Z ===keep\rline===",
      `2026-12-03T00:00:05Z ${longNonClosing}`,
    ].join("\n");

    const t0 = performance.now();
    const out = extractCleanActionLog(raw, { maxLines: 10, forDigest: true });
    expect(performance.now() - t0).toBeLessThan(100);

    const lines = out.split("\n");
    expect(lines).not.toContain("==========");
    expect(lines).not.toContain("=========结束=========");
    expect(lines).toContain("=====");
    expect(lines).toContain("===keep\rline===");
    expect(lines).toContain(longNonClosing);
  });
});

describe("PR #2: Bounded log streaming, UTF-8 edges, safe redirects, and deadlines", () => {
  afterEach(() => vi.restoreAllMocks());

  it("retains both chunks when a default stream reuses its buffer", async () => {
    const buffer = new Uint8Array(4);
    const encoder = new TextEncoder();
    let emitted = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        encoder.encodeInto(emitted === 0 ? "one\n" : "two\n", buffer);
        controller.enqueue(buffer);
        emitted += 1;
        if (emitted === 2) {
          controller.close();
        }
      },
    }, { highWaterMark: 0 });

    expect(await readResponseTailTextDetailed(new Response(stream), 8, 8)).toEqual({
      text: "one\ntwo\n",
      truncated: false,
      streamCapped: false,
    });
  });

  it("caps consumed stream bytes, cancels reader (tolerating rejection), and trims incomplete UTF-8 at both edges", async () => {
    const encoder = new TextEncoder();
    let cancelCalled = false;
    let pulledChunks = 0;

    // Repeated multi-byte UTF-8 lines: each line is 17 bytes ("🎉签到-00\n" = 4+3+3+4+1 = 15 bytes)
    const sampleChunk = encoder.encode("🎉签到-01\n🎉签到-02\n🎉签到-03\n"); // 45 bytes
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        controller.enqueue(sampleChunk);
      },
      cancel() {
        cancelCalled = true;
        return Promise.reject(new Error("simulated cancel error"));
      },
    });

    // maxBytes = 40 (cuts mid-UTF-8 at head), maxTotalBytes = 70 (cuts mid-UTF-8 at tail)
    const res = await readResponseTailTextDetailed(new Response(stream), 40, 70);
    expect(cancelCalled).toBe(true);
    expect(res.streamCapped).toBe(true);
    expect(res.truncated).toBe(true);
    expect(res.text).not.toContain("\uFFFD");
    expect(pulledChunks).toBeLessThanOrEqual(4);
  });

  it("handles single oversized chunk, exact-cap EOF, cross-chunk newlines, and super-long single lines", async () => {
    const encoder = new TextEncoder();

    // 1. Single oversized chunk exceeding maxTotalBytes
    const big = encoder.encode("line-a\nline-b\nline-c\nline-d\nline-e\n");
    const cappedBig = await readResponseTailTextDetailed(new Response(big), 16, 20);
    expect(cappedBig.streamCapped).toBe(true);
    expect(cappedBig.truncated).toBe(true);
    expect(cappedBig.text).not.toContain("line-e");

    // 2. Exact cap followed immediately by EOF must NOT set streamCapped
    const exactBytes = encoder.encode("1234567890");
    const exactRes = await readResponseTailTextDetailed(new Response(exactBytes), 10, 10);
    expect(exactRes).toEqual({ text: "1234567890", truncated: false, streamCapped: false });

    // 3. Super-long single line without newline survives cap without losing content
    const singleLine = encoder.encode("A".repeat(50));
    const singleRes = await readResponseTailTextDetailed(new Response(singleLine), 20, 30);
    expect(singleRes.streamCapped).toBe(true);
    expect(singleRes.text).toBe("A".repeat(20));

    // 4. Multi-byte UTF-8 split across chunks decodes cleanly
    const emojiBytes = encoder.encode("hello 🎉\nworld ✅\n");
    const splitStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(emojiBytes.subarray(0, 8)); // splits inside 🎉
        controller.enqueue(emojiBytes.subarray(8));
        controller.close();
      },
    });
    const splitRes = await readResponseTailTextDetailed(new Response(splitStream), 64, 128);
    expect(splitRes).toEqual({
      text: "hello 🎉\nworld ✅\n",
      truncated: false,
      streamCapped: false,
    });
  });

  it.each([0, 1])("caps the number of reads for %i-byte chunks", async (chunkSize) => {
    let pulls = 0;
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const chunk = new Uint8Array(new ArrayBuffer(chunkSize)).fill(65);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel,
    }, { highWaterMark: 0 });

    const result = await readResponseTailTextDetailed(new Response(stream), 512, 1024);
    expect(pulls).toBe(256);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      text: "A".repeat(256 * chunkSize),
      truncated: true,
      streamCapped: true,
    });
  });

  it("limits the BYOB EOF probe to one byte after the accepted byte limit", async () => {
    const first = new Uint8Array(new ArrayBuffer(256)).fill(65);
    const second = new Uint8Array(new ArrayBuffer(64 * 1024)).fill(66);
    const delivered: number[] = [];
    const cancel = vi.fn();
    const stream = new ReadableStream({
      type: "bytes",
      pull(controller) {
        const byteController = controller as ReadableByteStreamController;
        const chunk = delivered.length === 0 ? first : second;
        const request = byteController.byobRequest;
        const view = request?.view;
        if (request && view) {
          const size = Math.min(view.byteLength, chunk.byteLength);
          new Uint8Array(view.buffer, view.byteOffset, size).set(chunk.subarray(0, size));
          delivered.push(size);
          request.respond(size);
        } else {
          delivered.push(chunk.byteLength);
          byteController.enqueue(chunk);
        }
      },
      cancel,
    });

    const result = await readResponseTailTextDetailed(new Response(stream), 256, 256);
    expect(delivered).toEqual([256, 1]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ text: "A".repeat(256), truncated: true, streamCapped: true });
  });

  it("trims incomplete UTF-8 at both edges without a newline", async () => {
    const result = await readResponseTailTextDetailed(new Response("🎉OK🎉END"), 6, 8);
    expect(result).toEqual({ text: "OK", truncated: true, streamCapped: true });
  });

  it("shares the PAT verification deadline across probes despite pending cancellation", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const signals: Array<AbortSignal | null | undefined> = [];
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        const signal = init?.signal;
        signals.push(signal);
        if (url === "https://api.github.com/user") {
          await new Promise<void>((resolve) => setTimeout(resolve, 6_000));
          return new Response(new ReadableStream<Uint8Array>({ cancel }), { status: 403 });
        }
        if (url === "https://api.github.com/user/repos?per_page=1") {
          return new Promise<Response>((_, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const outcome = verifyGitHubPat("pat").catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(signals[0]).toBeDefined();
      expect(signals[1]).toBe(signals[0]);

      await vi.advanceTimersByTimeAsync(3_999);
      expect(signals[1]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signals[1]?.aborted).toBe(true);
      expect(await outcome).toEqual(new Error("GitHub PAT verification timeout"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces manual redirect on both hops, rejects unsafe redirect targets, and aborts slow log streams on deadline", async () => {
    const badTargets = [
      "http://blob.core.windows.net/logs/1",
      "https://127.0.0.1/logs/1",
      "https://127.0.0.1./logs/1",
      "https://localhost./logs/1",
      "https://internal-host/logs/1",
      "https://user:pass@blob.core.windows.net/logs/1",
      "https://blob.core.windows.net:8443/logs/1",
    ];

    for (const badLocation of badTargets) {
      let hopCount = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/runs/10/jobs?per_page=10")) {
          return Response.json({ jobs: [{ id: 1, name: "j", status: "completed", conclusion: "success" }] });
        }
        if (url.endsWith("/actions/jobs/1/logs")) {
          hopCount += 1;
          return new Response(null, { status: 302, headers: { Location: badLocation } });
        }
        throw new Error(`Unsafe redirect followed: ${url}`);
      });

      const res = await fetchRunLogTailDetailed({
        pat: "pat",
        repo: "octo/demo",
        runId: 10,
        maxLines: 5,
      });
      expect(hopCount).toBe(1);
      expect(res).toEqual({ log: "", streamCapped: false, failed: true, regexBudgetExhausted: false });
      vi.restoreAllMocks();
    }

    // Second redirect hop must be rejected (manual redirect on signed blob fetch too)
    const blobCalls: Array<{ auth: string | null; redirect?: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/runs/11/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 2, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/actions/jobs/2/logs")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://pipelinesghubeus.blob.core.windows.net/logs/2?sig=ok" },
        });
      }
      if (url.startsWith("https://pipelinesghubeus.blob.core.windows.net/")) {
        blobCalls.push({
          auth: new Headers(init?.headers).get("Authorization"),
          redirect: init?.redirect,
        });
        return new Response(null, {
          status: 302,
          headers: { Location: "https://other.example.com/hop2" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const secondHop = await fetchRunLogTailDetailed({
      pat: "pat",
      repo: "octo/demo",
      runId: 11,
      maxLines: 5,
    });
    expect(blobCalls).toEqual([{ auth: null, redirect: "manual" }]);
    expect(secondHop).toEqual({ log: "", streamCapped: false, failed: true, regexBudgetExhausted: false });
    vi.restoreAllMocks();

    // Slow stalled stream must abort cleanly within shared deadline
    let streamCanceled = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/runs/12/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 3, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/actions/jobs/3/logs")) {
        const stalled = new ReadableStream<Uint8Array>({
          start() {
            // Never enqueues or closes
          },
          cancel() {
            streamCanceled = true;
          },
        });
        return new Response(stalled, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const t0 = performance.now();
    const timedOut = await fetchRunLogTailDetailed({
      pat: "pat",
      repo: "octo/demo",
      runId: 12,
      maxLines: 5,
      timeoutMs: 60,
    });
    expect(timedOut).toEqual({ log: "", streamCapped: false, failed: true, regexBudgetExhausted: false });
    expect(streamCanceled).toBe(true);
    expect(performance.now() - t0).toBeLessThan(1000);
    vi.restoreAllMocks();

    // Stream-capped response through fetchRunLogTail honors small maxTotalBytes (not raised to 64 KiB)
    const encoder = new TextEncoder();
    const chunk = encoder.encode("2026-12-03T00:00:01Z line-entry\n"); // 32 bytes
    let pulledBytes = 0;
    let pulledChunks = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/runs/13/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 4, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/actions/jobs/4/logs")) {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulledChunks += 1;
            pulledBytes += chunk.byteLength;
            controller.enqueue(chunk);
          },
        });
        return new Response(stream, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const cappedStr = await fetchRunLogTail({
      pat: "pat",
      repo: "octo/demo",
      runId: 13,
      maxLines: 5,
      maxTotalBytes: 256,
    });
    expect(cappedStr).toContain("日志体积超过单次读取上限");
    // 256 bytes = 8 chunks + at most 1 EOF probe chunk (+ internal stream buffering of 1 chunk)
    expect(pulledChunks).toBeLessThanOrEqual(11);
    expect(pulledBytes).toBeLessThanOrEqual(352);
  });
});

describe("PR #2: Polling exception containment, rerun visibility, and digest cache safety", () => {
  afterEach(() => vi.restoreAllMocks());

  it("handles malformed JSON in GitHub polling helpers and preserves firedMap (no Double-Dispatch)", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response("<html>502 gateway</html>", { status: 200 });
    });

    expect(
      await findMatchingWorkflowRun({
        pat: "pat",
        repo: "octo/demo",
        workflow: "daily.yml",
        ref: "main",
        dispatchedAtIso: "2026-12-03T00:00:00Z",
      }),
    ).toEqual({ kind: "error", status: 200 });
    expect(await getWorkflowRun({ pat: "pat", repo: "octo/demo", runId: 1 })).toBeNull();
    expect(await getLatestWorkflowRun({ pat: "pat", repo: "octo/demo", workflow: "daily.yml" })).toBeNull();
    expect(await ensureWorkflowActive({ pat: "pat", repo: "octo/demo", workflow: "daily.yml" })).toMatchObject({
      failed: true,
      previousState: "invalid_json",
    });
    vi.restoreAllMocks();

    // End-to-end: due job dispatches in step 1 while existing active batch item hits network failure in step 2.
    // `runScheduledTick` must NOT throw and MUST save `firedMap` so the next tick does NOT double-dispatch!
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        { id: "new-due", name: "New Due", repo: "demo/new", workflow: "new.yml", cron: "30 8 * * *" },
        { id: "old-active", name: "Old Active", repo: "demo/old", workflow: "old.yml", cron: "0 2 * * *" },
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const initialState: HubPersistedState = {
      firedMap: {},
      pausedJobs: [],
      activeBatches: [
        {
          batchId: "prev-batch",
          source: "cron",
          label: "prev",
          createdAt: "2026-12-03T00:20:00.000Z",
          items: [
            {
              jobId: "old-active",
              jobName: "Old Active",
              repo: "demo/old",
              workflow: "old.yml",
              ref: "main",
              dispatchedAt: "2026-12-03T00:20:00.000Z",
              status: "running",
              conclusion: null,
              runId: 888,
              redeliverCount: 0,
              retryCount: 0,
              maxRetries: 0,
              timeoutMinutes: 75,
            },
          ],
        },
      ],
      latestRuns: {},
      lastKeepAliveAt: "2026-12-03T00:00:00.000Z",
    };
    await saveHubState(env, initialState, Date.parse("2026-12-03T00:20:00Z"));

    let newDueDispatches = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "POST" && url.endsWith("/repos/demo/new/actions/workflows/new.yml/dispatches")) {
        newDueDispatches += 1;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/repos/demo/old/actions/runs/888")) {
        throw new Error("simulated network timeout on active poll");
      }
      if (url.includes("/repos/demo/new/actions/workflows/new.yml/runs")) {
        return Response.json({ workflow_runs: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const t0 = Date.parse("2026-12-03T00:30:05Z");
    const tick1 = await runScheduledTick(env, t0);
    expect(tick1.ok).toBe(true);
    expect(tick1.dispatchedJobs).toEqual(["new-due"]);
    expect(tick1.kvWritten).toBe(true);
    expect(newDueDispatches).toBe(1);

    // Verify firedMap persisted despite step 2 failure -> 2 minutes later still inside 6-min cron window, NO double-dispatch!
    const stateAfter1 = await loadHubState(env);
    expect(stateAfter1.firedMap["new-due"]).toBeDefined();

    const tick2 = await runScheduledTick(env, t0 + 2 * 60_000);
    expect(tick2.dispatchedJobs).toEqual([]);
    expect(newDueDispatches).toBe(1);
  });

  it.each(["header deadline", "HTTP 504", "HTTP 403"] as const)(
    "tracks the initial dispatch according to its outcome after %s",
    async (scenario) => {
      const kv = new MemoryKV();
      const env = createEnv(kv);
      const job = {
        id: "dispatch",
        name: "Dispatch",
        repo: "demo/dispatch",
        workflow: "daily.yml",
        cron: "0 8 * * *",
        keepAlive: false,
      };
      await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs: [job] }));

      const dispatchedAt = "2026-12-03T01:00:05.000Z";
      const nowMs = Date.parse(dispatchedAt);
      const run = {
        id: 906,
        run_attempt: 1,
        event: "workflow_dispatch",
        head_branch: "main",
        status: "completed",
        conclusion: "success",
        html_url: "https://github.com/demo/dispatch/actions/runs/906",
        created_at: "2026-12-03T01:00:06.000Z",
        updated_at: "2026-12-03T01:00:19.000Z",
      };
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const lookupWindows: Array<string | null> = [];
      let dispatchCalls = 0;
      let runVisible = false;

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === "POST" && url.pathname.endsWith("/daily.yml/dispatches")) {
          dispatchCalls += 1;
          if (scenario === "HTTP 504") {
            return new Response(new ReadableStream<Uint8Array>({ cancel }), { status: 504 });
          }
          if (scenario === "HTTP 403") {
            return new Response("Permission denied\nfor workflow", { status: 403 });
          }
          const signal = init.signal;
          return new Promise<Response>((_, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        if (url.pathname.endsWith("/daily.yml/runs")) {
          lookupWindows.push(url.searchParams.get("created"));
          return Response.json({ workflow_runs: runVisible ? [run] : [] });
        }
        if (url.pathname.endsWith("/runs/906/attempts/1/jobs")) {
          return Response.json({ jobs: [] });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      vi.useFakeTimers();
      try {
        vi.setSystemTime(nowMs);
        const dispatch = triggerManualBatch({ env, jobs: [job], source: "http", nowMs });
        const returned = vi.fn();
        void dispatch.then(returned, returned);
        if (scenario === "header deadline") {
          await vi.advanceTimersByTimeAsync(9_999);
          expect(dispatchCalls).toBe(1);
          expect(returned).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
        } else {
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(returned).toHaveBeenCalledTimes(1);
        const { batch } = await dispatch;

        if (scenario === "HTTP 403") {
          expect(batch.items[0]).toMatchObject({
            status: "dispatch_failed",
            errorDetail: "HTTP 403: Permission denied for workflow",
          });
          expect((await loadHubState(env)).activeBatches).toEqual([]);
          return;
        }
        if (scenario === "HTTP 504") {
          expect(cancel).toHaveBeenCalledTimes(1);
        }

        const trackedItem = { status: "dispatched", dispatchedAt, redeliverCount: 0 };
        expect(batch.items[0]).toMatchObject(trackedItem);
        expect((await loadHubState(env)).activeBatches[0]?.items[0]).toMatchObject(trackedItem);
        expect(await syncActiveBatchesNow(env, nowMs + 15_000)).toEqual({
          completedBatches: 0,
          activeRemaining: 1,
        });

        runVisible = true;
        expect(await syncActiveBatchesNow(env, nowMs + 20_000)).toEqual({
          completedBatches: 1,
          activeRemaining: 0,
        });
        expect(lookupWindows).toEqual([
          ">=2026-12-03T01:00:03Z",
          ">=2026-12-03T01:00:03Z",
        ]);
        expect(dispatchCalls).toBe(1);
        expect((await loadHubState(env)).latestRuns.dispatch).toMatchObject({
          runId: 906,
          runAttempt: 1,
          conclusion: "success",
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("enforces unified rerun visibility rule on manual refresh: ignores stale failure, settles fast success, and bounds wait", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: "123456:BOT", TG_CHAT_ID: "777" });
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        { id: "flaky", name: "Flaky", repo: "demo/flaky", workflow: "flaky.yml", cron: "0 9 * * *", maxRetries: 2 },
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const tStart = Date.parse("2026-12-03T01:00:00Z");
    const seedState: HubPersistedState = {
      firedMap: {},
      pausedJobs: [],
      activeBatches: [
        {
          batchId: "b1",
          source: "telegram",
          label: "manual",
          createdAt: "2026-12-03T01:00:00.000Z",
          items: [
            {
              jobId: "flaky",
              jobName: "Flaky",
              repo: "demo/flaky",
              workflow: "flaky.yml",
              ref: "main",
              dispatchedAt: "2026-12-03T01:00:00.000Z",
              status: "running",
              conclusion: null,
              runId: 901,
              redeliverCount: 0,
              retryCount: 0,
              maxRetries: 2,
              timeoutMinutes: 75,
            },
          ],
        },
      ],
      latestRuns: {},
    };
    await saveHubState(env, seedState, tStart);

    let rerunCalls = 0;
    let runState: { conclusion: "failure" | "success"; updatedAt: string } = {
      conclusion: "failure",
      updatedAt: "2026-12-03T01:01:00.000Z",
    };
    const tgMessages: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        tgMessages.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/repos/demo/flaky/actions/runs/901")) {
        return Response.json({
          id: 901,
          status: "completed",
          conclusion: runState.conclusion,
          html_url: "https://github.com/demo/flaky/actions/runs/901",
          created_at: "2026-12-03T01:00:05.000Z",
          run_started_at: "2026-12-03T01:00:05.000Z",
          updated_at: runState.updatedAt,
        });
      }
      if ((init?.method ?? "GET") === "POST" && url.endsWith("/repos/demo/flaky/actions/runs/901/rerun-failed-jobs")) {
        rerunCalls += 1;
        return new Response(null, { status: 201 });
      }
      if (url.endsWith("/repos/demo/flaky/actions/runs/901/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 9010, name: "j", status: "completed", conclusion: runState.conclusion }] });
      }
      if (url.endsWith("/repos/demo/flaky/actions/jobs/9010/logs")) {
        return new Response("2026-12-03T01:01:10Z ✅ 快速重跑成功\n", { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 1. First sync sees initial failure -> triggers rerun #1
    const s1 = await syncActiveBatchesNow(env, Date.parse("2026-12-03T01:01:05Z"));
    expect(s1).toEqual({ completedBatches: 0, activeRemaining: 1 });
    expect(rerunCalls).toBe(1);

    // 2. Manual refresh 3s later while GitHub still serves stale failure snapshot -> MUST stay running & NOT burn retry #2
    const s2 = await syncActiveBatchesNow(env, Date.parse("2026-12-03T01:01:08Z"));
    expect(s2).toEqual({ completedBatches: 0, activeRemaining: 1 });
    expect(rerunCalls).toBe(1);
    expect(tgMessages).toHaveLength(0);

    // 3. Fast new attempt completes with success 5s after rerun -> settles immediately on manual refresh!
    runState = { conclusion: "success", updatedAt: "2026-12-03T01:01:10.000Z" };
    const s3 = await syncActiveBatchesNow(env, Date.parse("2026-12-03T01:01:11Z"));
    expect(s3).toEqual({ completedBatches: 1, activeRemaining: 0 });
    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]).toContain("快速重跑成功");

    // 4. Visibility wait cutoff: if stale failure persists past 3 min and retries are exhausted, settles cleanly
    const exhaustedState: HubPersistedState = {
      firedMap: {},
      pausedJobs: [],
      activeBatches: [
        {
          batchId: "b2",
          source: "telegram",
          label: "cutoff",
          createdAt: "2026-12-03T02:00:00.000Z",
          items: [
            {
              jobId: "flaky",
              jobName: "Flaky",
              repo: "demo/flaky",
              workflow: "flaky.yml",
              ref: "main",
              dispatchedAt: "2026-12-03T02:01:00.000Z",
              status: "running",
              conclusion: null,
              runId: 901,
              redeliverCount: 0,
              retryCount: 2,
              maxRetries: 2,
              timeoutMinutes: 75,
            },
          ],
        },
      ],
      latestRuns: {},
    };
    await saveHubState(env, exhaustedState, Date.parse("2026-12-03T02:01:00Z"));
    runState = { conclusion: "failure", updatedAt: "2026-12-03T02:00:50.000Z" };

    // Inside 3-min window -> still waiting
    const w1 = await syncActiveBatchesNow(env, Date.parse("2026-12-03T02:02:00Z"));
    expect(w1).toEqual({ completedBatches: 0, activeRemaining: 1 });
    // Past 3-min visibility window -> settles instead of hanging forever
    const w2 = await syncActiveBatchesNow(env, Date.parse("2026-12-03T02:04:05Z"));
    expect(w2).toEqual({ completedBatches: 1, activeRemaining: 0 });
  });

  it("prevents cross-run summary bleed, guards NaN cached dates, reconstructs startedAt, and does not cache failed/capped logs", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        { id: "job-new-run", name: "新运行任务", repo: "demo/a", workflow: "a.yml", cron: "0 8 * * *" },
        { id: "job-cached-bad-date", name: "脏日期缓存", repo: "demo/b", workflow: "b.yml", cron: "0 8 * * *" },
        { id: "job-cached-good", name: "正常耗时缓存", repo: "demo/c", workflow: "c.yml", cron: "0 8 * * *" },
        { id: "job-capped", name: "超大日志任务", repo: "demo/d", workflow: "d.yml", cron: "0 8 * * *" },
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const seededState: HubPersistedState = {
      firedMap: {},
      pausedJobs: [],
      activeBatches: [],
      latestRuns: {
        "job-new-run": {
          jobId: "job-new-run",
          runId: 100,
          status: "completed",
          conclusion: "failure",
          finishedAt: "2026-12-02T00:30:00.000Z",
          summary: "❌ 昨日旧运行错误：Cookie已过期",
        },
        "job-cached-bad-date": {
          jobId: "job-cached-bad-date",
          runId: 200,
          status: "completed",
          conclusion: "success",
          finishedAt: "not-a-valid-iso-date",
          durationSeconds: Number.NaN,
          summary: "cached-ok",
        },
        "job-cached-good": {
          jobId: "job-cached-good",
          runId: 300,
          status: "completed",
          conclusion: "success",
          finishedAt: "2026-12-03T00:30:30.000Z",
          durationSeconds: 30,
          summary: "cached-30s",
        },
        "job-capped": {
          jobId: "job-capped",
          runId: 400,
          status: "completed",
          conclusion: "success",
          finishedAt: "2026-12-03T00:30:30.000Z",
          summary: "✅ 既有干净摘要不应被失败覆盖",
        },
      },
    };
    await saveHubState(env, seededState, Date.parse("2026-12-03T00:35:00Z"));

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/repos/demo/a/actions/workflows/a.yml/runs")) {
        // Brand new in-progress run #101 -> MUST NOT inherit run #100's error summary!
        return Response.json({
          workflow_runs: [
            {
              id: 101,
              status: "in_progress",
              conclusion: null,
              html_url: "https://github.com/demo/a/actions/runs/101",
              created_at: "2026-12-03T00:30:00.000Z",
              updated_at: "2026-12-03T00:31:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/repos/demo/b/actions/workflows/b.yml/runs")) {
        return new Response("upstream error", { status: 503 });
      }
      if (url.includes("/repos/demo/c/actions/workflows/c.yml/runs")) {
        return new Response("upstream error", { status: 503 });
      }
      if (url.includes("/repos/demo/d/actions/workflows/d.yml/runs")) {
        return Response.json({
          workflow_runs: [
            {
              id: 400,
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/demo/d/actions/runs/400",
              created_at: "2026-12-03T00:30:00.000Z",
              updated_at: "2026-12-03T00:30:30.000Z",
            },
          ],
        });
      }
      if (url.includes("/repos/demo/d/actions/runs/400/jobs")) {
        return new Response("timeout", { status: 504 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const html = await generateLiveDigestHtml(env, Date.parse("2026-12-03T01:00:00Z"), true);
    // 1. No cross-run summary bleed from run #100 into run #101
    expect(html).not.toContain("Cookie已过期");
    // 2. Bad cached date did not throw RangeError and renders fallback duration
    expect(html).toContain("cached-ok");
    expect(html).toContain("(-)");
    // 3. Valid durationSeconds reconstructed startedAt = finishedAt - 30s -> renders (30s) cleanly
    expect(html).toContain("cached-30s");
    expect(html).toContain("(30s)");
    // 4. Failed forced log refresh preserved existing cached clean summary without poisoning KV
    expect(html).toContain("既有干净摘要不应被失败覆盖");
    const afterState = await loadHubState(env);
    expect(afterState.latestRuns["job-capped"]?.summary).toBe("✅ 既有干净摘要不应被失败覆盖");
  });

  it("does not cache streamCapped log output as permanent summary in pollSingleItem or live digest", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: "123456:BOT", TG_CHAT_ID: "777" });
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        { id: "huge-log", name: "超大日志", repo: "demo/huge", workflow: "huge.yml", cron: "0 8 * * *" },
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    const seeded: HubPersistedState = {
      firedMap: {},
      pausedJobs: [],
      activeBatches: [
        {
          batchId: "b-huge",
          source: "telegram",
          label: "manual",
          createdAt: "2026-12-03T01:00:00.000Z",
          items: [
            {
              jobId: "huge-log",
              jobName: "超大日志",
              repo: "demo/huge",
              workflow: "huge.yml",
              ref: "main",
              dispatchedAt: "2026-12-03T01:00:00.000Z",
              status: "running",
              conclusion: null,
              runId: 505,
              redeliverCount: 0,
              retryCount: 0,
              maxRetries: 0,
              timeoutMinutes: 75,
            },
          ],
        },
      ],
      latestRuns: {
        "huge-log": {
          jobId: "huge-log",
          runId: 505,
          status: "completed",
          conclusion: "success",
          finishedAt: "2026-12-03T01:00:20.000Z",
          summary: "✅ 已有干净缓存",
        },
      },
    };
    await saveHubState(env, seeded, Date.parse("2026-12-03T01:00:00Z"));

    const bigChunk = new TextEncoder().encode(`${"2026-12-03T01:00:10Z verbose pip output line\n".repeat(2000)}`); // ~90 KiB per chunk
    const tgMessages: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        tgMessages.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (url.includes("/repos/demo/huge/actions/workflows/huge.yml/runs")) {
        return Response.json({
          workflow_runs: [
            {
              id: 505,
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/demo/huge/actions/runs/505",
              created_at: "2026-12-03T01:00:01.000Z",
              run_started_at: "2026-12-03T01:00:01.000Z",
              updated_at: "2026-12-03T01:00:20.000Z",
            },
          ],
        });
      }
      if (url.endsWith("/repos/demo/huge/actions/runs/505")) {
        return Response.json({
          id: 505,
          status: "completed",
          conclusion: "success",
          html_url: "https://github.com/demo/huge/actions/runs/505",
          created_at: "2026-12-03T01:00:01.000Z",
          run_started_at: "2026-12-03T01:00:01.000Z",
          updated_at: "2026-12-03T01:00:20.000Z",
        });
      }
      if (url.endsWith("/repos/demo/huge/actions/runs/505/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 5050, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/repos/demo/huge/actions/jobs/5050/logs")) {
        let emitted = 0;
        const hugeStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (emitted >= 60) {
              controller.close();
              return;
            }
            emitted += 1;
            controller.enqueue(bigChunk);
          },
        });
        return new Response(hugeStream, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const syncRes = await syncActiveBatchesNow(env, Date.parse("2026-12-03T01:00:25Z"));
    expect(syncRes).toEqual({ completedBatches: 1, activeRemaining: 0 });
    expect(tgMessages[0]).toContain("日志超限截断");
    // Must preserve clean cached summary for same runId instead of overwriting with capped output
    const afterSync = await loadHubState(env);
    expect(afterSync.latestRuns["huge-log"]?.summary).toBe("✅ 已有干净缓存");

    // Live digest with forceRefreshLogs=true on the same >4 MiB stream must also flag truncation and keep cached clean summary
    const liveHtml = await generateLiveDigestHtml(env, Date.parse("2026-12-03T01:05:00Z"), true);
    expect(liveHtml).toContain("日志超限截断");
    const afterLive = await loadHubState(env);
    expect(afterLive.latestRuns["huge-log"]?.summary).toBe("✅ 已有干净缓存");
  });
});

describe("PR #2: Review hardening regressions (P1-1..P1-5 & P2-1..P2-7)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("matches native non-Unicode /i UTF-16 semantics across canonical folds, surrogates, and classes (P2-1)", () => {
    const patterns = [
      "^.$",
      "^..$",
      "^🎉$",
      "[🎉]",
      "[µ-µ]",
      "[^µ-µ]",
      "[\\u00b4-\\u00b6]",
      "[z-\\u0100]",
      "[Z-a]",
      "k",
      "[k]",
      "s",
      "i",
      "ß",
      "\\b(?:pass|fail)\\b",
      "[\\s]+",
      "[\\S]+",
      "[\\w]+",
      "[\\W]+",
      "[]",
      "[^]",
      "a{0,2}b",
      "^(?:foo|bar)$",
    ];
    const inputs = [
      "",
      "a",
      "A",
      "🎉",
      "🎊",
      "\ud83c",
      "\udf89",
      "µ",
      "Μ",
      "μ",
      "k",
      "K",
      "\u212a",
      "s",
      "S",
      "\u017f",
      "i",
      "I",
      "\u0131",
      "\u0130",
      "ß",
      "SS",
      "Z",
      "z",
      "b",
      "pass",
      "PASS",
      "password",
      " \t\u00a0\u3000",
      "foo\nbar",
      "foo",
      "BAR",
      "ab",
      "aab",
      "aaab",
    ];

    for (const pattern of patterns) {
      const native = new RegExp(pattern, "i");
      const compiled = compileSafeExtractRegex(pattern);
      expect(compiled.ok, `compile failed for ${pattern}`).toBe(true);
      if (!compiled.ok) continue;
      for (const input of inputs) {
        const res = compiled.regex.test(input);
        expect(res.budgetExceeded).toBe(false);
        expect(res.matched, `pattern=${pattern} input=${JSON.stringify(input)}`).toBe(
          native.test(input),
        );
      }
    }
  });

  it("charges character-class binary-search comparisons to step budget and stays within Worker CPU bounds (P1-4)", () => {
    // 40 disjoint BMP CJK ranges inside a repeated character class
    const disjointRanges = Array.from({ length: 40 }, (_, i) => {
      const start = String.fromCharCode(0x4e00 + i * 6);
      const end = String.fromCharCode(0x4e00 + i * 6 + 3);
      return `${start}-${end}`;
    }).join("");
    const multiRangePat = `([${disjointRanges}]{1,32})+!`;
    const compiled = compileSafeExtractRegex(multiRangePat);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const longCjkLine = "\u4e00".repeat(20_000);
    // Warm up JIT once, then verify bounded execution under default budget
    const warm = compiled.regex.test(longCjkLine, DEFAULT_REGEX_STEP_BUDGET);
    expect(warm).toEqual({ matched: false, budgetExceeded: true });

    const t0 = performance.now();
    const measured = compiled.regex.test(longCjkLine, DEFAULT_REGEX_STEP_BUDGET);
    const elapsedMs = performance.now() - t0;
    expect(measured).toEqual({ matched: false, budgetExceeded: true });
    expect(elapsedMs).toBeLessThan(10);

    // Deterministic step-budget proof: a 40-range class consumes binary-search probe steps
    // per CJK character (exhausting a 120-step budget where a single-range class still completes)
    const singleRange = compileSafeExtractRegex("^[\u4e00-\u4e03]+!$");
    const multiRangeAnchored = compileSafeExtractRegex(`^[${disjointRanges}]+!$`);
    expect(singleRange.ok && multiRangeAnchored.ok).toBe(true);
    if (singleRange.ok && multiRangeAnchored.ok) {
      const sample = "\u4e00".repeat(25);
      expect(singleRange.regex.test(sample, 160)).toEqual({ matched: false, budgetExceeded: false });
      expect(multiRangeAnchored.regex.test(sample, 160)).toEqual({
        matched: false,
        budgetExceeded: true,
      });
    }

    // Negated multi-range class must never invert to `matched: true` when budget runs out
    const negatedMulti = compileSafeExtractRegex(`[^${disjointRanges}]+`);
    expect(negatedMulti.ok).toBe(true);
    if (negatedMulti.ok) {
      const tight = negatedMulti.regex.test("\u4e00".repeat(50), 20);
      expect(tight).toEqual({ matched: false, budgetExceeded: true });
    }
  });

  it("handles many small chunks with active AbortSignal, never-settling cancel(), and legacy 2-field readResponseTailText (P1-3, P2-2, P2-3)", async () => {
    // 1. Legacy readResponseTailText preserves exact 2-key `{ text, truncated }` contract
    const legacyMock: typeof readResponseTailText = async () => ({
      text: "ok",
      truncated: false,
    });
    expect(await legacyMock(new Response("ok"))).toEqual({ text: "ok", truncated: false });

    const legacyRes = await readResponseTailText(new Response("hello world"), 64);
    expect(Object.keys(legacyRes).sort()).toEqual(["text", "truncated"]);
    expect(legacyRes).toEqual({ text: "hello world", truncated: false });

    // A stream below the read limit reaches EOF with an active AbortSignal.
    const encoder = new TextEncoder();
    const tinyChunk = encoder.encode("ab\n");
    let emitted = 0;
    const fineStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (emitted >= 100) {
          controller.close();
          return;
        }
        emitted += 1;
        controller.enqueue(tinyChunk);
      },
    });
    const activeController = new AbortController();
    const fineRes = await readResponseTailTextDetailed(
      new Response(fineStream),
      64,
      64 * 1024,
      activeController.signal,
    );
    expect(fineRes.streamCapped).toBe(false);
    expect(fineRes.truncated).toBe(true);
    expect(fineRes.text).toContain("ab");

    // 3. Never-settling cancel() at cap returns promptly without hanging
    let capCancelCalled = false;
    let capPulledBytes = 0;
    const block32 = encoder.encode("0123456789abcdef0123456789abcde\n");
    const hangingCancelCapStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        capPulledBytes += block32.byteLength;
        controller.enqueue(block32);
      },
      cancel() {
        capCancelCalled = true;
        return new Promise<void>(() => {
          // Intentionally never settles
        });
      },
    });
    const tCap = performance.now();
    const capRes = await readResponseTailTextDetailed(
      new Response(hangingCancelCapStream),
      65_536,
      256,
    );
    expect(performance.now() - tCap).toBeLessThan(500);
    expect(capCancelCalled).toBe(true);
    expect(capRes.streamCapped).toBe(true);
    expect(capRes.truncated).toBe(true);
    // Clamped to 256 bytes instead of silently raising to 64 KiB
    expect(capPulledBytes).toBeLessThanOrEqual(352);

    // 4. Never-settling cancel() on abort rejects promptly without hanging
    let abortCancelCalled = false;
    const hangingCancelAbortStream = new ReadableStream<Uint8Array>({
      start() {
        // Stalled stream
      },
      cancel() {
        abortCancelCalled = true;
        return new Promise<void>(() => {
          // Intentionally never settles
        });
      },
    });
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(new Error("deadline")), 30);
    const tAbort = performance.now();
    await expect(
      readResponseTailTextDetailed(
        new Response(hangingCancelAbortStream),
        64,
        1024,
        abortCtrl.signal,
      ),
    ).rejects.toThrow(/Log stream aborted/);
    expect(performance.now() - tAbort).toBeLessThan(500);
    expect(abortCancelCalled).toBe(true);
  });

  it("rejects HTTP 200 malformed JSON envelopes and preserves firedMap when polling gets invalid shape (P1-5)", async () => {
    const malformedRunBodies: unknown[] = [
      { workflow_runs: null },
      { workflow_runs: [null] },
      { workflow_runs: [{ id: "not-a-number" }] },
      {
        workflow_runs: [
          {
            id: 1,
            status: "completed",
            conclusion: "success",
            html_url: "https://github.com/octo/demo/actions/runs/1",
            created_at: "invalid-date",
            updated_at: "2026-12-03T00:00:00Z",
          },
        ],
      },
      null,
      [],
    ];

    for (const body of malformedRunBodies) {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(body, { status: 200 }));
      expect(
        await findMatchingWorkflowRun({
          pat: "pat",
          repo: "octo/demo",
          workflow: "daily.yml",
          ref: "main",
          dispatchedAtIso: "2026-12-03T00:00:00Z",
        }),
      ).toEqual({ kind: "error", status: 200 });
      expect(
        await getLatestWorkflowRun({ pat: "pat", repo: "octo/demo", workflow: "daily.yml" }),
      ).toBeNull();
      vi.restoreAllMocks();
    }

    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ id: 42 }, { status: 200 }));
    expect(await getWorkflowRun({ pat: "pat", repo: "octo/demo", runId: 42 })).toBeNull();
    vi.restoreAllMocks();

    // Malformed /jobs envelopes must fail cleanly
    for (const jobsBody of [{ jobs: null }, { jobs: [null] }, { jobs: [{ id: "bad" }] }]) {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(jobsBody, { status: 200 }));
      expect(
        await fetchRunLogTailDetailed({ pat: "pat", repo: "octo/demo", runId: 10, maxLines: 5 }),
      ).toEqual({ log: "", streamCapped: false, failed: true, regexBudgetExhausted: false });
      vi.restoreAllMocks();
    }

    // Malformed elements in discoverUserWorkflows must be skipped without throwing
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/user/repos?")) {
        return Response.json([
          null,
          { full_name: 123 },
          { full_name: "XLHsy/demo", private: false, default_branch: "main" },
        ]);
      }
      if (url === "https://api.github.com/repos/XLHsy/demo/actions/workflows?per_page=10") {
        return Response.json({
          workflows: [
            null,
            { path: 123 },
            { id: 1, name: "Daily", path: ".github/workflows/daily.yml", state: "active" },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const discovered = await discoverUserWorkflows({ pat: "pat", managedKeys: new Set() });
    expect(discovered.candidates).toHaveLength(1);
    expect(discovered.candidates[0]?.workflowFile).toBe("daily.yml");
    vi.restoreAllMocks();

  });

  it.each(["missing event", "redelivery timeout"] as const)("persists firedMap when an older dispatch encounters %s", async (scenario) => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        { id: "new-job", name: "New", repo: "demo/new", workflow: "new.yml", cron: "30 8 * * *" },
        { id: "pending-job", name: "Pending", repo: "demo/pending", workflow: "pending.yml", cron: "0 2 * * *" },
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        activeBatches: [
          {
            batchId: "b-pending",
            source: "cron",
            label: "pending",
            createdAt: "2026-12-03T00:25:00.000Z",
            items: [
              {
                jobId: "pending-job",
                jobName: "Pending",
                repo: "demo/pending",
                workflow: "pending.yml",
                ref: "main",
                dispatchedAt: "2026-12-03T00:25:00.000Z",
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
        latestRuns: {},
        lastKeepAliveAt: "2026-12-03T00:00:00.000Z",
      },
      Date.parse("2026-12-03T00:25:00Z"),
    );

    let newDispatches = 0;
    let pendingRedelivers = 0;
    let pendingLookups = 0;
    const missingEvent = scenario === "missing event";
    const expectedRedeliveries = missingEvent ? 0 : 1;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/repos/demo/new/actions/workflows/new.yml/dispatches")) {
        newDispatches += 1;
        return new Response(null, { status: 204 });
      }
      if (init?.method === "POST" && url.endsWith("/repos/demo/pending/actions/workflows/pending.yml/dispatches")) {
        pendingRedelivers += 1;
        const signal = init.signal;
        return new Promise<Response>((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      if (url.includes("/repos/demo/pending/actions/workflows/pending.yml/runs")) {
        pendingLookups += 1;
        return Response.json({
          workflow_runs: missingEvent ? [{
            id: 51,
            status: "in_progress",
            conclusion: null,
            head_branch: "main",
            html_url: "https://github.com/demo/pending/actions/runs/51",
            created_at: "2026-12-03T00:25:05Z",
            updated_at: "2026-12-03T00:25:05Z",
          }] : [],
        });
      }
      if (url.includes("/repos/demo/new/actions/workflows/new.yml/runs")) {
        return Response.json({ workflow_runs: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.useFakeTimers();
    try {
      const t0 = Date.parse("2026-12-03T00:30:05Z");
      const firstTick = runScheduledTick(env, t0).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(pendingRedelivers).toBe(expectedRedeliveries);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await firstTick).toMatchObject({
        ok: true,
        dispatchedJobs: ["new-job"],
        kvWritten: true,
      });

      const saved = await loadHubState(env);
      expect(saved.firedMap["new-job"]).toBe(Date.parse("2026-12-03T00:30:00Z"));
      const pending = saved.activeBatches.find((batch) => batch.batchId === "b-pending")?.items[0];
      expect(pending).toMatchObject({ status: "dispatched", redeliverCount: expectedRedeliveries });
      if (!missingEvent) {
        expect(pending).toMatchObject({ redelivered: true });
      }

      const tick2 = await runScheduledTick(env, t0 + 2 * 60_000);
      expect(tick2.dispatchedJobs).toEqual([]);
      expect(newDispatches).toBe(1);
      expect(pendingRedelivers).toBe(expectedRedeliveries);
      expect(pendingLookups).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces manual redirect on /jobs, rejects lone UTF-16 surrogates, and bounds stalled dispatch error bodies (P2-5, P2-6, P2-7)", async () => {
    // 1. P2-5: /jobs redirect must not be followed (redirect: "manual") so subrequests stay <= 3
    const jobsRedirects: Array<string | undefined> = [];
    let jobsFetchCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      jobsFetchCount += 1;
      if (url.endsWith("/runs/14/jobs?per_page=10")) {
        jobsRedirects.push(init?.redirect);
        return new Response(null, {
          status: 301,
          headers: { Location: "https://api.github.com/repos/octo/demo/actions/runs/14/jobs?per_page=10" },
        });
      }
      throw new Error(`Unexpected redirect followed: ${url}`);
    });

    const jobsRedirectRes = await fetchRunLogTailDetailed({
      pat: "pat",
      repo: "octo/demo",
      runId: 14,
      maxLines: 5,
    });
    expect(jobsRedirects).toEqual(["manual"]);
    expect(jobsFetchCount).toBe(1);
    expect(jobsRedirectRes).toEqual({
      log: "",
      streamCapped: false,
      failed: true,
      regexBudgetExhausted: false,
    });
    vi.restoreAllMocks();

    // 2. P2-6: Lone UTF-16 surrogates rejected without throwing URIError in lookups or live digest
    expect(validateWorkflowRef("签到🎉.yml")).toBe("签到🎉.yml");
    for (const bad of ["bad\ud800.yml", "bad\udc00.yml", "tail\ud800", "\udc00\ud800"]) {
      expect(() => validateWorkflowRef(bad)).toThrow(/Invalid GitHub workflow reference/);
    }

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      throw new Error(`Unexpected fetch: ${String(input)}`);
    });
    expect(
      await findMatchingWorkflowRun({
        pat: "pat",
        repo: "octo/demo",
        workflow: "broken\ud800.yml",
        ref: "main",
        dispatchedAtIso: "2026-12-03T00:00:00Z",
      }),
    ).toEqual({ kind: "error", status: 0 });
    expect(
      await getLatestWorkflowRun({ pat: "pat", repo: "octo/demo", workflow: "broken\ud800.yml" }),
    ).toBeNull();
    expect(
      await ensureWorkflowActive({ pat: "pat", repo: "octo/demo", workflow: "broken\udc00.yml" }),
    ).toMatchObject({ failed: true, subrequestsUsed: 0 });

    const kv = new MemoryKV();
    const env = createEnv(kv);
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [{ id: "bad-wf", name: "Bad WF", repo: "octo/demo", workflow: "broken\ud800.yml", cron: "0 8 * * *" }],
      }),
    );
    const liveHtml = await generateLiveDigestHtml(env, Date.parse("2026-12-03T01:00:00Z"));
    expect(liveHtml).toContain("实时快照");
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    // 3. P2-7: Stalled HTTP error body in dispatchWorkflow aborts cleanly under shared deadline
    let errorBodyCanceled = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      expect(init?.signal).toBeDefined();
      if (url.endsWith("/repos/octo/demo/actions/workflows/daily.yml/dispatches")) {
        const stalledErr = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial error "));
            // Never closes
          },
          cancel() {
            errorBodyCanceled = true;
          },
        });
        return new Response(stalledErr, { status: 500 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const t0 = performance.now();
    const dispatchRes = await dispatchWorkflow({
      pat: "pat",
      repo: "octo/demo",
      workflow: "daily.yml",
      ref: "main",
      timeoutMs: 60,
    });
    expect(performance.now() - t0).toBeLessThan(500);
    expect(dispatchRes).toEqual({ ok: false, status: 500, errorDetail: "HTTP 500" });
    expect(errorBodyCanceled).toBe(true);
  });

  it("isolates rerun attempt summaries across live digest and active polling (P1-1)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: "123456:BOT", TG_CHAT_ID: "777" });
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [{ id: "rerun-job", name: "重跑任务", repo: "demo/r", workflow: "r.yml", cron: "0 8 * * *" }],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    // Seed attempt 1 failure summary under runId 901
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        activeBatches: [],
        latestRuns: {
          "rerun-job": {
            jobId: "rerun-job",
            runId: 901,
            status: "completed",
            conclusion: "failure",
            finishedAt: "2026-12-03T01:02:00.000Z",
            summary: "❌ attempt-1 failure summary",
          },
        },
      },
      Date.parse("2026-12-03T01:02:05Z"),
    );

    const run = {
      id: 901,
      status: "completed",
      conclusion: "failure",
      html_url: "https://github.com/demo/r/actions/runs/901",
      created_at: "2026-12-03T01:00:00.000Z",
      updated_at: "2026-12-03T01:02:00.000Z",
    };

    // The run-level jobs endpoint can already point to the next attempt.
    const liveFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/repos/demo/r/actions/workflows/r.yml/runs")) {
        return Response.json({ workflow_runs: [{ ...run, run_attempt: 2 }] });
      }
      if (url.endsWith("/runs/901/attempts/2/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 902, conclusion: "failure" }] });
      }
      if (url.endsWith("/runs/901/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 903, conclusion: "failure" }] });
      }
      if (url.endsWith("/jobs/902/logs")) return new Response("Attempt 2 diagnostic");
      if (url.endsWith("/jobs/903/logs")) return new Response("Attempt 3 diagnostic");
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const liveHtml = await generateLiveDigestHtml(env, Date.parse("2026-12-03T01:03:00Z"));
    expect(liveHtml).toContain("Attempt 2 diagnostic");
    expect(liveHtml).not.toContain("attempt-1 failure summary");
    expect(liveHtml).not.toContain("Attempt 3 diagnostic");
    const afterLive = await loadHubState(env);
    expect(afterLive.latestRuns["rerun-job"]).toMatchObject({
      runId: 901,
      runAttempt: 2,
      conclusion: "failure",
      finishedAt: run.updated_at,
      summary: "Attempt 2 diagnostic",
    });

    liveFetch.mockClear();
    const cachedHtml = await generateLiveDigestHtml(env, Date.parse("2026-12-03T01:03:05Z"));
    expect(cachedHtml).toContain("Attempt 2 diagnostic");
    expect(liveFetch).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();

    // Attempt 3 shares the timestamp and conclusion of the cached attempt.
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        activeBatches: [
          {
            batchId: "b-rerun",
            source: "telegram",
            label: "rerun",
            createdAt: "2026-12-03T01:00:00.000Z",
            items: [
              {
                jobId: "rerun-job",
                jobName: "重跑任务",
                repo: "demo/r",
                workflow: "r.yml",
                ref: "main",
                dispatchedAt: "2026-12-03T01:01:05.000Z",
                status: "running",
                conclusion: null,
                runId: 901,
                redeliverCount: 0,
                retryCount: 1,
                maxRetries: 1,
                timeoutMinutes: 75,
              },
            ],
          },
        ],
        latestRuns: afterLive.latestRuns,
      },
      Date.parse("2026-12-03T01:03:10Z"),
    );

    const pollFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        return Response.json({ ok: true });
      }
      if (url.endsWith("/repos/demo/r/actions/runs/901")) {
        return Response.json({ ...run, run_attempt: 3 });
      }
      if (url.endsWith("/repos/demo/r/actions/runs/901/attempts/3/jobs?per_page=10")) {
        return new Response("upstream timeout", { status: 504 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const syncRes = await syncActiveBatchesNow(env, Date.parse("2026-12-03T01:03:15Z"));
    expect(syncRes).toEqual({ completedBatches: 1, activeRemaining: 0 });
    expect(pollFetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/demo/r/actions/runs/901/attempts/3/jobs?per_page=10",
      expect.objectContaining({ redirect: "manual" }),
    );
    const afterSync = await loadHubState(env);
    expect(afterSync.latestRuns["rerun-job"]).toMatchObject({
      runId: 901,
      runAttempt: 3,
      conclusion: "failure",
      finishedAt: run.updated_at,
    });
    expect(afterSync.latestRuns["rerun-job"]?.summary).toBeUndefined();
  });

  it("recognizes same-second completions and retains the highest observed attempt", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv, { TG_BOT_TOKEN: "123456:BOT", TG_CHAT_ID: "777" });
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        { id: "fast-fail", name: "快失败", repo: "demo/ff", workflow: "ff.yml", cron: "0 9 * * *", maxRetries: 2, timeoutMinutes: 10 },
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        activeBatches: [
          {
            batchId: "b-ff",
            source: "telegram",
            label: "fast-fail",
            createdAt: "2026-12-03T01:00:00.000Z",
            items: [
              {
                jobId: "fast-fail",
                jobName: "快失败",
                repo: "demo/ff",
                workflow: "ff.yml",
                ref: "main",
                dispatchedAt: "2026-12-03T01:00:00.000Z",
                status: "running",
                conclusion: null,
                runId: 902,
                redeliverCount: 0,
                retryCount: 0,
                maxRetries: 2,
                timeoutMinutes: 10,
              },
            ],
          },
        ],
        latestRuns: {},
      },
      Date.parse("2026-12-03T01:00:00Z"),
    );

    let rerunCalls = 0;
    let currentRun: {
      status: "in_progress" | "completed";
      conclusion: "failure" | null;
      updatedAt: string;
      attempt: number;
    } = {
      status: "completed",
      conclusion: "failure",
      updatedAt: "2026-12-03T01:01:00.000Z",
      attempt: 4,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        return Response.json({ ok: true });
      }
      if (url.endsWith("/repos/demo/ff/actions/runs/902")) {
        return Response.json({
          id: 902,
          status: currentRun.status,
          conclusion: currentRun.conclusion,
          run_attempt: currentRun.attempt,
          html_url: "https://github.com/demo/ff/actions/runs/902",
          created_at: "2026-12-03T01:00:05.000Z",
          run_started_at: "2026-12-03T01:00:05.000Z",
          updated_at: currentRun.updatedAt,
        });
      }
      if ((init?.method ?? "GET") === "POST" && url.endsWith("/repos/demo/ff/actions/runs/902/rerun-failed-jobs")) {
        rerunCalls += 1;
        return new Response(null, { status: 201 });
      }
      if (url.endsWith("/repos/demo/ff/actions/runs/902/attempts/6/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 9020, name: "j", status: "completed", conclusion: "failure" }] });
      }
      if (url.endsWith("/repos/demo/ff/actions/jobs/9020/logs")) {
        return new Response("2026-12-03T01:01:01Z ❌ fail\n", { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await syncActiveBatchesNow(env, Date.parse("2026-12-03T01:01:00.200Z"));
    expect(rerunCalls).toBe(1);
    const st1 = await loadHubState(env);
    expect(st1.activeBatches[0]?.items[0]).toMatchObject({
      completedAt: "2026-12-03T01:01:00.000Z",
      rerunFromAttempt: 4,
      retryCount: 1,
    });

    // A changed timestamp on the same attempt still describes that attempt.
    const attempt4CompletedAt = currentRun.updatedAt;
    currentRun = { ...currentRun, updatedAt: "2026-12-03T01:01:01.000Z" };
    await syncActiveBatchesNow(env, Date.parse("2026-12-03T01:01:01.100Z"));
    expect(rerunCalls).toBe(1);

    currentRun = { ...currentRun, attempt: 5, updatedAt: attempt4CompletedAt };
    await syncActiveBatchesNow(env, Date.parse("2026-12-03T01:01:01.200Z"));
    expect(rerunCalls).toBe(2);
    const st2 = await loadHubState(env);
    expect(st2.activeBatches[0]?.items[0]).toMatchObject({
      completedAt: attempt4CompletedAt,
      rerunFromAttempt: 5,
      retryCount: 2,
    });

    currentRun = {
      status: "in_progress",
      conclusion: null,
      updatedAt: "2026-12-03T01:01:02.000Z",
      attempt: 6,
    };
    await syncActiveBatchesNow(env, Date.parse("2026-12-03T01:01:03.000Z"));
    const stInProg = await loadHubState(env);
    expect(stInProg.activeBatches[0]?.items[0]).toMatchObject({
      completedAt: attempt4CompletedAt,
      rerunFromAttempt: 5,
      highestObservedAttempt: 6,
    });

    currentRun = { ...currentRun, attempt: 7 };
    await syncActiveBatchesNow(env, Date.parse("2026-12-03T01:01:04.000Z"));
    currentRun = { ...currentRun, attempt: 6, status: "completed", conclusion: "failure" };
    expect(await syncActiveBatchesNow(env, Date.parse("2026-12-03T01:01:05.000Z"))).toEqual({
      completedBatches: 0,
      activeRemaining: 1,
    });
    const afterDelayedCompletion = await loadHubState(env);
    expect(afterDelayedCompletion.activeBatches[0]?.items[0]).toMatchObject({
      rerunFromAttempt: 5,
      highestObservedAttempt: 7,
      retryCount: 2,
    });

    // 5. Past batch deadline (timeoutMinutes: 10, batch createdAt: 01:00:00Z -> check at 01:11:00Z):
    // Even with remaining retry budget (retryCount: 1 < maxRetries: 3), must NOT trigger rerun!
    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        activeBatches: [
          {
            batchId: "b-expired",
            source: "telegram",
            label: "expired",
            createdAt: "2026-12-03T01:00:00.000Z",
            items: [
              {
                jobId: "fast-fail",
                jobName: "快失败",
                repo: "demo/ff",
                workflow: "ff.yml",
                ref: "main",
                dispatchedAt: "2026-12-03T01:09:30.000Z",
                completedAt: "2026-12-03T01:09:20.000Z",
                status: "running",
                conclusion: null,
                runId: 902,
                redeliverCount: 0,
                retryCount: 1,
                maxRetries: 3,
                timeoutMinutes: 10,
              },
            ],
          },
        ],
        latestRuns: {},
      },
      Date.parse("2026-12-03T01:09:30Z"),
    );

    const callsBeforeExpired = rerunCalls;
    currentRun = {
      status: "completed",
      conclusion: "failure",
      updatedAt: "2026-12-03T01:09:20.000Z",
      attempt: 6,
    };
    const expiredRes = await syncActiveBatchesNow(env, Date.parse("2026-12-03T01:11:00.000Z"));
    expect(rerunCalls).toBe(callsBeforeExpired);
    expect(expiredRes).toEqual({ completedBatches: 1, activeRemaining: 0 });
  });

  it.each([
    { scenario: "HTTP 202", status: 202, unnumbered: false, expires: false },
    { scenario: "delayed headers", status: undefined, unnumbered: false, expires: false },
    { scenario: "numbered snapshots through the visibility deadline", status: undefined, unnumbered: false, expires: true },
    { scenario: "HTTP 502 and a delayed unnumbered completion", status: 502, unnumbered: true, expires: false },
    { scenario: "HTTP 504 and unnumbered snapshots through the visibility deadline", status: 504, unnumbered: true, expires: true },
  ] as const)(
    "reconciles rerun attempts after $scenario",
    async ({ status, unnumbered, expires }) => {
      const kv = new MemoryKV();
      const env = createEnv(kv);
      await kv.put(
        DYNAMIC_JOBS_KV_KEY,
        JSON.stringify({
          timezone: "Asia/Shanghai",
          jobs: [{ id: "retry", name: "Retry", repo: "demo/retry", workflow: "daily.yml", ref: "main", cron: "0 8 * * *" }],
        }),
      );
      const startedAt = "2026-12-03T01:00:00.000Z";
      const finishedAt = "2026-12-03T01:01:00.000Z";
      const rerunAtMs = Date.parse("2026-12-03T01:01:05.000Z");
      await saveHubState(env, {
        firedMap: {},
        pausedJobs: [],
        latestRuns: {},
        activeBatches: [{
          batchId: "retry-batch",
          source: "telegram",
          label: "Retry batch",
          createdAt: startedAt,
          items: [{
            jobId: "retry",
            jobName: "Retry",
            repo: "demo/retry",
            workflow: "daily.yml",
            ref: "main",
            dispatchedAt: startedAt,
            status: "running",
            conclusion: null,
            runId: 905,
            redeliverCount: 0,
            retryCount: 0,
            maxRetries: 2,
            timeoutMinutes: 75,
          }],
        }],
      }, rerunAtMs);

      let currentRun: {
        status: "completed" | "in_progress";
        conclusion: "failure" | "success" | null;
        run_attempt?: number;
        updated_at: string;
      } = {
        status: "completed",
        conclusion: "failure",
        run_attempt: 4,
        updated_at: finishedAt,
      };
      let rerunCalls = 0;
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const jobsRequests: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/runs/905")) {
          return Response.json({
            id: 905,
            html_url: "https://github.com/demo/retry/actions/runs/905",
            created_at: startedAt,
            ...currentRun,
          });
        }
        if (init?.method === "POST" && url.endsWith("/runs/905/rerun-failed-jobs")) {
          rerunCalls += 1;
          if (status === 202) {
            return new Response(null, { status });
          }
          if (status !== undefined) {
            return new Response(new ReadableStream<Uint8Array>({ cancel }), { status });
          }
          const signal = init.signal;
          return new Promise<Response>((resolve, reject) => {
            const headersTimer = setTimeout(() => resolve(new Response(null, { status: 201 })), 10_001);
            signal?.addEventListener("abort", () => {
              clearTimeout(headersTimer);
              reject(signal.reason);
            }, { once: true });
          });
        }
        if (url.endsWith("/jobs?per_page=10")) {
          jobsRequests.push(url);
          return Response.json({ jobs: [] });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      vi.useFakeTimers();
      try {
        const waiting = { completedBatches: 0, activeRemaining: 1 };
        const settled = { completedBatches: 1, activeRemaining: 0 };
        const firstPoll = syncActiveBatchesNow(env, rerunAtMs);
        const returned = vi.fn();
        void firstPoll.then(returned, returned);
        if (status === undefined) {
          await vi.advanceTimersByTimeAsync(9_999);
          expect(rerunCalls).toBe(1);
          expect(returned).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
        } else {
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(returned).toHaveBeenCalledWith(waiting);
        if (status === 502 || status === 504) {
          expect(cancel).toHaveBeenCalledTimes(1);
        }

        expect(await firstPoll).toEqual(waiting);
        const rerunMarkers = {
          retryCount: 1,
          rerunAt: new Date(rerunAtMs).toISOString(),
          completedAt: finishedAt,
          rerunFromAttempt: 4,
        };
        const afterRerun = await loadHubState(env);
        expect(afterRerun.activeBatches[0]?.items[0]).toMatchObject({
          ...rerunMarkers,
          highestObservedAttempt: 4,
        });
        expect(afterRerun.latestRuns.retry).toBeUndefined();
        expect(jobsRequests).toEqual([]);

        const delayedCompletion = {
          ...currentRun,
          run_attempt: unnumbered ? undefined : currentRun.run_attempt,
          updated_at: unnumbered
            ? new Date(Date.parse(finishedAt) - 1_000).toISOString()
            : new Date(rerunAtMs + 15_000).toISOString(),
        };
        if (expires) {
          currentRun = delayedCompletion;
          expect(await syncActiveBatchesNow(env, rerunAtMs + 179_999)).toEqual(waiting);
          expect(await syncActiveBatchesNow(env, rerunAtMs + 180_000)).toEqual(settled);
          expect((await loadHubState(env)).latestRuns.retry).toBeUndefined();
          expect(rerunCalls).toBe(1);
          expect(jobsRequests).toEqual([]);
          return;
        }

        currentRun = { ...currentRun, status: "in_progress", conclusion: null, run_attempt: 5 };
        expect(await syncActiveBatchesNow(env, rerunAtMs + 12_000)).toEqual(waiting);
        currentRun = delayedCompletion;
        expect(await syncActiveBatchesNow(env, rerunAtMs + 16_000)).toEqual(waiting);
        const afterDelayed = await loadHubState(env);
        expect(afterDelayed.activeBatches[0]?.items[0]).toMatchObject({
          ...rerunMarkers,
          highestObservedAttempt: 5,
        });
        expect(afterDelayed.latestRuns.retry).toBeUndefined();
        expect(rerunCalls).toBe(1);
        expect(jobsRequests).toEqual([]);

        if (unnumbered) {
          currentRun = {
            ...delayedCompletion,
            conclusion: "success",
            updated_at: new Date(rerunAtMs + 17_000).toISOString(),
          };
          expect(await syncActiveBatchesNow(env, rerunAtMs + 18_000)).toEqual(waiting);
          expect(rerunCalls).toBe(1);
          expect(jobsRequests).toEqual([]);
        }

        currentRun = {
          status: "completed",
          conclusion: "success",
          run_attempt: 5,
          updated_at: new Date(rerunAtMs + 19_000).toISOString(),
        };
        expect(await syncActiveBatchesNow(env, rerunAtMs + 20_000)).toEqual(settled);
        expect(jobsRequests).toEqual([
          "https://api.github.com/repos/demo/retry/actions/runs/905/attempts/5/jobs?per_page=10",
        ]);
        expect((await loadHubState(env)).latestRuns.retry).toMatchObject({
          runAttempt: 5,
          conclusion: "success",
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([4, undefined])("retains the confirmed completion when the incoming attempt is %s", async (incomingAttempt) => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const job = { id: "report", name: "Report", repo: "demo/report", workflow: "daily.yml", cron: "0 8 * * *" };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs: [job] }));

    const startedAt = "2026-12-03T01:00:00.000Z";
    const nowMs = Date.parse("2026-12-03T01:02:00.000Z");
    const cached = {
      jobId: job.id,
      runId: 920,
      runAttempt: 5,
      status: "completed",
      conclusion: "success",
      finishedAt: "2026-12-03T01:01:00.000Z",
      htmlUrl: "https://github.com/demo/report/actions/runs/920",
      summary: "Attempt 5 report",
    } as const;
    await saveHubState(env, {
      firedMap: {},
      pausedJobs: [],
      latestRuns: { report: cached },
      activeBatches: [{
        batchId: "report-batch",
        source: "telegram",
        label: "Report batch",
        createdAt: startedAt,
        items: [{
          jobId: job.id,
          jobName: job.name,
          repo: job.repo,
          workflow: job.workflow,
          ref: "main",
          dispatchedAt: startedAt,
          status: "running",
          conclusion: null,
          runId: cached.runId,
          redeliverCount: 0,
          retryCount: 0,
          maxRetries: 1,
          timeoutMinutes: 75,
        }],
      }],
    }, nowMs);

    const olderRun = {
      id: cached.runId,
      run_attempt: incomingAttempt,
      status: "completed",
      conclusion: "failure",
      html_url: cached.htmlUrl,
      created_at: startedAt,
      updated_at: "2026-12-03T01:01:30.000Z",
    };
    let outage = false;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/workflows/daily.yml/runs?per_page=1")) {
        return outage
          ? new Response(null, { status: 503 })
          : Response.json({ workflow_runs: [olderRun] });
      }
      if (url.endsWith("/runs/920")) {
        return Response.json(olderRun);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const writesBeforeDigest = kv.writeCount;
    expect(await generateLiveDigestHtml(env, nowMs, true)).toContain(cached.summary);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(kv.writeCount).toBe(writesBeforeDigest);
    expect((await loadHubState(env)).latestRuns.report).toMatchObject(cached);

    expect(await syncActiveBatchesNow(env, nowMs + 1_000)).toEqual({
      completedBatches: 0,
      activeRemaining: 1,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect((await loadHubState(env)).latestRuns.report).toMatchObject(cached);

    outage = true;
    expect(await generateLiveDigestHtml(env, nowMs + 2_000)).toContain(cached.summary);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect((await loadHubState(env)).latestRuns.report).toMatchObject(cached);
  });

  it.each([
    { mode: "digest", priorSummary: undefined },
    { mode: "digest", priorSummary: "Cached selected entry" },
    { mode: "manual poll", priorSummary: undefined },
    { mode: "manual poll", priorSummary: "Cached selected entry" },
    { mode: "scheduled poll", priorSummary: undefined },
    { mode: "scheduled poll", priorSummary: "Cached selected entry" },
  ] as const)(
    "renders exhausted regex excerpts without caching them in $mode ($priorSummary)",
    async ({ mode, priorSummary }) => {
      const kv = new MemoryKV();
      const env = createEnv(kv, {
        LOG_TAIL_LINES: "3",
        TG_BOT_TOKEN: "123456:BOT",
        TG_CHAT_ID: "777",
      });
      const jobs: HubConfig["jobs"] = ["first", "second"].map((id) => ({
        id,
        name: id,
        repo: "demo/regex",
        workflow: `${id}.yml`,
        cron: "0 8 * * *",
        extractRegex: "match",
        keepAlive: false,
      }));
      await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify({ timezone: "Asia/Shanghai", jobs }));

      const startedAt = "2026-12-03T01:00:00Z";
      const finishedAt = "2026-12-03T01:01:00Z";
      const refreshedFinishedAt = "2026-12-03T01:01:01Z";
      const nowMs = Date.parse("2026-12-03T01:02:00Z");
      const cachedSecond = {
        jobId: "second",
        runId: 702,
        runAttempt: 1,
        status: "completed",
        conclusion: "success",
        finishedAt,
        durationSeconds: 60,
        htmlUrl: "https://github.com/demo/regex/actions/runs/702",
        summary: priorSummary,
      } as const;
      await saveHubState(env, {
        firedMap: {},
        pausedJobs: [],
        latestRuns: priorSummary === undefined ? {} : { second: cachedSecond },
        activeBatches: mode === "digest" ? [] : [{
          batchId: "regex-batch",
          source: "cron",
          label: "Regex batch",
          createdAt: startedAt,
          items: jobs.map((job, index) => ({
            jobId: job.id,
            jobName: job.name,
            repo: job.repo,
            workflow: job.workflow,
            ref: "main",
            extractRegex: job.extractRegex,
            dispatchedAt: startedAt,
            status: "running",
            conclusion: null,
            runId: 701 + index,
            redeliverCount: 0,
            retryCount: 0,
            maxRetries: 0,
            timeoutMinutes: 75,
          })),
        }],
      }, nowMs);

      const fallback = "fallback first\nfallback second\nfallback third";
      // Each log consumes about 90,000 matching steps before reaching the selected line.
      const log = `${"x".repeat(45_000)}\nmatch entry\n${fallback}`;
      const completed = (id: number) => ({
        id,
        run_attempt: 1,
        status: "completed",
        conclusion: "success",
        created_at: startedAt,
        run_started_at: id === 702 ? "2026-12-03T01:00:01Z" : startedAt,
        updated_at: id === 702 ? refreshedFinishedAt : finishedAt,
        html_url: `https://github.com/demo/regex/actions/runs/${id}`,
      });

      const messages: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (url.hostname === "api.telegram.org") {
          messages.push((JSON.parse(String(init?.body)) as { text: string }).text);
          return Response.json({ ok: true });
        }
        const path = url.pathname;
        if (path.endsWith("/first.yml/runs")) return Response.json({ workflow_runs: [completed(701)] });
        if (path.endsWith("/second.yml/runs")) return Response.json({ workflow_runs: [completed(702)] });
        if (path.endsWith("/runs/701")) return Response.json(completed(701));
        if (path.endsWith("/runs/702")) return Response.json(completed(702));
        if (/\/runs\/70[12]\/attempts\/1\/jobs$/.test(path)) {
          return Response.json({ jobs: [{ id: 710, conclusion: "success" }] });
        }
        if (path.endsWith("/jobs/710/logs")) return new Response(log);
        throw new Error(`Unexpected fetch: ${path}`);
      });

      if (mode === "digest") {
        const html = await generateLiveDigestHtml(env, nowMs, true);
        expect(html).toContain("fallback third");
      } else {
        const result = mode === "manual poll"
          ? await syncActiveBatchesNow(env, nowMs)
          : await runScheduledTick(env, nowMs);
        expect(result).toMatchObject({ completedBatches: 1 });
        expect(messages[0]).toContain("fallback third");
      }

      const saved = await loadHubState(env);
      expect(saved.latestRuns.first?.summary).toBe("match entry");
      expect(saved.latestRuns.second).toMatchObject({
        runId: 702,
        runAttempt: 1,
        finishedAt: refreshedFinishedAt,
        durationSeconds: 60,
      });
      expect(saved.latestRuns.second?.summary).toBe(priorSummary);
    },
  );

  it("persists confirmed completed run metadata even when logs are capped, and preserves summary on empty forced refresh (P2-4)", async () => {
    const kv = new MemoryKV();
    const env = createEnv(kv);
    const config: HubConfig = {
      timezone: "Asia/Shanghai",
      jobs: [
        { id: "job-meta", name: "新运行元数据", repo: "demo/m", workflow: "m.yml", cron: "0 8 * * *" },
        { id: "job-empty", name: "空刷新保留", repo: "demo/e", workflow: "e.yml", cron: "0 8 * * *" },
      ],
    };
    await kv.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(config));

    await saveHubState(
      env,
      {
        firedMap: {},
        pausedJobs: [],
        activeBatches: [],
        latestRuns: {
          "job-meta": {
            jobId: "job-meta",
            runId: 100,
            status: "completed",
            conclusion: "failure",
            finishedAt: "2026-12-02T00:30:00.000Z",
            htmlUrl: "https://github.com/demo/m/actions/runs/100",
            summary: "❌ run-100 stale error",
          },
          "job-empty": {
            jobId: "job-empty",
            runId: 200,
            status: "completed",
            conclusion: "success",
            finishedAt: "2026-12-03T00:30:20.000Z",
            htmlUrl: "https://github.com/demo/e/actions/runs/200",
            summary: "✅ 有效历史摘要不应被空日志清空",
          },
        },
      },
      Date.parse("2026-12-03T00:35:00Z"),
    );

    const hugeChunk = new TextEncoder().encode(`${"2026-12-03T01:00:10Z verbose output line\n".repeat(2000)}`);
    let simulateOutage = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (simulateOutage) {
        return new Response("service unavailable", { status: 503 });
      }
      if (url.includes("/repos/demo/m/actions/workflows/m.yml/runs")) {
        return Response.json({
          workflow_runs: [
            {
              id: 101,
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/demo/m/actions/runs/101",
              created_at: "2026-12-03T01:00:00.000Z",
              run_started_at: "2026-12-03T01:00:00.000Z",
              updated_at: "2026-12-03T01:00:45.000Z",
            },
          ],
        });
      }
      if (url.endsWith("/repos/demo/m/actions/runs/101/jobs?per_page=10")) {
        return Response.json({ jobs: [{ id: 1010, name: "j", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/repos/demo/m/actions/jobs/1010/logs")) {
        let count = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (count >= 60) {
              controller.close();
              return;
            }
            count += 1;
            controller.enqueue(hugeChunk);
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (url.includes("/repos/demo/e/actions/workflows/e.yml/runs")) {
        return Response.json({
          workflow_runs: [
            {
              id: 200,
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/demo/e/actions/runs/200",
              created_at: "2026-12-03T00:30:00.000Z",
              run_started_at: "2026-12-03T00:30:00.000Z",
              updated_at: "2026-12-03T00:30:20.000Z",
            },
          ],
        });
      }
      if (url.endsWith("/repos/demo/e/actions/runs/200/jobs?per_page=10")) {
        return Response.json({ jobs: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const html1 = await generateLiveDigestHtml(env, Date.parse("2026-12-03T01:05:00Z"), true);
    // Run 101 renders truncation notice without bleeding run 100's stale error
    expect(html1).toContain("runs/101");
    expect(html1).toContain("日志超限截断");
    expect(html1).not.toContain("run-100 stale error");
    // Same-attempt forced refresh with empty log preserves clean summary
    expect(html1).toContain("有效历史摘要不应被空日志清空");

    const stateAfter1 = await loadHubState(env);
    expect(stateAfter1.latestRuns["job-meta"]).toMatchObject({
      runId: 101,
      status: "completed",
      conclusion: "success",
      finishedAt: "2026-12-03T01:00:45.000Z",
      durationSeconds: 45,
      htmlUrl: "https://github.com/demo/m/actions/runs/101",
    });
    expect(stateAfter1.latestRuns["job-meta"]?.summary).toBeUndefined();
    expect(stateAfter1.latestRuns["job-empty"]?.summary).toBe("✅ 有效历史摘要不应被空日志清空");

    // Subsequent GitHub lookup outage must display run 101 (NOT stale run 100!)
    simulateOutage = true;
    const htmlOutage = await generateLiveDigestHtml(env, Date.parse("2026-12-03T01:10:00Z"), false);
    expect(htmlOutage).toContain("runs/101");
    expect(htmlOutage).not.toContain("runs/100");
    expect(htmlOutage).not.toContain("run-100 stale error");
  });
});
