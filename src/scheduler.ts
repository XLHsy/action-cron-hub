import { loadHubConfig, loadHubState, saveHubState } from "./config";
import { didCronFireInWindow, formatLocalDateTime } from "./cron";
import * as gh from "./github";
import type { ActiveBatch, AppEnv, HubConfig, HubPersistedState, JobConfig, JobRunTracker, LatestRunSummary } from "./types";

export const MAX_SUBREQUESTS_PER_INVOCATION = 40;
export const KEEPALIVE_BATCH_SIZE = 15;
const MAX = MAX_SUBREQUESTS_PER_INVOCATION, MIN = 60_000, DAY = 1440 * MIN, GRACE = 10 * MIN;
const MISSING = "触发后超 10 分钟 GitHub 未生成运行记录";

export interface SubrequestBudget { used: number; limit: number }
export function createSubrequestBudget(limit = MAX): SubrequestBudget {
  return { used: 0, limit };
}

type Budget = gh.SubrequestBudget;
type Run = gh.ExtendedRun;
type Tracker = JobRunTracker & {
  dispatchOutcome?: gh.DispatchOutcome; dispatchRequestStartedAt?: string | number;
  rerunFromAttempt?: number; rerunFromUpdatedAt?: string; rerunAt?: string; rerunTriedAttempt?: number; runAttempt?: number;
};
type Summary = LatestRunSummary & {
  runAttempt?: number; extractRegexSig?: string; logFetchState?: gh.LogFetchState;
  targetKey?: string; claimed?: boolean; truncated?: boolean;
};
type Batch = Omit<ActiveBatch, "items"> & { items: Tracker[]; digestHtml?: string; digestChunksSent?: number };
type State = Omit<HubPersistedState, "activeBatches" | "latestRuns"> & {
  activeBatches: Batch[]; latestRuns: Record<string, Summary>;
};
type Target = { repo: string; workflow: string; ref?: string };

const expired = (at?: number) => at !== undefined && Date.now() >= at;
function meter(limit = MAX, deadlineMs?: number) {
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : MAX;
  let used = 0;
  function view(end: number): Budget {
    const remaining = () => expired(deadlineMs) ? 0 : Math.max(0, end - used);
    return {
      deadlineMs, remaining, used: () => used,
      tryConsume(n = 1) {
        if (!Number.isInteger(n) || n < 1 || n > remaining()) return false;
        used += n;
        return true;
      },
    };
  }
  const full = view(cap);
  return Object.assign(full, { polls: () => view(used + Math.floor(full.remaining() * 0.3)) });
}
const invocation = (limit = MAX, deadline?: number) => meter(Math.max(1, Math.min(MAX, limit)), deadline);
const readState = loadHubState as (env: AppEnv) => Promise<State>;
const read = (env: AppEnv) => Promise.all([loadHubConfig(env), readState(env)]);

function work(env: AppEnv, base: State, now: number, budget: Budget, wall = now, cfg?: HubConfig) {
  return {
    env, base, state: structuredClone(base), now, budget, wall, cfg, pat: env.GITHUB_PAT!,
    firedTargets: new Map<string, string>(),
  };
}
type Work = ReturnType<typeof work>;
function api(ctx: Work, { repo, workflow }: Target, budget = ctx.budget) {
  return { pat: ctx.pat, repo, workflow, budget };
}
const iso = (ms: number) => new Date(ms).toISOString();
const zone = (cfg: HubConfig, env: AppEnv) => cfg.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";
const INVALID_REGEX_TYPE = "__invalid_type__";
function sig({ extractRegex }: { extractRegex?: unknown }) {
  if (extractRegex == null) return "";
  if (typeof extractRegex !== "string") return INVALID_REGEX_TYPE;
  return extractRegex.length > 256 ? extractRegex : extractRegex.trim();
}
function matchesRegex(row: Summary, job: Pick<JobConfig, "extractRegex">, signature = sig(job)) {
  if (row.extractRegexSig !== signature) return false;
  // The invalid-type marker is also a valid literal pattern in existing caches.
  if (signature === INVALID_REGEX_TYPE && (row.logFetchState === "fetched" || row.logFetchState === "regexRejected")) {
    const expected = gh.validateExtractRegex(job.extractRegex).ok ? "fetched" : "regexRejected";
    return row.logFetchState === expected;
  }
  return true;
}
const workflowKey = (t: Target) => `${t.repo.toLowerCase()}#${t.workflow}`;
const targetKey = (t: Target) => JSON.stringify([t.repo.toLowerCase(), t.workflow, t.ref || "main"]);
const settled = (t: Tracker) => t.status !== "dispatched" && t.status !== "running";
const done = (b: Batch) => b.items.every(settled);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function time(value?: string | number, fallback = NaN) {
  const n = typeof value === "number" ? value : Date.parse(value ?? "");
  return Number.isFinite(n) ? n : fallback;
}
function own<T>(map: Record<string, T>, id: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(map, id) ? map[id] : undefined;
}
function put<T>(map: Record<string, T>, id: string, value: T) {
  Object.defineProperty(map, id, { value, writable: true, enumerable: true, configurable: true });
}
function index<T, K extends keyof T>(rows: T[] | undefined, key: K) {
  return new Map<T[K], T>(rows?.map(row => [row[key], row]));
}
function allowed(state: State) {
  const paused = new Set(state.pausedJobs);
  return (job?: JobConfig): job is JobConfig => !!job && job.enabled !== false && !paused.has(job.id);
}
function liveJob(id: string, source: Target, cfg: HubConfig, state: State) {
  const key = targetKey(source), eligible = allowed(state);
  return cfg.jobs.find(j => j.id === id && eligible(j) && targetKey(j) === key);
}
function cached(state: State, id: string, t: Target) {
  const row = own(state.latestRuns, id);
  return row?.targetKey && row.targetKey !== targetKey(t) ? undefined : row;
}
function logRank(s?: gh.LogFetchState) {
  if (s === "fetched" || s === "regexRejected") return 3;
  return s === "unavailable" ? 2 : Number(s === "error");
}
function newer(old: Summary | undefined, next: Summary) {
  const end = time(next.finishedAt), prior = time(old?.finishedAt, -Infinity);
  if (!old || end !== prior) return end > prior;
  if (next.runId !== old.runId) return (next.runId ?? 0) > (old.runId ?? 0);
  const a = next.runAttempt ?? 1, b = old.runAttempt ?? 1;
  if (a !== b) return a > b;
  if (next.status !== old.status) return next.status === "completed";
  return next.extractRegexSig !== old.extractRegexSig || logRank(next.logFetchState) >= logRank(old.logFetchState);
}

function progress(t: Tracker) {
  const rank = t.status === "completed" ? 3 : settled(t) ? 2 : Number(t.status === "running");
  return [Number(t.runId !== undefined), t.retryCount, t.runAttempt ?? 1, t.redeliverCount,
    rank, t.runId ?? 0, time(t.completedAt, 0), Number(!!t.logSummary)];
}
function mergeItem(live: Tracker, edit: Tracker, base?: Tracker) {
  if (same(edit, base)) return live;
  if (same(live, base)) return edit;
  const prior = progress(live);
  const diff = progress(edit).reduce((d, n, i) => d || n - prior[i]!, 0);
  const best = diff > 0 ? edit : live, other = diff > 0 ? live : edit;
  const item = { ...best, retryCount: Math.max(best.retryCount, other.retryCount),
    redeliverCount: Math.max(best.redeliverCount, other.redeliverCount) };
  if (item.runId === other.runId && item.runAttempt === other.runAttempt) {
    if (other.rerunTriedAttempt !== undefined)
      item.rerunTriedAttempt = Math.max(item.rerunTriedAttempt ?? 0, other.rerunTriedAttempt);
    if (item.status === "completed" && other.status === item.status &&
        item.completedAt === other.completedAt && item.conclusion === other.conclusion) item.logSummary ||= other.logSummary;
  }
  return item;
}
function mergeRows<T, K extends keyof T>(
  base: T[] | undefined, live: T[], local: T[], key: K, merge: (a: T, b: T, old?: T) => T, remove = false,
) {
  const old = index(base, key), edits = index(local, key), rows: T[] = [];
  for (const row of live) {
    const id = row[key], edit = edits.get(id);
    edits.delete(id);
    if (edit !== undefined) rows.push(merge(row, edit, old.get(id)));
    else if (!remove || !old.has(id)) rows.push(row);
  }
  for (const [id, row] of edits) if (!old.has(id)) rows.push(row);
  return rows;
}
function mergeBatch(live: Batch, edit: Batch, base?: Batch): Batch {
  const sameItems = !base || live.items.map(i => i.jobId).join("\0") === base.items.map(i => i.jobId).join("\0");
  const { digestHtml, digestChunksSent } = (edit.digestChunksSent ?? 0) > (live.digestChunksSent ?? 0) ? edit : live;
  return {
    ...live, items: mergeRows(base?.items, live.items, edit.items, "jobId", mergeItem),
    digestHtml: sameItems ? digestHtml : undefined,
    digestChunksSent: sameItems ? digestChunksSent : undefined,
  };
}
async function save({ env, base, state, now, firedTargets }: Work) {
  if (same(base, state)) return false;
  const [cfg, live] = await read(env);
  const jobs = index(cfg.jobs, "id"), eligible = allowed(live);
  const baseBatchIds = new Set(base.activeBatches.map(b => b.batchId));
  const liveBatchIds = new Set(live.activeBatches.map(b => b.batchId));
  const activeBatches = mergeRows(base.activeBatches, live.activeBatches, state.activeBatches, "batchId", mergeBatch, true);
  const out: State = {
    ...live, pausedJobs: [...live.pausedJobs],
    firedMap: { ...live.firedMap }, latestRuns: { ...live.latestRuns },
    activeBatches: activeBatches.flatMap(b => {
      if (baseBatchIds.has(b.batchId) || liveBatchIds.has(b.batchId)) return [b];
      const items = b.items.filter(item => {
        const j = jobs.get(item.jobId);
        return !!j && targetKey(j) === targetKey(item);
      });
      return items.length ? [{ ...b, items }] : [];
    }),
  };
  for (const [id, n] of Object.entries(state.firedMap)) {
    if (!Number.isFinite(n) || n === own(base.firedMap, id)) continue;
    const job = jobs.get(id);
    if (!job || (firedTargets.has(id) && targetKey(job) !== firedTargets.get(id))) continue;
    const prior = own(live.firedMap, id) ?? n;
    put(out.firedMap, id, Number.isFinite(prior) ? Math.max(n, prior) : n);
  }
  for (const [id, next] of Object.entries(state.latestRuns)) {
    const job = jobs.get(id);
    if (!eligible(job) || next.targetKey !== targetKey(job) || same(next, own(base.latestRuns, id)) ||
        !newer(cached(live, id, job), next)) continue;
    const stale = next.extractRegexSig !== undefined && !matchesRegex(next, job);
    put(out.latestRuns, id, stale ? {
      ...next, summary: undefined, extractRegexSig: undefined, logFetchState: undefined, truncated: undefined,
    } : next);
  }
  const moved = (s: State) => s.keepAliveCursor !== base.keepAliveCursor || s.lastKeepAliveAt !== base.lastKeepAliveAt;
  const a = time(state.lastKeepAliveAt, -Infinity), b = time(live.lastKeepAliveAt, -Infinity);
  if (moved(state) && (!moved(live) || a > b || (a === b && state.keepAliveCursor === undefined))) {
    out.keepAliveCursor = state.keepAliveCursor;
    out.lastKeepAliveAt = state.lastKeepAliveAt;
  }
  const alert = state.lastMissingPatAlertAt;
  if (alert !== base.lastMissingPatAlertAt) {
    if (time(alert) >= time(live.lastMissingPatAlertAt, -Infinity)) out.lastMissingPatAlertAt = alert;
    else if (!alert && live.lastMissingPatAlertAt === base.lastMissingPatAlertAt) out.lastMissingPatAlertAt = undefined;
  }
  if (same(live, out)) return false;
  await saveHubState(env, out, now);
  return true;
}
function remember(state: State, t: Tracker, next: Summary) {
  const old = cached(state, next.jobId, t);
  if (newer(old, next)) put(state.latestRuns, next.jobId, {
    ...next, targetKey: targetKey(t), claimed: next.claimed || (old?.claimed && old.runId === next.runId) || undefined,
  });
}
function finish(ctx: Work, t: Tracker, status: "dispatch_failed" | "missed" | "timed_out", detail?: string) {
  const finishedAt = iso(ctx.now), { jobId, runId, runAttempt, htmlUrl } = t;
  Object.assign(t, { status, conclusion: null, completedAt: finishedAt, errorDetail: detail });
  remember(ctx.state, t, { jobId, runId, runAttempt, htmlUrl, status, conclusion: null, finishedAt, summary: detail, claimed: runId !== undefined });
}

function batch(source: ActiveBatch["source"], label: string, now: number,
  batchId = `${source}-${now}-${crypto.randomUUID().slice(0, 8)}`, items: Tracker[] = []): Batch {
  return { batchId, source, label, createdAt: iso(now), items };
}
function tracker(job: JobConfig, now: number): Tracker {
  const { id: jobId, name: jobName, repo, workflow, inputs, extractRegex } = job;
  return {
    jobId, jobName, repo, workflow, ref: job.ref || "main", inputs, extractRegex, dispatchedAt: iso(now),
    status: "dispatched", conclusion: null, redeliverCount: 0, retryCount: 0,
    maxRetries: job.maxRetries ?? 1, timeoutMinutes: job.timeoutMinutes ?? 75,
  };
}
async function dispatch(ctx: Work, t: Tracker) {
  const { budget, now, wall } = ctx;
  if (!budget.remaining()) return;
  const used = budget.used();
  const r = await gh.dispatchWorkflowDetailed({ ...api(ctx, t), ref: t.ref, inputs: t.inputs });
  if (used === budget.used() && !budget.remaining()) return;
  t.dispatchOutcome = r.outcome;
  t.dispatchRequestStartedAt = iso(now + Math.max(0, r.startedAtMs - wall));
  t.dispatchedAt = iso(now);
  t.errorDetail = r.error;
  if (r.outcome === "dispatch_failed") finish(ctx, t, r.outcome, r.error);
  return r.outcome ?? "dispatch_failed";
}

type ManualOptions = {
  jobs: JobConfig[]; source: "telegram" | "http"; extraInputs?: Record<string, string>; nowMs?: number; subrequestLimit?: number;
};
type ManualResult = {
  ok: boolean; error?: string; batch: ActiveBatch; deferredCount?: number;
  accepted: number; indeterminate: number; failed: number; unattempted: number; deferred: number;
};
export async function triggerManualBatch(params: ManualOptions & { env: AppEnv }): Promise<ManualResult> {
  const wall = Date.now(), now = params.nowMs ?? wall;
  const { env, jobs, source, extraInputs } = params;
  const counts = { accepted: 0, indeterminate: 0, failed: 0 };
  if (!env.GITHUB_PAT) return {
    ok: false, error: "未配置 GITHUB_PAT Secret", batch: batch(source, "", now, "none"),
    ...counts, unattempted: jobs.length, deferred: jobs.length,
  };
  const [cfg, base] = await read(env);
  const ctx = work(env, base, now, invocation(params.subrequestLimit ?? (source === "telegram" ? 35 : MAX)), wall);
  const b = batch(source, `${formatLocalDateTime(now, zone(cfg, env))} 手动触发`, now);
  for (const job of jobs) {
    const t = tracker(job, now);
    if (extraInputs) t.inputs = { ...t.inputs, ...extraInputs };
    const outcome = await dispatch(ctx, t);
    if (!outcome) break;
    counts[outcome === "dispatch_failed" ? "failed" : outcome]++;
    b.items.push(t);
  }
  if (b.items.length) {
    ctx.state.activeBatches.push(b);
    await save(ctx);
  }
  const unattempted = jobs.length - b.items.length;
  return { ok: true, batch: b, ...counts, unattempted, deferred: unattempted, ...(unattempted ? { deferredCount: unattempted } : {}) };
}

const start = (t: Tracker) => time(t.dispatchRequestStartedAt, time(t.dispatchedAt, Infinity));
function attribute(state: State, item: Tracker, runs: Run[], cfg?: HubConfig) {
  const claimed = new Set<number>(), peers: Tracker[] = [], key = targetKey(item);
  for (const b of state.activeBatches) for (const t of b.items) {
    if (t.runId !== undefined) claimed.add(t.runId);
    else if (!settled(t) && targetKey(t) === key) peers.push(t);
  }
  peers.sort((a, b) => start(a) - start(b));
  const second = Math.floor(start(item) / 1000);
  for (const row of Object.values(state.latestRuns)) {
    if (row.runId !== undefined && (row.claimed || Math.floor(time(row.finishedAt, Infinity) / 1000) < second)) claimed.add(row.runId);
  }
  const wf = workflowKey(item);
  const shared = state.activeBatches.some(b => b.items.some(t =>
    workflowKey(t) === wf && (t.ref || "main") !== (item.ref || "main"))) ||
    !!cfg?.jobs.some(j => j.id !== item.jobId && workflowKey(j) === wf);
  const list = runs.map(run => ({ run, at: time(run.created_at) }))
    .filter(({ run, at }) => Number.isFinite(at) && run.event === "workflow_dispatch" &&
      gh.workflowRunMatchesRef(run, item.ref, shared) && !claimed.has(run.id))
    .sort((a, b) => a.at - b.at || a.run.id - b.run.id);
  let pos = 0;
  for (const [i, peer] of peers.entries()) {
    const low = start(peer) - gh.DISPATCH_CLOCK_SKEW_MS;
    while (pos < list.length && list[pos]!.at < low) pos++;
    const pick = list[pos], next = peers[i + 1];
    if (!pick) return;
    const match = !next || pick.at < start(next) - gh.DISPATCH_CLOCK_SKEW_MS;
    if (peer === item) return match ? pick.run : undefined;
    if (match) pos++;
  }
}
type Entry = { batch: Batch; item: Tracker };
type Step = Run | "poll" | "redeliver";
function roundRobin(batches: Batch[], now: number) {
  const offset = Math.floor(now / (5 * MIN)) % (batches.length || 1), rounds: Entry[][] = [];
  for (const b of batches.slice(offset).concat(batches.slice(0, offset))) {
    b.items.forEach((item, i) => { if (!settled(item)) (rounds[i] ??= []).push({ batch: b, item }); });
  }
  return rounds.flat();
}
function attemptOf({ run_attempt: n }: Run) {
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 1;
}
function applyRun(t: Tracker, run: Run, attempt = attemptOf(run)) {
  t.runAttempt = attempt;
  t.htmlUrl = run.html_url;
  t.startedAt = run.run_started_at ?? run.created_at;
}
async function poll(ctx: Work, { batch: b, item: t }: Entry, budget: Budget, fast: boolean): Promise<Step | undefined> {
  if (settled(t)) return;
  if (!budget.remaining()) return "poll";
  const { now } = ctx, age = Math.max(0, now - time(t.dispatchedAt, now));
  if (!fast && t.runId === undefined && age < 15_000) return;
  const overdue = now - time(b.createdAt, time(t.dispatchedAt)) >= t.timeoutMinutes * MIN;
  const params = { ...api(ctx, t, budget), ref: t.ref };
  let run: Run | null | undefined;
  if (t.runId === undefined) {
    const list = await gh.listWorkflowRunsDetailed(params, true);
    if (list.budgetExhausted) return "poll";
    if (list.ok) run = attribute(ctx.state, t, list.runs, ctx.cfg);
    if (!run) {
      if (t.dispatchOutcome === "indeterminate" && age >= GRACE) {
        finish(ctx, t, "missed", "触发结果未确认，10 分钟内未找到对应运行记录");
      } else if (list.ok && !list.pageTruncated) {
        if (age >= 3 * MIN && t.redeliverCount < 1 &&
            (t.dispatchOutcome === "accepted" || t.dispatchOutcome === undefined)) return "redeliver";
        if (age >= GRACE) finish(ctx, t, "missed", MISSING);
      } else if (overdue) finish(ctx, t, "timed_out", "未能在时限内确认 GitHub 运行记录");
      return;
    }
    t.runId = run.id;
    t.status = "running";
  } else {
    const r = await gh.getWorkflowRunDetailed({ ...params, runId: t.runId });
    if (r.budgetExhausted) return "poll";
    run = r.run;
    if (!run) {
      if (overdue) finish(ctx, t, "timed_out", `查询运行状态失败且超过 ${t.timeoutMinutes} 分钟上限`);
      return;
    }
  }
  let attempt = attemptOf(run);
  const from = t.rerunFromAttempt, last = t.runAttempt ?? 1;
  if (from !== undefined && last <= from) {
    const advanced = time(run.updated_at, -Infinity) > time(t.rerunFromUpdatedAt, Infinity);
    if (run.run_attempt === undefined && (run.status !== "completed" || advanced)) attempt = from + 1;
    if (attempt <= from) {
      t.status = "running";
      if (now - time(t.rerunAt, Infinity) >= 3 * MIN) finish(ctx, t, "timed_out", "重试已请求，3 分钟内未看到新的运行尝试");
      return;
    }
  } else if (run.run_attempt === undefined) attempt = t.runAttempt ?? attempt;
  if (attempt < last) return;
  applyRun(t, run, attempt);
  if (run.status === "completed") return run;
  t.status = "running";
  t.conclusion = null;
  if (overdue) finish(ctx, t, "timed_out", `运行超过 ${t.timeoutMinutes} 分钟仍未结束`);
}

async function complete(ctx: Work, t: Tracker, run: Run, live = false, force = false, delayed = false) {
  const { id: runId, conclusion, updated_at: finishedAt } = run;
  const runAttempt = t.runAttempt ?? attemptOf(run), extractRegexSig = sig(t);
  if (delayed && !live && ctx.budget.remaining()) {
    const refreshed = await gh.getWorkflowRunDetailed({ ...api(ctx, t), runId });
    if (!refreshed.run) return true;
    if (refreshed.run.status !== "completed" || attemptOf(refreshed.run) > runAttempt) {
      applyRun(t, refreshed.run);
      t.status = "running";
      return true;
    }
  }
  const row = cached(live ? ctx.base : ctx.state, t.jobId, t);
  const old = row && row.runId === runId && row.finishedAt === finishedAt && row.conclusion === conclusion ? row : undefined;
  const match = old?.runAttempt === runAttempt && matchesRegex(old, t, extractRegexSig);
  const legacy = !!old && old.runAttempt === undefined;
  const saved = match && old?.logFetchState && logRank(old.logFetchState) >= 2
    ? { text: old.summary ?? "", logFetchState: old.logFetchState, truncated: old.truncated } : undefined;
  let log: gh.RunLogResult = { text: "", logFetchState: "deferred" };
  if (saved && !force) log = saved;
  else if (ctx.budget.remaining()) {
    const n = Number(ctx.env.LOG_TAIL_LINES || 4);
    const tail = Math.min(live ? 12 : 15, Math.max(3, Number.isFinite(n) ? n : 4));
    log = await gh.fetchRunLogTailDetailed({
      ...api(ctx, t), runId, expectedAttempt: runAttempt, forDigest: true, extractRegex: t.extractRegex ?? undefined,
      maxLines: conclusion === "success" ? tail : live ? 10 : 12,
    });
  }
  if (log.attemptMismatch) {
    if (live) {
      t.completedAt = finishedAt;
      t.logSummary = saved?.text ?? "";
    }
    return true;
  }
  const deferred = log.logFetchState === "deferred", transient = deferred || log.logFetchState === "error";
  if (deferred && !live) return true;
  if (live && saved && transient) log = saved;
  const keepOld = (log.logFetchState === "unavailable" || (log.logFetchState === "error" && !log.text)) &&
    (legacy || match) && Boolean(old?.summary);
  const text = keepOld ? old!.summary! : log.text;
  Object.assign(t, { status: "completed", conclusion, completedAt: finishedAt, logSummary: text, errorDetail: undefined });
  if (!(live && legacy && transient)) {
    const duration = (time(finishedAt) - time(t.startedAt)) / 1000;
    remember(ctx.state, t, { jobId: t.jobId, runId, runAttempt, status: "completed", conclusion, finishedAt,
      durationSeconds: duration >= 0 ? duration : undefined, htmlUrl: run.html_url, summary: text || undefined,
      extractRegexSig, logFetchState: log.logFetchState, truncated: log.truncated, claimed: !live || undefined });
  }
  return deferred;
}

async function follow(ctx: Work, entry: Entry, action: Step, fast: boolean, delayed = false) {
  const { env, budget, now } = ctx, { item: t, batch: b } = entry;
  if (!budget.remaining()) return;
  let step: Step | undefined = action;
  if (step === "poll") {
    step = await poll(ctx, entry, budget, fast);
    if (!step || step === "poll" || !budget.remaining()) return;
  }
  if (settled(t)) return;
  if (step === "redeliver") {
    const [cfg, live] = await read(env);
    const prior = live.activeBatches.find(row => row.batchId === b.batchId)?.items.find(row => row.jobId === t.jobId);
    if (!prior || settled(prior) || prior.runId !== undefined || prior.redeliverCount >= 1 || prior.dispatchOutcome === "indeterminate") return;
    if (!liveJob(t.jobId, t, cfg, live)) {
      if (now - time(t.dispatchedAt, Infinity) >= GRACE) finish(ctx, t, "missed", MISSING);
    } else if (await dispatch(ctx, t)) t.redeliverCount++;
    return;
  }
  const attempt = t.runAttempt ?? attemptOf(step);
  if ((step.conclusion === "failure" || step.conclusion === "timed_out") && t.dispatchOutcome !== "indeterminate" &&
      t.retryCount < t.maxRetries && t.rerunTriedAttempt !== attempt) {
    // Overlapping invocations can both post if they read before either saves the attempt.
    const [cfg, live] = await read(env);
    const prior = live.activeBatches.find(row => row.batchId === b.batchId)?.items.find(row => row.jobId === t.jobId);
    const canRetry = prior && !settled(prior) && prior.retryCount < prior.maxRetries && prior.rerunTriedAttempt !== attempt;
    if (!canRetry) return;
    if (liveJob(t.jobId, t, cfg, live)) {
      const used = budget.used();
      const reran = await gh.rerunFailedJobs({ ...api(ctx, t), runId: step.id });
      if (budget.used() === used) return;
      t.rerunTriedAttempt = attempt;
      if (reran) {
        t.retryCount++;
        Object.assign(t, { rerunFromAttempt: attempt, rerunFromUpdatedAt: step.updated_at, rerunAt: iso(now), status: "running", conclusion: null });
        return;
      }
    }
  }
  await complete(ctx, t, step, false, false, delayed);
}
async function processBatches(ctx: Work, first: Budget, dispatchDueJobs?: () => Promise<void>) {
  const rows = roundRobin(ctx.state.activeBatches, ctx.now), pending: [Entry, Step][] = [];
  const fast = !dispatchDueJobs;
  let i = 0;
  async function scan(budget: Budget, queue: boolean) {
    while (i < rows.length && budget.remaining()) {
      const entry = rows[i++]!, step = await poll(ctx, entry, budget, fast);
      if (!step) continue;
      if (queue) pending.push([entry, step]);
      else await follow(ctx, entry, step, fast);
    }
  }
  await scan(first, Boolean(dispatchDueJobs));
  const beforeDispatch = ctx.budget.used();
  if (dispatchDueJobs && ctx.budget.remaining()) await dispatchDueJobs();
  const delayed = ctx.budget.used() > beforeDispatch;
  for (const [entry, step] of pending) {
    if (!ctx.budget.remaining()) break;
    await follow(ctx, entry, step, fast, delayed);
  }
  if (dispatchDueJobs) await scan(ctx.budget, false);
}
export async function syncActiveBatchesNow(
  env: AppEnv, nowMs = Date.now(), options?: { subrequestLimit?: number } | number,
): Promise<{ completedBatches: number; activeRemaining: number }> {
  const wall = Date.now();
  const [cfg, base] = await read(env);
  if (!env.GITHUB_PAT || !base.activeBatches.length) return { completedBatches: 0, activeRemaining: base.activeBatches.length };
  const budget = invocation((typeof options === "number" ? options : options?.subrequestLimit) ?? 34);
  const ctx = work(env, base, nowMs, budget, wall, cfg), open = ctx.state.activeBatches.filter(b => !done(b));
  await processBatches(ctx, ctx.budget);
  const completedBatches = open.filter(done).length;
  await save(ctx);
  return { completedBatches, activeRemaining: open.length - completedBatches };
}
const telegram = () => import("./telegram");
async function digest(ctx: Work, cfg: HubConfig, b: ActiveBatch) {
  return (await telegram()).formatBatchDigestHtml(b, cfg, ctx.env, ctx.now);
}
function applyCache(t: Tracker, row: Summary) {
  const { status, conclusion, runId, runAttempt, htmlUrl, finishedAt, summary, durationSeconds } = row;
  const at = time(finishedAt) - (durationSeconds ?? NaN) * 1000;
  Object.assign(t, { status, conclusion, runId, runAttempt, htmlUrl, dispatchedAt: finishedAt, completedAt: finishedAt,
    startedAt: Number.isFinite(durationSeconds) && Math.abs(at) <= 8.64e15 ? iso(at) : finishedAt, logSummary: summary });
}
export async function generateLiveDigestHtml(
  env: AppEnv, nowMs = Date.now(), forceRefreshLogs = false, options?: { subrequestLimit?: number } | number,
): Promise<string> {
  if (!env.GITHUB_PAT) return "❌ 未配置 <code>GITHUB_PAT</code> Secret，无法拉取实时战报。";
  const [cfg, base] = await read(env);
  const budget = invocation((typeof options === "number" ? options : options?.subrequestLimit) ?? 34);
  const ctx = work(env, base, nowMs, budget), rows: [JobConfig, Run | null, boolean][] = [], items: Tracker[] = [];
  const wfCounts = new Map<string, number>();
  for (const job of cfg.jobs) {
    const key = workflowKey(job);
    wfCounts.set(key, (wfCounts.get(key) ?? 0) + 1);
  }
  let incomplete = false;
  for (const job of cfg.jobs) {
    if (job.enabled === false) continue;
    const shared = (wfCounts.get(workflowKey(job)) ?? 0) > 1;
    let run: Run | null = null;
    if (budget.remaining()) {
      const r = await gh.getLatestWorkflowRunDetailed({ ...api(ctx, job), ref: job.ref, strictUnknown: shared });
      run = r.run;
      if (r.budgetExhausted || (!run && r.pageTruncated)) incomplete = true;
    } else incomplete = true;
    rows.push([job, run, shared]);
  }
  for (const [job, run, shared] of rows) {
    const t = tracker(job, nowMs);
    if (run) {
      applyRun(t, run);
      t.runId = run.id;
      t.dispatchedAt = run.created_at;
      t.status = run.status === "completed" ? "completed" : "running";
      t.conclusion = run.conclusion;
      if (t.status === "completed" && await complete(ctx, t, run, true, forceRefreshLogs)) incomplete = true;
    } else {
      const row = cached(base, job.id, job);
      if (!row || (shared && row.targetKey !== targetKey(job))) continue;
      applyCache(t, row);
    }
    items.push(t);
  }
  await save(ctx);
  const label = `${formatLocalDateTime(nowMs, zone(cfg, env))} 实时快照`;
  const html = await digest(ctx, cfg, batch("telegram", label, nowMs, `snapshot-${nowMs}`, items));
  return incomplete ? `${html}\n\n⚠️ 已达请求预算上限，部分运行状态或日志未刷新。` : html;
}

type KeepAliveTarget = { name: string; repo: string; workflow: string };
export interface KeepAliveSweepResult {
  checkedCount: number; totalTargets: number; remainingCount: number; failedCount: number; rescued: KeepAliveTarget[];
}
function targets(cfg: HubConfig, state: State) {
  const map = new Map<string, KeepAliveTarget & { owners: Array<{ id: string; ref: string }> }>();
  for (const job of cfg.jobs.filter(allowed(state))) {
    if (job.keepAlive === false) continue;
    const key = workflowKey(job), target = map.get(key);
    const owner = { id: job.id, ref: job.ref || "main" };
    if (target) target.owners.push(owner);
    else {
      const { name, repo, workflow } = job;
      map.set(key, { name, repo, workflow, owners: [owner] });
    }
  }
  return map;
}
async function sweep(ctx: Work, cfg: HubConfig, live: State, size = KEEPALIVE_BATCH_SIZE): Promise<KeepAliveSweepResult> {
  const { env, budget, state } = ctx, list = [...targets(cfg, live).values()];
  const totalTargets = list.length, cursor = live.keepAliveCursor ?? 0;
  let next = cursor >= 0 && cursor < totalTargets ? cursor : 0;
  if (cursor !== next || !totalTargets) state.keepAliveCursor = undefined;
  const limit = Number.isFinite(size) ? Math.max(1, Math.floor(size)) : KEEPALIVE_BATCH_SIZE;
  const rescued: KeepAliveTarget[] = [];
  let checkedCount = 0, failedCount = 0, systemic = 0;
  let deferred = false;
  while (next < totalTargets && checkedCount < limit && budget.remaining()) {
    const t = list[next]!;
    const r = await gh.ensureWorkflowActiveDetailed({
      ...api(ctx, t),
      canEnable: async () => {
        const [liveCfg, liveState] = await read(env);
        return t.owners.some(({ id, ref }) => {
          const j = liveJob(id, { repo: t.repo, workflow: t.workflow, ref }, liveCfg, liveState);
          return !!j && j.keepAlive !== false;
        });
      },
    });
    if (r.subrequestsUsed > 0) checkedCount++;
    if (r.deferred) {
      deferred = true;
      break;
    }
    next++;
    if (r.failed) failedCount++;
    if (r.systemic) systemic++;
    if (r.reEnabled) rescued.push({ name: t.name, repo: t.repo, workflow: t.workflow });
  }
  if (checkedCount && (!deferred || next > 0)) {
    state.lastKeepAliveAt = iso(ctx.now);
    state.keepAliveCursor = next >= totalTargets || systemic === checkedCount ? undefined : next;
  }
  return { checkedCount, totalTargets, remainingCount: totalTargets - next, failedCount, rescued };
}
export async function runKeepAliveSweep(
  env: AppEnv, config: HubConfig, nowMs = Date.now(), options?: { batchSize?: number; budgetLimit?: number },
): Promise<KeepAliveSweepResult> {
  if (!env.GITHUB_PAT) return { checkedCount: 0, totalTargets: 0, remainingCount: 0, failedCount: 0, rescued: [] };
  const base = await readState(env);
  const budget = invocation(Math.min(MAX_SUBREQUESTS_PER_INVOCATION, options?.budgetLimit ?? 34));
  const ctx = work(env, base, nowMs, budget);
  const result = await sweep(ctx, config, base, options?.batchSize);
  await save(ctx);
  return result;
}

function chunks(html: string) {
  const parts: string[] = [], stack: { name: string; tag: string }[] = [];
  let text = "", closing = 0;
  function flush() {
    if (!text) return;
    parts.push(text + stack.slice().reverse().map(t => `</${t.name}>`).join(""));
    text = stack.map(t => t.tag).join("");
  }
  function add(part: string, extra = 0) {
    if (text.length + closing + part.length + extra > 3800) flush();
    text += part;
  }
  for (const [part] of html.matchAll(/<[^>]*>|&(?:#\d+|#x[\da-f]+|[a-z]+);|[^<&]+|[<&]/gi)) {
    const tag = /^<(\/?)([a-z][\w-]*)(?:\s[^>]*)?>$/i.exec(part);
    if (!tag) {
      if (part.startsWith("&") && part.endsWith(";")) add(part);
      else for (const ch of part) add(ch);
      continue;
    }
    const name = tag[2]!.toLowerCase(), extra = name.length + 3;
    if (tag[1]) {
      if (stack[stack.length - 1]?.name === name) {
        stack.pop();
        closing -= extra;
      }
      text += part;
    } else {
      add(part, extra);
      stack.push({ name, tag: part });
      closing += extra;
    }
  }
  flush();
  return parts;
}
function plain(html: string) {
  const names = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return html.replace(/<[^>]*>/g, "").replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (s: string, e: string) => {
    if (e[0] !== "#") return own(names, e.toLowerCase()) ?? s;
    const hex = e[1]?.toLowerCase() === "x", n = parseInt(e.slice(hex ? 2 : 1), hex ? 16 : 10);
    return n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : s;
  });
}
const hasTelegram = (env: AppEnv) => !!(env.TG_BOT_TOKEN && env.TG_CHAT_ID);
async function post(env: AppEnv, budget: Budget, text: string, html = true): Promise<boolean> {
  if (!budget.tryConsume()) return false;
  const ctrl = new AbortController();
  const ms = Math.min(12_000, (budget.deadlineMs ?? Infinity) - Date.now());
  const timer = setTimeout(() => ctrl.abort(), Math.max(0, ms));
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
      method: "POST", redirect: "manual", signal: ctrl.signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text, parse_mode: html ? "HTML" : undefined, disable_web_page_preview: true }),
    });
    const raw = await r.text();
    let body: { ok?: boolean; error_code?: number; description?: string } | undefined;
    try { body = JSON.parse(raw); } catch { /* Telegram also returns plain text. */ }
    if (html && (r.status === 400 || body?.error_code === 400) && /pars|entit|unsupported start tag/i.test(body?.description ?? raw))
      return post(env, budget, plain(text), false);
    return r.ok && body?.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
async function send(env: AppEnv, html: string, budget: Budget, sent = 0) {
  if (!hasTelegram(env)) return { complete: true, sent };
  const parts = chunks(html);
  while (sent < parts.length && budget.remaining() && await post(env, budget, parts[sent]!)) sent++;
  return { complete: sent >= parts.length, sent };
}
async function deliver(ctx: Work, cfg: HubConfig) {
  const { env, base, state, budget } = ctx, originals = index(base.activeBatches, "batchId");
  let count = 0;
  for (const b of state.activeBatches) {
    if (expired(budget.deadlineMs)) break;
    const old = originals.get(b.batchId);
    if (!old || !done(b)) continue;
    if (!budget.remaining() && hasTelegram(env)) break;
    const live = (await readState(env)).activeBatches.find(row => row.batchId === b.batchId);
    if (!live) continue;
    const merged = mergeBatch(live, b, old);
    if (!done(merged)) continue;
    const start = merged.digestChunksSent ?? 0;
    let html = merged.digestHtml;
    if (html === undefined && hasTelegram(env)) html = await digest(ctx, cfg, merged);
    const r = await send(env, html ?? "", budget, start);
    if (r.complete) {
      state.activeBatches = state.activeBatches.filter(row => row.batchId !== b.batchId);
      count++;
    } else if (r.sent > start) {
      b.digestHtml = html;
      b.digestChunksSent = r.sent;
    }
  }
  return count;
}

export interface ScheduledTickSummary {
  ok: boolean; dispatchedJobs: string[]; completedBatches: number; activeBatchesRemaining: number; kvWritten: boolean; subrequestsUsed?: number;
}
const fires = (j: JobConfig, tz: string, at: number) => didCronFireInWindow(j.cron, j.timezone || tz, at - MIN, at).fired;
async function dispatchDue(ctx: Work, cfg: HubConfig, dispatched: string[]) {
  const { env, state, now, budget } = ctx, tz = zone(cfg, env);
  const end = Math.floor(now / MIN) * MIN, due: [JobConfig, number][] = [];
  for (const job of cfg.jobs.filter(allowed(state))) {
    const last = own(state.firedMap, job.id) ?? -Infinity;
    for (let at = end; at > now - 6 * MIN && at > last; at -= MIN) if (fires(job, tz, at)) due.push([job, at]);
  }
  due.sort(([a, x], [b, y]) => x - y || a.id.localeCompare(b.id));
  let b: Batch | undefined;
  for (const [candidate, at] of due) {
    if (!budget.remaining()) break;
    const [config, live] = await read(env);
    if (!budget.remaining()) break;
    const job = liveJob(candidate.id, candidate, config, live);
    if (!job || (own(live.firedMap, job.id) ?? -Infinity) >= at || !fires(job, zone(config, env), at)) continue;
    const t = tracker(job, now);
    if (!await dispatch(ctx, t)) break;
    if (!b || b.items.some(item => item.jobId === t.jobId)) {
      b = batch("cron", `${formatLocalDateTime(at, tz)} (${tz})`, now);
      state.activeBatches.push(b);
    }
    b.items.push(t);
    put(state.firedMap, job.id, at);
    ctx.firedTargets.set(job.id, targetKey(job));
    dispatched.push(job.id);
  }
}
const sweepDue = (s: State, now: number) => (s.keepAliveCursor ?? 0) > 0 || now - time(s.lastKeepAliveAt, -Infinity) >= 7 * DAY;
async function scheduledSweep(ctx: Work, cfg: HubConfig, size?: number) {
  const { env, state, budget, now } = ctx;
  if (!sweepDue(state, now) || ((state.keepAliveCursor ?? 0) <= 0 && !targets(cfg, state).size)) return;
  const [config, live] = await read(env);
  if (expired(budget.deadlineMs) || !sweepDue(live, now)) return;
  const { rescued } = await sweep(ctx, config, live, size);
  if (rescued.length && budget.remaining()) {
    const { escapeHtml } = await telegram();
    const lines = rescued.map(({ name, repo }) => `• <code>${escapeHtml(`${name} (${repo})`)}</code>`);
    await send(env, `🛡️ <b>60 天防休眠保活通知</b>\n已自动重新激活以下因仓库无提交而被 GitHub 停用的工作流：\n${lines.join("\n")}`, budget);
  }
}
export async function runScheduledTick(
  env: AppEnv, nowMs = Date.now(), options?: { subrequestLimit?: number; keepAliveBatchSize?: number },
): Promise<ScheduledTickSummary> {
  const wall = Date.now(), deadline = wall + 20_000, budget = invocation(options?.subrequestLimit, deadline);
  const result: ScheduledTickSummary = {
    ok: !!env.GITHUB_PAT, dispatchedJobs: [], completedBatches: 0, activeBatchesRemaining: 0, kvWritten: false,
  };
  if (env.GITHUB_PAT) {
    const [cfg, base] = await read(env);
    const ctx = work(env, base, nowMs, budget, wall, cfg), { state } = ctx;
    if (state.lastMissingPatAlertAt) state.lastMissingPatAlertAt = undefined;
    await processBatches(ctx, budget.polls(), () => dispatchDue(ctx, cfg, result.dispatchedJobs));
    if (!expired(deadline)) result.completedBatches = await deliver(ctx, cfg);
    if (budget.remaining()) await scheduledSweep(ctx, cfg, options?.keepAliveBatchSize);
    result.kvWritten = await save(ctx);
    result.activeBatchesRemaining = state.activeBatches.length;
  } else if (hasTelegram(env)) {
    const base = await readState(env);
    result.activeBatchesRemaining = base.activeBatches.length;
    if (nowMs - time(base.lastMissingPatAlertAt, -Infinity) >= DAY) {
      const r = await send(env, "❌ <b>action-cron-hub 告警</b>：未配置 <code>GITHUB_PAT</code> Secret，定时调度无法执行（24 小时内仅提醒一次）。", budget);
      if (r.complete) {
        const ctx = work(env, base, nowMs, budget, wall);
        ctx.state.lastMissingPatAlertAt = iso(nowMs);
        result.kvWritten = await save(ctx);
      }
    }
  }
  result.subrequestsUsed = budget.used();
  return result;
}
