import {
  CRON_DISPATCH_JOURNAL_KEY as CRON_DISPATCH_INTENT_KEY,
  CRON_JOURNAL_DONE_PREFIX,
  CRON_RECEIPT_PREFIX,
  cronIntentKeys,
  cronItemIntentKey,
  DYNAMIC_JOBS_KV_KEY,
  isSameJobTarget,
  jobTargetTupleKey,
  KEEPALIVE_META_KV_KEY,
  loadHubConfig,
  loadHubState,
  MAX_SAFE_SUBREQUESTS_PER_INVOCATION,
  normalizeJobGeneration,
  normalizeJobRef,
  RUN_CLAIM_PREFIX,
  saveHubState,
} from "./config";
import { didCronFireInWindow, formatLocalDateTime } from "./cron";
import {
  DISPATCH_CLOCK_SKEW_MS,
  dispatchWorkflowDetailed,
  fetchRunLogTailDetailed,
  findMatchingWorkflowRun,
  getLatestWorkflowRun,
  getRunAttempt,
  getWorkflowRun,
  inspectWorkflowForKeepAlive,
  parseRunAttempt,
  rerunFailedJobsDetailed,
} from "./github";
import { drainPendingJobCleanup } from "./job-store";
import { createRegexStepBudget, type RegexStepBudget } from "./safe-regex";
import {
  escapeHtml,
  formatBatchDigestHtml,
  sendTelegramHtml,
  splitHtmlSafely,
} from "./telegram";
import type {
  ActiveBatch,
  AppEnv,
  CronDispatchItemIntent,
  CronDispatchJournal,
  DeferredCronDispatch,
  GitHubRunConclusion,
  GitHubWorkflowRun,
  HubConfig,
  HubPersistedState,
  JobConfig,
  JobRunTracker,
  LatestRunSummary,
} from "./types";

const CRON_LOOKBACK_WINDOW_MS = 6 * 60_000;
const MIN_AGE_BEFORE_POLL_MS = 15_000;
const RERUN_VISIBILITY_TIMEOUT_MS = 3 * 60_000;
const REDELIVER_AFTER_MS = 3 * 60_000;
const MISSED_GIVE_UP_AFTER_MS = 10 * 60_000;
const KEEPALIVE_INTERVAL_MS = 7 * 24 * 3600_000;
const MISSING_PAT_ALERT_INTERVAL_MS = 24 * 3600_000;
const DEFERRED_DISPATCH_MAX_AGE_MS = 24 * 3600_000;
const MAX_DEFERRED_DISPATCHES = 500;
const FRESH_KEEPALIVE_DEFER_THRESHOLD = 2;
const CRON_DISPATCH_CHECKPOINT_KEY = "hub:cron_dispatch_journal";
const KEEPALIVE_RESCUE_JOURNAL_KEY = "hub:keepalive-rescue-intent";
const MAX_KEEPALIVE_RESCUE_ATTEMPTS = 3;
const RUN_OBSERVATION_PREFIX = "\0obs:";
const RUN_CLAIM_MAX_AGE_MS = 24 * 3600_000;
const MAX_RECENT_RUN_CLAIMS = 1024;
const MAX_RECENT_RUN_OBSERVATIONS = 1024;
const LOG_STREAM_CAPPED_SUMMARY_NOTICE = "⚠️ 日志超限截断（非完整末尾）";
/**
 * Default per-invocation external `fetch` ceiling (leaves 10-subrequest headroom below
 * Cloudflare Workers Free plan's 50-subrequest limit).
 */
export const MAX_SUBREQUESTS_PER_INVOCATION = 40;
/** Max unique workflows inspected in a single keepalive batch (<= 15 * 2 = 30 fetches). */
export const KEEPALIVE_BATCH_SIZE = 15;
/** Worst-case external `fetch` count inside `fetchRunLogTailDetailed` (jobs + redirect + blob, all manual-redirect). */
const LOG_TAIL_FETCH_COST = 3;
/** Worst-case external `fetch` count inside `ensureWorkflowActive` (GET workflow + optional PUT enable). */
const KEEPALIVE_TARGET_FETCH_COST = 2;
/** Worst-case external `fetch` count per chunk inside `sendTelegramHtml` (HTML attempt + plaintext fallback). */
const TELEGRAM_WORST_CASE_COST_PER_CHUNK = 2;
/** Max delivery attempts after real Telegram API/network errors before dropping a stuck notification. */
const MAX_TELEGRAM_DELIVERY_ATTEMPTS = 3;
/** Share of subrequest budget guaranteed to polling active batches before dispatching new due jobs. */
const POLL_FIRST_BUDGET_RATIO = 0.3;
const INVOCATION_REGEX_STEP_LIMIT = 150_000;

interface PendingRunCompletion {
  conclusion: GitHubRunConclusion;
  completedAt: string;
  runAttempt?: number;
}

type JobRunTrackerWithAttempt = JobRunTracker & {
  rerunAt?: string;
  rerunFromAttempt?: number;
  highestObservedAttempt?: number;
  redelivered?: boolean;
  lastPolledAt?: string;
  pendingCompletion?: PendingRunCompletion;
};

type ActiveBatchInternal = Omit<ActiveBatch, "items"> & {
  lastPolledAt?: string;
  notifyAttempts?: number;
  /** Unsent suffix chunks persisted across ticks when a multi-chunk digest exceeds one tick's budget. */
  pendingDigestChunks?: string[];
  items: JobRunTrackerWithAttempt[];
};

type LatestRunProvenance = "scheduler" | "live_digest";

type LatestRunSummaryWithAttempt = LatestRunSummary & {
  runAttempt?: number;
  /** Distinguishes scheduler-claimed settled runs from passive live-digest observations. */
  runSource?: LatestRunProvenance;
  /** Earliest Worker timestamp when live digest observed this run (same clock as `dispatchedAt`). */
  liveDigestObservedAt?: string;
  repo?: string;
  workflow?: string;
  ref?: string;
  runCreatedAt?: string;
};

interface KeepAliveRescuedEntry {
  name: string;
  repo: string;
  workflow: string;
}

interface KeepAliveNoticeOutboxItem {
  id: string;
  chunks: string[];
  attempts: number;
}

type KeepAliveRescueOutcome = "rescued" | "skipped" | "retry";

interface KeepAliveRescueProgress {
  outcome: KeepAliveRescueOutcome;
  attempts: number;
}

interface KeepAliveRescueJournal {
  id: string;
  targets: KeepAliveRescuedEntry[];
  progress?: Array<KeepAliveRescueProgress | null>;
  nextIndex?: number;
}

interface KeepAliveMeta {
  /** Maps lowercase `repo#workflow` -> last attempted check epoch ms. */
  lastChecked: Record<string, number>;
  /** True once sweep progress (`lastKeepAliveAt`/`keepAliveCursor`) was saved atomically here. */
  sweepStateSaved: boolean;
  lastKeepAliveAt?: string;
  keepAliveCursor?: number;
  /** Pending keepalive rescue Telegram notices, each with independent chunk state & retry count. */
  pendingRescuedNotices: KeepAliveNoticeOutboxItem[];
  rescueJournalId?: string;
  rescueJournalCursor?: number;
  rescueJournalQueued?: number[];
  /** Budget-deferred cron occurrences preserved beyond the 6-minute lookback window. */
  deferredDispatches: DeferredCronDispatch[];
  /** Counts consecutive fresh-deployment ticks where tight-limit load deferred initial keepalive. */
  keepAliveDeferredTicks: number;
  /** Alternates priority across ticks when a very small limit cannot fund competing critical phases together. */
  tightTurn: number;
  /** Alternates delivery turns between settled batch digests (0) and keepalive rescue notices (1). */
  deliveryTurn: number;
}

function clearRerunMarkers(item: JobRunTrackerWithAttempt): void {
  delete item.rerunAt;
  delete item.rerunFromAttempt;
  delete item.highestObservedAttempt;
  delete item.pendingCompletion;
}

function shouldKeepCachedAttempt(
  cached: LatestRunSummaryWithAttempt | undefined,
  run: GitHubWorkflowRun,
  runAttempt: number | undefined,
): boolean {
  if (cached?.runId !== run.id || cached.status !== "completed") {
    return false;
  }
  const cachedAttempt = parseRunAttempt(cached.runAttempt);
  return cachedAttempt !== undefined && (runAttempt === undefined || runAttempt < cachedAttempt);
}

function highestCachedRunAttempt(state: HubPersistedState, runId: number): number {
  let highest = 0;
  for (const latest of Object.values(state.latestRuns) as LatestRunSummaryWithAttempt[]) {
    if (latest?.runId === runId) {
      highest = Math.max(highest, parseRunAttempt(latest.runAttempt) ?? 0);
    }
  }
  return highest;
}

function isPendingCompletionStale(
  item: JobRunTrackerWithAttempt,
  state: HubPersistedState,
): boolean {
  if (!item.pendingCompletion || typeof item.runId !== "number") {
    return false;
  }
  return (parseRunAttempt(item.pendingCompletion.runAttempt) ?? 0) < Math.max(
    parseRunAttempt(item.highestObservedAttempt) ?? 0,
    highestCachedRunAttempt(state, item.runId),
  );
}

async function discardStalePendingCompletion(
  env: AppEnv,
  state: HubPersistedState,
  item: JobRunTrackerWithAttempt,
  runId: number,
): Promise<boolean> {
  const current = await loadHubState(env);
  const persistedAttempt = highestCachedRunAttempt(current, runId);
  if (persistedAttempt > (parseRunAttempt(item.highestObservedAttempt) ?? 0)) {
    item.highestObservedAttempt = persistedAttempt;
  }
  if (!isPendingCompletionStale(item, state)) return false;
  delete item.pendingCompletion;
  return true;
}

export interface SubrequestBudget {
  used: number;
  limit: number;
  /** The full invocation ceiling when `limit` is a smaller phase allocation. */
  invocationLimit?: number;
}

function invocationCanFetchLogs(budget: SubrequestBudget): boolean {
  return (budget.invocationLimit ?? budget.limit) >= LOG_TAIL_FETCH_COST;
}

export function createSubrequestBudget(
  limit = MAX_SUBREQUESTS_PER_INVOCATION,
): SubrequestBudget {
  const safeLimit = Number.isFinite(limit)
    ? Math.min(MAX_SAFE_SUBREQUESTS_PER_INVOCATION, Math.max(0, Math.floor(limit)))
    : MAX_SUBREQUESTS_PER_INVOCATION;
  return { used: 0, limit: safeLimit };
}

function canSpendSubrequests(budget: SubrequestBudget, cost: number): boolean {
  return budget.used + cost <= budget.limit;
}

function spendSubrequests(budget: SubrequestBudget, cost: number): void {
  budget.used += cost;
}

function hasTelegramTarget(env: AppEnv): boolean {
  return Boolean(env.TG_BOT_TOKEN && env.TG_CHAT_ID);
}

async function sendTelegramChunksBudgeted(
  env: AppEnv,
  chunks: string[],
  budget: SubrequestBudget,
): Promise<{
  status: "no_target" | "sent" | "partial_budget" | "budget_exhausted" | "failed";
  remainingChunks: string[];
}> {
  if (!hasTelegramTarget(env)) {
    return { status: "no_target", remainingChunks: [] };
  }
  if (chunks.length === 0) {
    return { status: "sent", remainingChunks: [] };
  }

  let sentCount = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const subChunks = splitHtmlSafely(chunk);
    const chunkCost = Math.max(1, subChunks.length) * TELEGRAM_WORST_CASE_COST_PER_CHUNK;
    if (!canSpendSubrequests(budget, chunkCost)) {
      return {
        status: sentCount > 0 ? "partial_budget" : "budget_exhausted",
        remainingChunks: chunks.slice(i),
      };
    }
    // Deduct worst-case chunk/fallback budget BEFORE issuing the HTTP request.
    spendSubrequests(budget, chunkCost);
    try {
      const ok = await sendTelegramHtml(env, chunk);
      if (!ok) {
        return { status: "failed", remainingChunks: chunks.slice(i) };
      }
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: "telegram_send_error",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return { status: "failed", remainingChunks: chunks.slice(i) };
    }
    sentCount += 1;
  }

  return { status: "sent", remainingChunks: [] };
}

async function sendTelegramHtmlBudgeted(
  env: AppEnv,
  html: string,
  budget: SubrequestBudget,
): Promise<"no_target" | "sent" | "budget_exhausted" | "failed"> {
  if (!hasTelegramTarget(env)) {
    return "no_target";
  }
  const res = await sendTelegramChunksBudgeted(env, splitHtmlSafely(html), budget);
  if (res.status === "partial_budget") {
    return "failed";
  }
  return res.status;
}

async function tryDeliverSettledBatch(params: {
  batch: ActiveBatchInternal;
  config: HubConfig;
  env: AppEnv;
  nowMs: number;
  budget: SubrequestBudget;
  attemptedDeliveries?: Set<string>;
}): Promise<"delivered" | "partial" | "deferred" | "dropped"> {
  if (params.attemptedDeliveries?.has(params.batch.batchId)) {
    return "deferred";
  }

  const existingChunks =
    Array.isArray(params.batch.pendingDigestChunks) && params.batch.pendingDigestChunks.length > 0
      ? params.batch.pendingDigestChunks
      : undefined;
  const chunks =
    existingChunks ??
    splitHtmlSafely(formatBatchDigestHtml(params.batch, params.config, params.env, params.nowMs));

  const res = await sendTelegramChunksBudgeted(params.env, chunks, params.budget);

  if (res.status === "no_target" || res.status === "sent") {
    delete params.batch.pendingDigestChunks;
    console.log(
      JSON.stringify({
        event: "batch_digest_sent",
        batchId: params.batch.batchId,
        totalItems: params.batch.items.length,
      }),
    );
    return "delivered";
  }

  if (res.status === "partial_budget") {
    // Prefix chunks were sent; persist remaining chunks for the next tick without burning retry count.
    params.batch.pendingDigestChunks = res.remainingChunks;
    return "partial";
  }

  if (res.status === "budget_exhausted") {
    return "deferred";
  }

  params.attemptedDeliveries?.add(params.batch.batchId);
  params.batch.pendingDigestChunks = res.remainingChunks;
  const nextAttempts = (params.batch.notifyAttempts ?? 0) + 1;
  params.batch.notifyAttempts = nextAttempts;
  if (nextAttempts >= MAX_TELEGRAM_DELIVERY_ATTEMPTS) {
    console.warn(
      JSON.stringify({
        event: "batch_digest_dropped",
        batchId: params.batch.batchId,
        attempts: nextAttempts,
      }),
    );
    return "dropped";
  }
  return "deferred";
}

function isItemSettled(item: JobRunTracker): boolean {
  return (
    item.status === "completed" ||
    item.status === "dispatch_failed" ||
    item.status === "missed" ||
    item.status === "timed_out"
  );
}

/**
 * GitHub preserves the run ID across attempts and can report the same completion
 * timestamp for consecutive attempts. Use the attempt number when available.
 */
function isSameCompletedAttempt(
  cached: LatestRunSummaryWithAttempt | undefined,
  run: Pick<GitHubWorkflowRun, "id" | "status" | "conclusion" | "updated_at">,
  runAttempt: number | undefined,
): cached is LatestRunSummaryWithAttempt {
  return Boolean(
    cached &&
      run.status === "completed" &&
      cached.status === "completed" &&
      cached.runId === run.id &&
      cached.runAttempt === runAttempt &&
      (runAttempt !== undefined || cached.finishedAt === run.updated_at) &&
      cached.conclusion === run.conclusion,
  );
}

function configuredJobsById(config: HubConfig): Map<string, JobConfig> {
  const pendingIds = new Set(config.pendingCleanupJobIds);
  return new Map(config.jobs.filter((job) => !pendingIds.has(job.id)).map((job) => [job.id, job] as const));
}

function findConfiguredJob(config: HubConfig, jobId: string): JobConfig | undefined {
  if (config.pendingCleanupJobIds?.includes(jobId)) return undefined;
  return config.jobs.find((job) => job.id === jobId);
}

function isCurrentJobIdentity(
  configured: JobConfig | undefined,
  identity: Pick<JobConfig, "repo" | "workflow" | "ref" | "generation">,
): configured is JobConfig {
  return configured !== undefined &&
    configured.generation === identity.generation &&
    isSameJobTarget(configured, identity);
}

function isTrackerMatchingConfiguredJob(item: JobRunTracker, config: HubConfig): boolean {
  return isCurrentJobIdentity(findConfiguredJob(config, item.jobId), item);
}

async function isTrackerStillConfiguredFresh(
  env: AppEnv,
  item: JobRunTracker,
  cachedConfig: HubConfig,
): Promise<boolean> {
  if (!isTrackerMatchingConfiguredJob(item, cachedConfig)) {
    return false;
  }
  const freshConfig = await loadHubConfig(env);
  return isTrackerMatchingConfiguredJob(item, freshConfig);
}

/**
 * Retires any tracker (unsettled or settled pending delivery) whose job was deleted
 * or replaced with a different `(repo, workflow, ref)` target, preserving numeric
 * `runId` claims and invalidating cached `pendingDigestChunks` on modified batches.
 */
function retireStaleItemsFromBatch(
  state: HubPersistedState,
  batch: ActiveBatchInternal,
  config: HubConfig,
  nowMs: number,
): boolean {
  const keptItems: JobRunTrackerWithAttempt[] = [];
  let modified = false;
  for (const item of batch.items) {
    if (!isTrackerMatchingConfiguredJob(item, config)) {
      if (typeof item.runId === "number" && Number.isSafeInteger(item.runId)) {
        recordSchedulerClaim(state, item.runId, nowMs);
      }
      clearRerunMarkers(item);
      modified = true;
      continue;
    }
    keptItems.push(item);
  }
  if (modified) {
    batch.items = keptItems;
    delete batch.pendingDigestChunks;
  }
  return modified;
}

function retireStaleActiveBatchItems(
  state: HubPersistedState,
  config: HubConfig,
  nowMs: number,
): boolean {
  let changed = false;
  const nextBatches: ActiveBatch[] = [];
  for (const batch of state.activeBatches as ActiveBatchInternal[]) {
    const hadItems = batch.items.length > 0;
    if (retireStaleItemsFromBatch(state, batch, config, nowMs)) {
      changed = true;
    }
    if (batch.items.length > 0) {
      nextBatches.push(batch);
    } else if (hadItems) {
      changed = true;
    }
  }
  if (changed) {
    state.activeBatches = nextBatches;
  }
  return changed;
}

function shouldUpdateLatestRun(
  existing: LatestRunSummaryWithAttempt | undefined,
  candidateFinishedAtIso: string,
  candidateRunId?: number,
  candidateRunAttempt?: number,
): boolean {
  if (!existing) {
    return true;
  }
  if (typeof candidateRunId === "number" && existing.runId === candidateRunId) {
    const existingAttempt = parseRunAttempt(existing.runAttempt) ?? 0;
    const nextAttempt = candidateRunAttempt ?? 0;
    if (nextAttempt > existingAttempt) return true;
    if (nextAttempt < existingAttempt) return false;
  }
  const existingMs = Date.parse(existing.finishedAt);
  const candidateMs = Date.parse(candidateFinishedAtIso);
  if (Number.isFinite(existingMs) && Number.isFinite(candidateMs) && existingMs > candidateMs) {
    return false;
  }
  return true;
}

function recordDispatchFailureLatestRun(
  state: HubPersistedState,
  config: HubConfig,
  item: JobRunTracker,
  recordedAtIso: string,
  nowMs: number,
): boolean {
  if (item.status !== "dispatch_failed") {
    return false;
  }
  if (!isTrackerMatchingConfiguredJob(item, config)) {
    return false;
  }
  const existing = state.latestRuns[item.jobId] as LatestRunSummaryWithAttempt | undefined;
  if (!shouldUpdateLatestRun(existing, recordedAtIso)) {
    return false;
  }
  if (
    existing?.runSource === "scheduler" &&
    typeof existing.runId === "number" &&
    Number.isSafeInteger(existing.runId)
  ) {
    recordSchedulerClaim(state, existing.runId, nowMs);
  }
  const summary = item.errorDetail ? `触发请求失败: ${item.errorDetail}` : "触发请求失败";
  const latest: LatestRunSummaryWithAttempt = {
    jobId: item.jobId,
    generation: item.generation,
    status: "dispatch_failed",
    conclusion: null,
    finishedAt: recordedAtIso,
    summary,
    runSource: "scheduler",
    repo: item.repo,
    workflow: item.workflow,
    ref: item.ref,
  };
  state.latestRuns[item.jobId] = latest;
  return true;
}

function isLatestRunMatchingConfiguredJob(
  latest: LatestRunSummaryWithAttempt | undefined,
  job: JobConfig | undefined,
): latest is LatestRunSummaryWithAttempt {
  return latest !== undefined && job !== undefined && latest.generation === job.generation &&
    (typeof latest.repo !== "string" || typeof latest.workflow !== "string" ||
      isSameJobTarget(job, { repo: latest.repo, workflow: latest.workflow, ref: latest.ref }));
}

function retireStaleCronReceipts(
  state: HubPersistedState,
  configured: ReadonlyMap<string, JobConfig>,
  initial: ReadonlyMap<string, JobConfig> = configured,
): boolean {
  const generations = state.firedJobGenerations ?? {};
  const isCurrent = (jobId: string): boolean => {
    const job = configured.get(jobId);
    const generation = Object.hasOwn(generations, jobId) ? generations[jobId] : undefined;
    if (!job || job.generation !== generation) return false;
    if (generation !== undefined) return true;
    return isCurrentJobIdentity(initial.get(jobId), job);
  };

  let changed = false;
  for (const key of Object.keys(state.firedMap)) {
    let jobId = key;
    if (key.startsWith(CRON_RECEIPT_PREFIX)) {
      const separator = key.indexOf(":", CRON_RECEIPT_PREFIX.length);
      if (separator < 0) continue;
      jobId = key.slice(separator + 1);
    } else if (key.startsWith("\0")) {
      continue;
    }
    if (!isCurrent(jobId)) {
      delete state.firedMap[key];
      changed = true;
    }
  }
  for (const jobId of Object.keys(generations)) {
    if (!isCurrent(jobId)) {
      delete generations[jobId];
      changed = true;
    }
  }
  return changed;
}

function snapshotSchedulerState(state: HubPersistedState) {
  const batches = state.activeBatches as ActiveBatchInternal[];
  return {
    batches: new Map(batches.map((batch) => [
      batch.batchId,
      { before: structuredClone(batch), working: batch },
    ] as const)),
    latestRuns: { ...state.latestRuns },
  };
}

function samePersistedValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function indexBatchItems(items: readonly JobRunTrackerWithAttempt[]) {
  const counts = new Map<string, number>();
  return new Map(items.map((item) => {
    // A batch can contain several deferred occurrences of the same job in dispatch order.
    const identity = JSON.stringify([item.jobId, item.generation, jobTargetTupleKey(item)]);
    const ordinal = counts.get(identity) ?? 0;
    counts.set(identity, ordinal + 1);
    return [`${identity}:${ordinal}`, item] as const;
  }));
}

function observedTrackerAttempt(
  item: JobRunTrackerWithAttempt,
  before: JobRunTrackerWithAttempt | undefined,
  latestRuns: HubPersistedState["latestRuns"],
): number {
  const latest = latestRuns[item.jobId] as LatestRunSummaryWithAttempt | undefined;
  const settledAttempt = isItemSettled(item) && item.runId !== undefined &&
    latest?.runId === item.runId && latest.finishedAt === item.completedAt
    ? parseRunAttempt(latest.runAttempt)
    : undefined;
  const priorAttempt = isItemSettled(item) && before?.runId === item.runId &&
    before?.retryCount === item.retryCount
    ? parseRunAttempt(before.highestObservedAttempt)
    : undefined;
  return Math.max(
    parseRunAttempt(item.highestObservedAttempt) ?? 0,
    parseRunAttempt(item.rerunFromAttempt) ?? 0,
    parseRunAttempt(item.pendingCompletion?.runAttempt) ?? 0,
    settledAttempt ?? 0,
    priorAttempt ?? 0,
  );
}

function trackerProgress(item: JobRunTrackerWithAttempt): number {
  if (isItemSettled(item)) return 3;
  if (item.pendingCompletion) return 2;
  return item.status === "running" ? 1 : 0;
}

function mergeTrackerProgress(
  before: JobRunTrackerWithAttempt | undefined,
  local: JobRunTrackerWithAttempt,
  fresh: JobRunTrackerWithAttempt,
  localRuns: HubPersistedState["latestRuns"],
  freshRuns: HubPersistedState["latestRuns"],
): JobRunTrackerWithAttempt {
  if (samePersistedValue(local, before)) return fresh;
  if (samePersistedValue(fresh, before)) return local;

  const localAttempt = observedTrackerAttempt(local, before, localRuns);
  const freshAttempt = observedTrackerAttempt(fresh, before, freshRuns);
  const order = local.retryCount - fresh.retryCount ||
    localAttempt - freshAttempt ||
    trackerProgress(local) - trackerProgress(fresh) ||
    local.redeliverCount - fresh.redeliverCount ||
    parseTimestampOrNegInf(local.lastPolledAt) - parseTimestampOrNegInf(fresh.lastPolledAt);
  const winner = order > 0 ? local : fresh;
  const merged = { ...winner, redeliverCount: Math.max(local.redeliverCount, fresh.redeliverCount) };
  if (!isItemSettled(merged) && local.runId !== undefined && local.runId === fresh.runId) {
    const highest = Math.max(localAttempt, freshAttempt);
    if (highest > 0) merged.highestObservedAttempt = highest;
  }
  return merged;
}

function mergeActiveBatchProgress(
  before: ActiveBatchInternal | undefined,
  local: ActiveBatchInternal,
  fresh: ActiveBatchInternal,
  localRuns: HubPersistedState["latestRuns"],
  freshRuns: HubPersistedState["latestRuns"],
): ActiveBatchInternal {
  if (samePersistedValue(local, before)) return fresh;
  if (samePersistedValue(fresh, before)) return local;

  const beforeItems = indexBatchItems(before?.items ?? []);
  const localItems = indexBatchItems(local.items);
  const freshItems = indexBatchItems(fresh.items);
  const items: JobRunTrackerWithAttempt[] = [];
  const itemKeys: string[] = [];
  for (const [key, localItem] of localItems) {
    const freshItem = freshItems.get(key);
    if (freshItem) {
      items.push(mergeTrackerProgress(beforeItems.get(key), localItem, freshItem, localRuns, freshRuns));
    } else if (!beforeItems.has(key)) {
      items.push(localItem);
    } else {
      continue;
    }
    itemKeys.push(key);
  }
  for (const [key, freshItem] of freshItems) {
    if (localItems.has(key) || beforeItems.has(key)) continue;
    items.push(freshItem);
    itemKeys.push(key);
  }

  const deliveryChanged = (batch: ActiveBatchInternal) =>
    batch.notifyAttempts !== before?.notifyAttempts ||
    !samePersistedValue(batch.pendingDigestChunks, before?.pendingDigestChunks);
  const localAttempts = local.notifyAttempts ?? 0;
  const freshAttempts = fresh.notifyAttempts ?? 0;
  const useLocalDelivery = deliveryChanged(local) &&
    (!deliveryChanged(fresh) || localAttempts > freshAttempts ||
      (localAttempts === freshAttempts &&
        (local.pendingDigestChunks?.length ?? Infinity) < (fresh.pendingDigestChunks?.length ?? Infinity)));
  const delivery = useLocalDelivery ? local : fresh;
  const deliveryKeys = useLocalDelivery ? localItems.keys() : freshItems.keys();
  const canReuseDigest = items.every(isItemSettled) && samePersistedValue(itemKeys, [...deliveryKeys]);
  return {
    ...fresh,
    items,
    lastPolledAt: parseTimestampOrNegInf(local.lastPolledAt) > parseTimestampOrNegInf(fresh.lastPolledAt)
      ? local.lastPolledAt
      : fresh.lastPolledAt,
    notifyAttempts: Math.max(localAttempts, freshAttempts) || undefined,
    pendingDigestChunks: canReuseDigest ? delivery.pendingDigestChunks : undefined,
  };
}

/**
 * Reloads live KV config for revalidation, falling back to an explicit in-memory
 * `adHocConfig` ONLY when `STATE_KV` has no persisted `DYNAMIC_JOBS_KV_KEY` override
 * (e.g., programmatic/unit-test calls to `triggerManualBatch` on an empty KV store).
 */
async function loadConfigForDispatchRevalidation(
  env: AppEnv,
  adHocConfig?: HubConfig,
): Promise<HubConfig> {
  if (adHocConfig) {
    const kvOverride = await env.STATE_KV.get(DYNAMIC_JOBS_KV_KEY);
    if (!kvOverride) {
      return adHocConfig;
    }
  }
  return await loadHubConfig(env);
}

/** Reconciles the scheduler's changes with the latest visible KV snapshots before saving. */
async function reconcileStateWithFreshConfigBeforeSave(
  env: AppEnv,
  initialConfig: HubConfig,
  baseline: ReturnType<typeof snapshotSchedulerState>,
  state: HubPersistedState,
  nowMs: number,
  adHocConfig?: HubConfig,
): Promise<void> {
  const [freshConfig, freshState] = await Promise.all([
    loadConfigForDispatchRevalidation(env, adHocConfig),
    loadHubState(env),
  ]);
  const freshById = configuredJobsById(freshConfig);
  retireStaleCronReceipts(state, freshById, configuredJobsById(initialConfig));
  retireStaleCronReceipts(freshState, freshById);

  const configuredIds = new Set(freshConfig.jobs.map((job) => job.id));
  state.pausedJobs = freshState.pausedJobs.filter((jobId) => configuredIds.has(jobId));
  state.pausedJobGenerations = freshState.pausedJobGenerations;

  const freshBatches = new Map((freshState.activeBatches as ActiveBatchInternal[])
    .map((batch) => [batch.batchId, batch] as const));
  const localBatchIds = new Set(state.activeBatches.map((batch) => batch.batchId));
  const mergedBatches: ActiveBatchInternal[] = [];
  for (const local of state.activeBatches as ActiveBatchInternal[]) {
    const before = baseline.batches.get(local.batchId)?.before;
    const fresh = freshBatches.get(local.batchId);
    if (fresh) {
      mergedBatches.push(mergeActiveBatchProgress(before, local, fresh, state.latestRuns, freshState.latestRuns));
    } else if (!before) {
      mergedBatches.push(local);
    }
  }
  for (const fresh of freshBatches.values()) {
    if (localBatchIds.has(fresh.batchId)) continue;
    const original = baseline.batches.get(fresh.batchId);
    if (!original) {
      mergedBatches.push(fresh);
    } else if (original.working.items.length > 0 && !samePersistedValue(original.before, fresh)) {
      // A locally delivered batch can still have a newer retry in the fresh state.
      const merged = mergeActiveBatchProgress(
        original.before, original.working, fresh, state.latestRuns, freshState.latestRuns,
      );
      if (merged.items.some((item) => !isItemSettled(item))) mergedBatches.push(merged);
    }
  }
  state.activeBatches = mergedBatches;
  retireStaleActiveBatchItems(state, freshConfig, nowMs);

  for (const [key, ts] of Object.entries(freshState.firedMap)) {
    if (key.startsWith(RUN_OBSERVATION_PREFIX)) continue;
    if (
      (key.startsWith(CRON_RECEIPT_PREFIX) || key.startsWith(CRON_JOURNAL_DONE_PREFIX)) &&
      ts < nowMs - DEFERRED_DISPATCH_MAX_AGE_MS
    ) continue;
    const local = Object.hasOwn(state.firedMap, key) ? state.firedMap[key] : undefined;
    state.firedMap[key] = Math.max(local ?? ts, ts);
  }
  mergeRunObservations(state, freshState.firedMap);
  if (freshState.firedJobGenerations) {
    state.firedJobGenerations = { ...state.firedJobGenerations, ...freshState.firedJobGenerations };
  }

  const latestRuns = { ...freshState.latestRuns };
  for (const [jobId, latest] of Object.entries(latestRuns) as Array<[string, LatestRunSummaryWithAttempt]>) {
    const candidate: LatestRunSummaryWithAttempt | undefined = latest;
    if (!isLatestRunMatchingConfiguredJob(candidate, freshById.get(jobId))) {
      if (latest?.runSource === "scheduler" && typeof latest.runId === "number" && Number.isSafeInteger(latest.runId)) {
        recordSchedulerClaim(state, latest.runId, nowMs);
      }
      delete latestRuns[jobId];
    }
  }
  for (const [jobId, latest] of Object.entries(state.latestRuns) as Array<[string, LatestRunSummaryWithAttempt]>) {
    if (latest === baseline.latestRuns[jobId] || !isLatestRunMatchingConfiguredJob(latest, freshById.get(jobId))) {
      continue;
    }
    const persisted = latestRuns[jobId] as LatestRunSummaryWithAttempt | undefined;
    if (shouldUpdateLatestRun(persisted, latest.finishedAt, latest.runId, parseRunAttempt(latest.runAttempt))) {
      const sameRun = typeof persisted?.runId === "number" && persisted.runId === latest.runId;
      const sameAttempt =
        parseRunAttempt(persisted?.runAttempt) === parseRunAttempt(latest.runAttempt);
      latestRuns[jobId] =
        sameRun &&
        sameAttempt &&
        persisted &&
        persisted.finishedAt === latest.finishedAt &&
        persisted.status === latest.status &&
        persisted.conclusion === latest.conclusion &&
        latest.summary === undefined &&
        persisted.summary !== undefined
          ? { ...latest, summary: persisted.summary }
          : latest;
    }
  }
  state.latestRuns = latestRuns;
}

// Namespaced entries share the persisted state record with job fire times and summaries.
function recordSchedulerClaim(state: HubPersistedState, runId: number, nowMs: number): void {
  state.firedMap[`${RUN_CLAIM_PREFIX}${runId}`] = nowMs;
  const claims = Object.entries(state.firedMap)
    .filter(([key]) => key.startsWith(RUN_CLAIM_PREFIX))
    .sort((a, b) => b[1] - a[1]);
  for (const [key, timestamp] of claims) {
    if (timestamp < nowMs - RUN_CLAIM_MAX_AGE_MS) delete state.firedMap[key];
  }
  for (const [key] of claims.slice(MAX_RECENT_RUN_CLAIMS)) {
    delete state.firedMap[key];
  }
}

function mergeRunObservations(
  state: HubPersistedState,
  source: Readonly<Record<string, number>>,
): boolean {
  let changed = false;
  for (const [key, observedMs] of Object.entries(source)) {
    if (!key.startsWith(RUN_OBSERVATION_PREFIX) || !Number.isFinite(observedMs)) continue;
    const previous = state.firedMap[key];
    if (previous === undefined || observedMs < previous) {
      state.firedMap[key] = observedMs;
      changed = true;
    }
  }
  if (changed) {
    const observations = Object.entries(state.firedMap)
      .filter(([key]) => key.startsWith(RUN_OBSERVATION_PREFIX))
      .sort((a, b) => b[1] - a[1]);
    for (const [key] of observations.slice(MAX_RECENT_RUN_OBSERVATIONS)) {
      delete state.firedMap[key];
    }
  }
  return changed;
}

function collectSchedulerClaimedRunIds(state: HubPersistedState, nowMs: number): Set<number> {
  const ids = new Set<number>();
  for (const [key, timestamp] of Object.entries(state.firedMap)) {
    if (key.startsWith(RUN_CLAIM_PREFIX) && timestamp >= nowMs - RUN_CLAIM_MAX_AGE_MS) {
      const id = Number(key.slice(RUN_CLAIM_PREFIX.length));
      if (Number.isSafeInteger(id)) ids.add(id);
    }
  }
  for (const batch of state.activeBatches) {
    for (const item of batch.items) {
      if (typeof item.runId === "number" && Number.isSafeInteger(item.runId)) {
        ids.add(item.runId);
      }
    }
  }
  for (const latest of Object.values(state.latestRuns) as LatestRunSummaryWithAttempt[]) {
    if (latest?.runSource === "scheduler" && typeof latest.runId === "number") {
      ids.add(latest.runId);
    }
  }
  return ids;
}

function earliestDigestObservation(
  state: HubPersistedState,
  runId: number,
  observedAt?: string,
): string | undefined {
  let earliest = observedAt;
  const indexedMs = state.firedMap[`${RUN_OBSERVATION_PREFIX}${runId}`];
  if (indexedMs !== undefined && indexedMs >= 0 && indexedMs <= 8.64e15 &&
      (!earliest || indexedMs < Date.parse(earliest))) {
    earliest = new Date(indexedMs).toISOString();
  }
  for (const latest of Object.values(state.latestRuns) as LatestRunSummaryWithAttempt[]) {
    if (latest?.runId !== runId) continue;
    const previous = latest.liveDigestObservedAt;
    if (previous && Number.isFinite(Date.parse(previous)) &&
        (!earliest || Date.parse(previous) < Date.parse(earliest))) {
      earliest = previous;
    }
  }
  return earliest;
}

function collectClaimedRunIds(
  state: HubPersistedState,
  nowMs: number,
  targetItem?: Pick<JobRunTracker, "dispatchedAt" | "repo" | "workflow" | "ref">,
): Set<number> {
  const ids = collectSchedulerClaimedRunIds(state, nowMs);
  const dispatchedMs = targetItem ? Date.parse(targetItem.dispatchedAt) : NaN;
  const hasValidDispatched = Number.isFinite(dispatchedMs);
  const sinceMs = hasValidDispatched ? Math.max(0, dispatchedMs - DISPATCH_CLOCK_SKEW_MS) : NaN;

  if (hasValidDispatched) {
    for (const [key, observedMs] of Object.entries(state.firedMap)) {
      if (key.startsWith(RUN_OBSERVATION_PREFIX) && observedMs < dispatchedMs) {
        const id = Number(key.slice(RUN_OBSERVATION_PREFIX.length));
        if (Number.isSafeInteger(id)) ids.add(id);
      }
    }
  }

  for (const latest of Object.values(state.latestRuns) as LatestRunSummaryWithAttempt[]) {
    if (!latest || typeof latest.runId !== "number" || !Number.isSafeInteger(latest.runId)) {
      continue;
    }

    if (ids.has(latest.runId)) continue;

    // Passive live-digest observations: exclude if observed by Worker before our dispatch
    // (same Worker clock => zero skew), or finished at/before dispatch, or created before sinceMs.
    if (latest.runSource === "live_digest") {
      if (!hasValidDispatched) {
        continue;
      }
      const observedMs = latest.liveDigestObservedAt
        ? Date.parse(latest.liveDigestObservedAt)
        : NaN;
      if (Number.isFinite(observedMs) && observedMs < dispatchedMs) {
        ids.add(latest.runId);
        continue;
      }
      const finishedMs = Date.parse(latest.finishedAt);
      if (Number.isFinite(finishedMs) && finishedMs <= dispatchedMs) {
        ids.add(latest.runId);
        continue;
      }
      const createdMs = latest.runCreatedAt ? Date.parse(latest.runCreatedAt) : NaN;
      if (Number.isFinite(createdMs) && createdMs < sinceMs) {
        ids.add(latest.runId);
      }
      continue;
    }

    // Legacy pre-upgrade entry without provenance: exclude runs that finished at/before our
    // dispatch (or started strictly before `sinceMs`), while keeping plausible post-dispatch runs eligible.
    if (!hasValidDispatched) {
      ids.add(latest.runId);
      continue;
    }
    const finishedMs = Date.parse(latest.finishedAt);
    if (!Number.isFinite(finishedMs)) {
      continue;
    }
    if (finishedMs <= dispatchedMs) {
      ids.add(latest.runId);
      continue;
    }
    if (
      typeof latest.durationSeconds === "number" &&
      Number.isFinite(latest.durationSeconds) &&
      latest.durationSeconds >= 0 &&
      finishedMs - latest.durationSeconds * 1000 < sinceMs
    ) {
      ids.add(latest.runId);
    }
  }

  return ids;
}

async function dispatchJobsIntoBatch(params: {
  env: AppEnv;
  pat: string;
  jobs: JobConfig[];
  source: "cron" | "telegram" | "http";
  label: string;
  nowMs: number;
  clockOffsetMs: number;
  budget: SubrequestBudget;
  extraInputs?: Record<string, string>;
  beforeDispatch?: (batch: ActiveBatch) => Promise<void>;
  beforeItemDispatch?: (batchId: string, index: number, item: JobRunTracker) => Promise<void>;
  adHocConfig?: HubConfig;
}): Promise<{
  batch: ActiveBatch;
  dispatchedJobIds: string[];
  attemptedIndices: number[];
  skippedJobIds: string[];
  deferredJobs: JobConfig[];
  acceptedCount: number;
  indeterminateCount: number;
  failedCount: number;
}> {
  const nowIso = new Date(params.nowMs).toISOString();
  const available = Math.max(0, params.budget.limit - params.budget.used);
  let requestStartedAtMs = Math.max(params.nowMs, Date.now() + params.clockOffsetMs);
  const intentStartedAt = new Date(requestStartedAtMs).toISOString();
  const isCron = params.source === "cron";
  const candidates = isCron ? params.jobs.slice(0, available) : params.jobs;
  const items = candidates.map((job): JobRunTracker => ({
    jobId: job.id,
    generation: job.generation,
    jobName: job.name,
    repo: job.repo,
    workflow: job.workflow,
    ref: job.ref || "main",
    inputs: job.inputs || params.extraInputs
      ? { ...(job.inputs ?? {}), ...(params.extraInputs ?? {}) }
      : undefined,
    extractRegex: job.extractRegex,
    dispatchedAt: intentStartedAt,
    status: "dispatched",
    conclusion: null,
    redeliverCount: 0,
    retryCount: 0,
    maxRetries: job.maxRetries ?? 1,
    timeoutMinutes: job.timeoutMinutes ?? 75,
  }));
  const batch: ActiveBatch = {
    batchId: `${params.source}-${params.nowMs}-${crypto.randomUUID().slice(0, 8)}`,
    source: params.source,
    label: params.label,
    createdAt: nowIso,
    items,
  };

  let acceptedCount = 0;
  let indeterminateCount = 0;
  let failedCount = 0;

  const attemptedIndices: number[] = [];
  const skippedJobIds: string[] = [];
  let consideredCount = 0;
  if (items.length > 0) await params.beforeDispatch?.(batch);
  for (const [index, item] of items.entries()) {
    if (!canSpendSubrequests(params.budget, 1)) break;
    consideredCount += 1;
    const [config, state] = await Promise.all([
      loadConfigForDispatchRevalidation(params.env, params.adHocConfig),
      isCron ? loadHubState(params.env) : undefined,
    ]);
    const configured = findConfiguredJob(config, item.jobId);
    if (
      !isCurrentJobIdentity(configured, item) ||
      (isCron && (configured.enabled === false || state?.pausedJobs.includes(item.jobId)))
    ) {
      skippedJobIds.push(item.jobId);
      continue;
    }

    // The item array retains send order when requests start in the same millisecond.
    requestStartedAtMs = Math.max(requestStartedAtMs, Date.now() + params.clockOffsetMs);
    item.dispatchedAt = new Date(requestStartedAtMs).toISOString();
    if (params.beforeItemDispatch) {
      await params.beforeItemDispatch(batch.batchId, index, item);
      const freshConfig = await loadConfigForDispatchRevalidation(params.env, params.adHocConfig);
      if (!isCurrentJobIdentity(findConfiguredJob(freshConfig, item.jobId), item)) {
        skippedJobIds.push(item.jobId);
        continue;
      }
    }
    attemptedIndices.push(index);
    spendSubrequests(params.budget, 1);
    const outcome = await dispatchWorkflowDetailed({
      pat: params.pat,
      repo: item.repo,
      workflow: item.workflow,
      ref: item.ref,
      inputs: item.inputs,
    });
    if (outcome === "accepted") {
      acceptedCount += 1;
    } else if (outcome === "indeterminate") {
      // Keep item tracked as "dispatched" for reconciliation, but report separately from confirmed accepted.
      indeterminateCount += 1;
    } else {
      failedCount += 1;
      item.status = "dispatch_failed";
      item.completedAt = item.dispatchedAt;
      item.errorDetail = outcome.error;
    }
  }

  batch.items = attemptedIndices.map((index) => items[index]!);
  return {
    batch,
    dispatchedJobIds: batch.items.map((item) => item.jobId),
    attemptedIndices,
    skippedJobIds,
    deferredJobs: params.jobs.slice(consideredCount),
    acceptedCount,
    indeterminateCount,
    failedCount,
  };
}

export interface TriggerManualBatchResult {
  ok: boolean;
  error?: string;
  batch: ActiveBatch;
  accepted: number;
  indeterminate: number;
  failed: number;
  skipped: number;
  skippedJobIds: string[];
  unattempted: number;
  unattemptedJobIds: string[];
  /** Backward-compatible alias for `unattempted` (manual jobs are NOT queued for deferred auto-run). */
  deferred: number;
  deferredCount?: number;
}

export async function triggerManualBatch(params: {
  env: AppEnv;
  jobs: JobConfig[];
  source: "telegram" | "http";
  extraInputs?: Record<string, string>;
  nowMs?: number;
  subrequestLimit?: number;
}): Promise<TriggerManualBatchResult> {
  const invocationStartedAt = Date.now();
  const nowMs = params.nowMs ?? invocationStartedAt;
  const emptyBatch: ActiveBatch = {
    batchId: "none",
    source: params.source,
    label: "",
    createdAt: new Date(nowMs).toISOString(),
    items: [],
  };

  if (!params.env.GITHUB_PAT) {
    return {
      ok: false,
      error: "未配置 GITHUB_PAT Secret",
      batch: emptyBatch,
      accepted: 0,
      indeterminate: 0,
      failed: 0,
      skipped: 0,
      skippedJobIds: [],
      unattempted: 0,
      unattemptedJobIds: [],
      deferred: 0,
    };
  }

  const [kvOverrideAtStart, config] = await Promise.all([
    params.env.STATE_KV.get(DYNAMIC_JOBS_KV_KEY),
    loadHubConfig(params.env),
  ]);
  const adHocConfig: HubConfig | undefined =
    !kvOverrideAtStart && config.jobs.length === 0 && params.jobs.length > 0
      ? { ...config, jobs: params.jobs }
      : undefined;
  const effectiveInitialConfig = adHocConfig ?? config;
  const defaultTz = config.timezone || params.env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const label = `${formatLocalDateTime(nowMs, defaultTz)} 手动触发`;
  const budget = createSubrequestBudget(params.subrequestLimit ?? MAX_SUBREQUESTS_PER_INVOCATION);

  const dispatchRes = await dispatchJobsIntoBatch({
    env: params.env,
    pat: params.env.GITHUB_PAT,
    jobs: params.jobs,
    source: params.source,
    label,
    nowMs,
    clockOffsetMs: nowMs - invocationStartedAt,
    budget,
    extraInputs: params.extraInputs,
    adHocConfig,
  });
  const { batch, deferredJobs } = dispatchRes;

  if (batch.items.length > 0) {
    const state = await loadHubState(params.env);
    const baseline = snapshotSchedulerState(state);
    const deliveryConfig = await loadConfigForDispatchRevalidation(params.env, adHocConfig);
    let stateDirty = retireStaleItemsFromBatch(state, batch, deliveryConfig, nowMs);
    for (const item of batch.items) {
      if (item.status === "dispatch_failed") {
        const recordedAt = item.completedAt || item.dispatchedAt || new Date(nowMs).toISOString();
        if (recordDispatchFailureLatestRun(state, deliveryConfig, item, recordedAt, nowMs)) {
          stateDirty = true;
        }
      }
    }
    if (batch.items.length > 0 && batch.items.every(isItemSettled)) {
      const outcome = await tryDeliverSettledBatch({
        batch,
        config: deliveryConfig,
        env: params.env,
        nowMs,
        budget,
      });
      if (outcome === "deferred" || outcome === "partial") {
        state.activeBatches.push(batch);
        stateDirty = true;
      }
    } else if (batch.items.length > 0) {
      state.activeBatches.push(batch);
      stateDirty = true;
    }
    if (stateDirty) {
      await reconcileStateWithFreshConfigBeforeSave(
        params.env,
        effectiveInitialConfig,
        baseline,
        state,
        nowMs,
        adHocConfig,
      );
      await saveHubState(params.env, state, nowMs);
    }
  }

  const accepted = dispatchRes.acceptedCount;
  const indeterminate = dispatchRes.indeterminateCount;
  const failed = dispatchRes.failedCount;
  const { skippedJobIds } = dispatchRes;
  const unattemptedJobIds = deferredJobs.map((job) => job.id);
  const unattempted = unattemptedJobIds.length;
  const deferred = unattempted;

  return {
    ok: true,
    batch,
    accepted,
    indeterminate,
    failed,
    skipped: skippedJobIds.length,
    skippedJobIds,
    unattempted,
    unattemptedJobIds,
    deferred,
    ...(deferred > 0 ? { deferredCount: deferred } : {}),
  };
}

async function finalizeCompletedItem(params: {
  item: JobRunTrackerWithAttempt;
  runId: number;
  conclusion: GitHubRunConclusion;
  completedAt: string;
  runAttempt: number | undefined;
  pat: string;
  env: AppEnv;
  config: HubConfig;
  state: HubPersistedState;
  budget: SubrequestBudget;
  regexBudget: RegexStepBudget;
}): Promise<"completed" | "stale" | "retired"> {
  const { item, runId, conclusion, completedAt, runAttempt } = params;
  const claimTs = Number.isFinite(Date.parse(item.lastPolledAt ?? completedAt))
    ? Date.parse(item.lastPolledAt ?? completedAt)
    : Date.now();
  if (!(await isTrackerStillConfiguredFresh(params.env, item, params.config))) {
    recordSchedulerClaim(params.state, runId, claimTs);
    clearRerunMarkers(item);
    return "retired";
  }

  const configuredTail = Number(params.env.LOG_TAIL_LINES || 4);
  const digestLines =
    conclusion === "success" ? Math.min(Math.max(configuredTail, 3), 15) : 12;

  const logResult = invocationCanFetchLogs(params.budget)
    ? await fetchRunLogTailDetailed({
        pat: params.pat,
        repo: item.repo,
        runId,
        runAttempt,
        maxLines: digestLines,
        forDigest: true,
        extractRegex: item.extractRegex,
        budget: params.regexBudget,
        onSubrequest: () => spendSubrequests(params.budget, 1),
      })
    : undefined;

  // Re-check fresh config after log fetch so a concurrent deletion/retarget during log fetch
  // cannot restore `latestRuns` or emit a digest for a deleted job.
  if (!(await isTrackerStillConfiguredFresh(params.env, item, params.config))) {
    recordSchedulerClaim(params.state, runId, claimTs);
    clearRerunMarkers(item);
    return "retired";
  }

  if (
    logResult &&
    item.pendingCompletion &&
    (await discardStalePendingCompletion(params.env, params.state, item, runId))
  ) {
    return "stale";
  }

  const existingLatest = params.state.latestRuns[item.jobId] as LatestRunSummaryWithAttempt | undefined;

  item.status = "completed";
  item.conclusion = conclusion;
  item.completedAt = completedAt;
  clearRerunMarkers(item);

  const startMs = item.startedAt ? Date.parse(item.startedAt) : Date.parse(item.dispatchedAt);
  const endMs = Date.parse(item.completedAt);
  const durationSeconds =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
      ? (endMs - startMs) / 1000
      : undefined;

  const reusableSummary =
    isSameCompletedAttempt(
      existingLatest,
      { id: runId, status: "completed", conclusion, updated_at: completedAt },
      runAttempt,
    ) && existingLatest.summary
      ? existingLatest.summary
      : undefined;
  item.logSummary = logResult?.streamCapped
    ? logResult.log
      ? `${logResult.log}\n${LOG_STREAM_CAPPED_SUMMARY_NOTICE}`
      : LOG_STREAM_CAPPED_SUMMARY_NOTICE
    : logResult?.log || reusableSummary || "";
  const cacheableSummary =
    logResult && !logResult.failed && !logResult.streamCapped && !logResult.regexBudgetExhausted && logResult.log
      ? logResult.log
      : reusableSummary;
  const liveDigestObservedAt = earliestDigestObservation(params.state, runId);

  if (shouldUpdateLatestRun(existingLatest, item.completedAt, runId, runAttempt)) {
    if (
      existingLatest?.runSource === "scheduler" &&
      typeof existingLatest.runId === "number" &&
      Number.isSafeInteger(existingLatest.runId) &&
      existingLatest.runId !== runId
    ) {
      recordSchedulerClaim(params.state, existingLatest.runId, claimTs);
    }
    const latest: LatestRunSummaryWithAttempt = {
      jobId: item.jobId,
      generation: item.generation,
      runId,
      ...(runAttempt === undefined ? {} : { runAttempt }),
      status: "completed",
      conclusion: item.conclusion,
      finishedAt: item.completedAt,
      durationSeconds,
      htmlUrl: item.htmlUrl,
      summary: cacheableSummary,
      runSource: "scheduler",
      ...(liveDigestObservedAt ? { liveDigestObservedAt } : {}),
      repo: item.repo,
      workflow: item.workflow,
      ref: item.ref,
    };
    params.state.latestRuns[item.jobId] = latest;
  }
  recordSchedulerClaim(params.state, runId, claimTs);
  return "completed";
}

async function pollSingleItem(
  item: JobRunTrackerWithAttempt,
  batchCreatedAtMs: number,
  env: AppEnv,
  config: HubConfig,
  state: HubPersistedState,
  nowMs: number,
  budget: SubrequestBudget,
  regexBudget: RegexStepBudget,
  bypassMinAge = false,
): Promise<"unchanged" | "updated" | "retired"> {
  if (isItemSettled(item) || !env.GITHUB_PAT) {
    return "unchanged";
  }

  // Never poll, redeliver, retry, or write latestRuns for a deleted or replaced job identity.
  if (!isTrackerMatchingConfiguredJob(item, config)) {
    if (typeof item.runId === "number" && Number.isSafeInteger(item.runId)) {
      recordSchedulerClaim(state, item.runId, nowMs);
    }
    clearRerunMarkers(item);
    return "retired";
  }

  const pat = env.GITHUB_PAT;
  const nowIso = new Date(nowMs).toISOString();

  // Fast path: completion was already confirmed on a prior tick that lacked log-fetch budget.
  if (item.pendingCompletion && typeof item.runId === "number") {
    const { pendingCompletion: pending, runId } = item;
    if (await discardStalePendingCompletion(env, state, item, runId)) {
      if (!canSpendSubrequests(budget, 1)) return "updated";
      bypassMinAge = true;
    } else {
      if (invocationCanFetchLogs(budget) && !canSpendSubrequests(budget, LOG_TAIL_FETCH_COST)) {
        return "unchanged";
      }
      item.lastPolledAt = nowIso;
      const finalized = await finalizeCompletedItem({
        item,
        runId,
        conclusion: pending.conclusion,
        completedAt: pending.completedAt,
        runAttempt: parseRunAttempt(pending.runAttempt),
        pat,
        env,
        config,
        state,
        budget,
        regexBudget,
      });
      return finalized === "retired" ? "retired" : "updated";
    }
  }

  if (!canSpendSubrequests(budget, 1)) {
    return "unchanged";
  }

  const dispatchedMs = Date.parse(item.dispatchedAt);
  if (!bypassMinAge && Number.isFinite(dispatchedMs) && nowMs - dispatchedMs < MIN_AGE_BEFORE_POLL_MS) {
    return "unchanged";
  }

  item.lastPolledAt = nowIso;
  let run = null;

  if (!item.runId) {
    spendSubrequests(budget, 1);
    const lookup = await findMatchingWorkflowRun({
      pat,
      repo: item.repo,
      workflow: item.workflow,
      ref: item.ref,
      dispatchedAtIso: item.dispatchedAt,
      excludeRunIds: collectClaimedRunIds(state, nowMs, item),
    });

    if (lookup.kind === "found") {
      run = lookup.run;
      item.runId = run.id;
      recordSchedulerClaim(state, run.id, nowMs);
      item.htmlUrl = run.html_url;
      item.startedAt = run.run_started_at ?? run.created_at;
      item.status = "running";
    } else if (lookup.kind === "error") {
      // GitHub lookup failed (5xx / rate limit). We do NOT know whether the run exists,
      // so never re-dispatch here — just wait for the next tick, bounded by the job timeout.
      if (nowMs - batchCreatedAtMs >= item.timeoutMinutes * 60_000) {
        item.status = "timed_out";
        item.completedAt = nowIso;
        clearRerunMarkers(item);
        item.errorDetail = `查询 GitHub 运行记录持续失败（HTTP ${lookup.status}）且超过 ${item.timeoutMinutes} 分钟上限`;
      }
      return "updated";
    } else {
      const elapsedSinceDispatch = nowMs - dispatchedMs;
      if (elapsedSinceDispatch >= REDELIVER_AFTER_MS && item.redeliverCount < 1 && !item.redelivered) {
        if (!(await isTrackerStillConfiguredFresh(env, item, config))) {
          clearRerunMarkers(item);
          return "retired";
        }
        if (!canSpendSubrequests(budget, 1)) {
          return "updated";
        }
        spendSubrequests(budget, 1);
        item.redeliverCount += 1;
        const redeliver = await dispatchWorkflowDetailed({
          pat,
          repo: item.repo,
          workflow: item.workflow,
          ref: item.ref,
          inputs: item.inputs,
        });
        if (redeliver === "accepted") {
          item.dispatchedAt = nowIso;
          console.log(
            JSON.stringify({
              event: "missed_run_redelivered",
              jobId: item.jobId,
              repo: item.repo,
            }),
          );
        } else if (redeliver === "indeterminate") {
          // GitHub may have accepted the request. Keep the original lookup window.
          item.redelivered = true;
        } else {
          item.status = "dispatch_failed";
          item.completedAt = nowIso;
          clearRerunMarkers(item);
          item.errorDetail = redeliver.error;
          const freshConfigForFail = await loadHubConfig(env);
          recordDispatchFailureLatestRun(state, freshConfigForFail, item, nowIso, nowMs);
        }
        return "updated";
      }

      if (elapsedSinceDispatch >= MISSED_GIVE_UP_AFTER_MS) {
        if (!(await isTrackerStillConfiguredFresh(env, item, config))) {
          clearRerunMarkers(item);
          return "retired";
        }
        item.status = "missed";
        item.completedAt = nowIso;
        clearRerunMarkers(item);
        item.errorDetail = "触发后超 10 分钟 GitHub 未生成运行记录（已自动补发 1 次）";
        const existingMissed = state.latestRuns[item.jobId] as LatestRunSummaryWithAttempt | undefined;
        if (shouldUpdateLatestRun(existingMissed, item.completedAt)) {
          if (
            existingMissed?.runSource === "scheduler" &&
            typeof existingMissed.runId === "number" &&
            Number.isSafeInteger(existingMissed.runId)
          ) {
            recordSchedulerClaim(state, existingMissed.runId, nowMs);
          }
          const missedLatest: LatestRunSummaryWithAttempt = {
            jobId: item.jobId,
            generation: item.generation,
            status: "missed",
            conclusion: null,
            finishedAt: item.completedAt,
            summary: item.errorDetail,
            runSource: "scheduler",
            repo: item.repo,
            workflow: item.workflow,
            ref: item.ref,
          };
          state.latestRuns[item.jobId] = missedLatest;
        }
      }
      return "updated";
    }
  } else {
    spendSubrequests(budget, 1);
    run = await getWorkflowRun({
      pat,
      repo: item.repo,
      runId: item.runId,
    });
  }

  const batchTimedOut =
    Number.isFinite(batchCreatedAtMs) &&
    nowMs - batchCreatedAtMs >= item.timeoutMinutes * 60_000;
  const priorAttempt = parseRunAttempt(item.rerunFromAttempt);
  const runAttempt = run ? getRunAttempt(run) : undefined;
  const cachedAttempt = typeof item.runId === "number" ? highestCachedRunAttempt(state, item.runId) : 0;
  const highestObservedAttempt = Math.max(
    parseRunAttempt(item.highestObservedAttempt) ?? 0,
    cachedAttempt,
    priorAttempt ?? 0,
    runAttempt ?? 0,
  );
  if (highestObservedAttempt > 0) {
    item.highestObservedAttempt = highestObservedAttempt;
  }

  const rerunAtMs = item.rerunAt ? Date.parse(item.rerunAt) : dispatchedMs;
  const visibilityCapMs = Math.min(
    RERUN_VISIBILITY_TIMEOUT_MS,
    Math.max(MIN_AGE_BEFORE_POLL_MS, item.timeoutMinutes * 60_000),
  );
  const visibilityExpired = nowMs - rerunAtMs >= visibilityCapMs;
  const isPriorAttempt =
    priorAttempt !== undefined && runAttempt !== undefined && runAttempt <= priorAttempt;
  const isBelowObservedAttempt =
    runAttempt === undefined
      ? run?.status === "completed" && highestObservedAttempt > 0
      : runAttempt < highestObservedAttempt;
  const existingLatest = state.latestRuns[item.jobId];

  let isUnconfirmedRerunCompletion = false;
  if (
    run?.status === "completed" &&
    runAttempt === undefined &&
    (item.rerunAt !== undefined || priorAttempt !== undefined || item.retryCount > 0)
  ) {
    const updatedMs = Date.parse(run.updated_at);
    const completedMs = item.completedAt === undefined ? -Infinity : Date.parse(item.completedAt);
    isUnconfirmedRerunCompletion =
      highestObservedAttempt > 0 || !(updatedMs > rerunAtMs && updatedMs > completedMs);
  }

  if (
    !run ||
    isPriorAttempt ||
    isBelowObservedAttempt ||
    isUnconfirmedRerunCompletion ||
    shouldKeepCachedAttempt(existingLatest, run, runAttempt)
  ) {
    const rerunVisibilityTimedOut =
      visibilityExpired &&
      (isUnconfirmedRerunCompletion ||
        ((isPriorAttempt || (!run && item.rerunAt !== undefined)) &&
          (priorAttempt === undefined || highestObservedAttempt <= priorAttempt)));
    if (batchTimedOut || rerunVisibilityTimedOut) {
      item.status = "timed_out";
      item.completedAt = nowIso;
      clearRerunMarkers(item);
      item.errorDetail = rerunVisibilityTimedOut
        ? "重跑后未在等待期内发现新运行尝试"
        : `查询运行状态失败且超过 ${item.timeoutMinutes} 分钟上限`;
    }
    return "updated";
  }

  item.htmlUrl = run.html_url;
  item.startedAt = run.run_started_at ?? run.created_at;

  if (run.status !== "completed") {
    item.status = "running";
    if (batchTimedOut) {
      if (!(await isTrackerStillConfiguredFresh(env, item, config))) {
        recordSchedulerClaim(state, run.id, nowMs);
        clearRerunMarkers(item);
        return "retired";
      }
      item.status = "timed_out";
      item.completedAt = nowIso;
      clearRerunMarkers(item);
      item.errorDetail = `运行超过 ${item.timeoutMinutes} 分钟仍未结束`;
      const existingTimedOut = state.latestRuns[item.jobId] as LatestRunSummaryWithAttempt | undefined;
      if (shouldUpdateLatestRun(existingTimedOut, item.completedAt, run.id, runAttempt)) {
        if (
          existingTimedOut?.runSource === "scheduler" &&
          typeof existingTimedOut.runId === "number" &&
          Number.isSafeInteger(existingTimedOut.runId) &&
          existingTimedOut.runId !== run.id
        ) {
          recordSchedulerClaim(state, existingTimedOut.runId, nowMs);
        }
        const latest: LatestRunSummaryWithAttempt = {
          jobId: item.jobId,
          generation: item.generation,
          runId: run.id,
          ...(runAttempt === undefined ? {} : { runAttempt }),
          status: "timed_out",
          conclusion: null,
          finishedAt: item.completedAt,
          htmlUrl: item.htmlUrl,
          summary: item.errorDetail,
          runSource: "scheduler",
          repo: item.repo,
          workflow: item.workflow,
          ref: item.ref,
        };
        state.latestRuns[item.jobId] = latest;
      }
    }
    return "updated";
  }

  const isRetriableFailure =
    run.conclusion === "failure" || run.conclusion === "timed_out";

  // Use timestamps for numbered completions whose previous attempt was unnumbered.
  let isStaleCompletedSnapshot = false;
  if (
    item.retryCount > 0 &&
    priorAttempt === undefined &&
    runAttempt !== undefined &&
    isRetriableFailure &&
    Number.isFinite(rerunAtMs)
  ) {
    const runUpdatedMs = Date.parse(run.updated_at);
    isStaleCompletedSnapshot = item.completedAt
      ? runUpdatedMs === Date.parse(item.completedAt)
      : runUpdatedMs <= rerunAtMs;

    if (isStaleCompletedSnapshot && !visibilityExpired && !batchTimedOut) {
      item.status = "running";
      return "updated";
    }
  }

  if (
    isRetriableFailure &&
    item.retryCount < item.maxRetries &&
    !batchTimedOut &&
    !isStaleCompletedSnapshot
  ) {
    if (!(await isTrackerStillConfiguredFresh(env, item, config))) {
      recordSchedulerClaim(state, run.id, nowMs);
      clearRerunMarkers(item);
      return "retired";
    }
    if (!canSpendSubrequests(budget, 1)) {
      return "updated";
    }
    spendSubrequests(budget, 1);
    const rerunOutcome = await rerunFailedJobsDetailed({
      pat,
      repo: item.repo,
      runId: run.id,
    });
    if (rerunOutcome !== "rejected") {
      item.retryCount += 1;
      item.status = "running";
      item.conclusion = null;
      item.rerunAt = nowIso;
      item.dispatchedAt = item.rerunAt;
      item.completedAt = run.updated_at;
      delete item.pendingCompletion;
      if (runAttempt === undefined) {
        delete item.rerunFromAttempt;
      } else {
        item.rerunFromAttempt = runAttempt;
      }
      console.log(
        JSON.stringify({
          event: "failed_job_auto_retried",
          jobId: item.jobId,
          runId: run.id,
          retryCount: item.retryCount,
          rerunOutcome,
        }),
      );
      return "updated";
    }
  }

  if (invocationCanFetchLogs(budget) && !canSpendSubrequests(budget, LOG_TAIL_FETCH_COST)) {
    if (!(await isTrackerStillConfiguredFresh(env, item, config))) {
      recordSchedulerClaim(state, run.id, nowMs);
      clearRerunMarkers(item);
      return "retired";
    }
    // Persist confirmed completion so the next tick fetches logs directly without re-polling run status.
    item.pendingCompletion = {
      conclusion: run.conclusion,
      completedAt: run.updated_at,
      ...(runAttempt === undefined ? {} : { runAttempt }),
    };
    return "updated";
  }

  const finalized = await finalizeCompletedItem({
    item,
    runId: run.id,
    conclusion: run.conclusion,
    completedAt: run.updated_at,
    runAttempt,
    pat,
    env,
    config,
    state,
    budget,
    regexBudget,
  });
  return finalized === "retired" ? "retired" : "updated";
}

function parseTimestampOrNegInf(iso: string | undefined): number {
  if (!iso) return -Infinity;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : -Infinity;
}

function isItemEligibleForPoll(
  item: JobRunTrackerWithAttempt,
  nowMs: number,
  bypassMinAge: boolean,
  polledItems: ReadonlySet<JobRunTrackerWithAttempt>,
): boolean {
  if (isItemSettled(item) || polledItems.has(item)) {
    return false;
  }
  if (item.pendingCompletion && typeof item.runId === "number") {
    return true;
  }
  if (bypassMinAge) {
    return true;
  }
  const dispatchedMs = Date.parse(item.dispatchedAt);
  return !Number.isFinite(dispatchedMs) || nowMs - dispatchedMs >= MIN_AGE_BEFORE_POLL_MS;
}

function canPollItemWithBudget(
  item: JobRunTrackerWithAttempt,
  state: HubPersistedState,
  budget: SubrequestBudget,
): boolean {
  if (
    item.pendingCompletion &&
    typeof item.runId === "number" &&
    !isPendingCompletionStale(item, state)
  ) {
    return !invocationCanFetchLogs(budget) || canSpendSubrequests(budget, LOG_TAIL_FETCH_COST);
  }
  return canSpendSubrequests(budget, 1);
}

function recordBatchClaims(state: HubPersistedState, batch: ActiveBatch, nowMs: number): void {
  for (const item of batch.items) {
    if (typeof item.runId === "number") recordSchedulerClaim(state, item.runId, nowMs);
  }
}

function hasOlderUnclaimedTracker(
  candidate: JobRunTrackerWithAttempt,
  candidateOrder: number,
  batches: readonly ActiveBatchInternal[],
  itemOrderMap: ReadonlyMap<JobRunTrackerWithAttempt, number>,
): boolean {
  if (candidate.status !== "dispatched" || typeof candidate.runId === "number") {
    return false;
  }
  const targetKey = jobTargetTupleKey(candidate);
  const candidateDispatchedMs = Date.parse(candidate.dispatchedAt);
  const candMs = Number.isFinite(candidateDispatchedMs) ? candidateDispatchedMs : Infinity;

  for (const batch of batches) {
    for (const other of batch.items) {
      if (other === candidate) continue;
      if (other.status !== "dispatched" || typeof other.runId === "number") continue;
      if (jobTargetTupleKey(other) !== targetKey) continue;
      const otherDispatchedMs = Date.parse(other.dispatchedAt);
      const othMs = Number.isFinite(otherDispatchedMs) ? otherDispatchedMs : Infinity;
      const otherOrder = itemOrderMap.get(other) ?? Infinity;
      if (othMs < candMs || (othMs === candMs && otherOrder < candidateOrder)) {
        return true;
      }
    }
  }
  return false;
}

async function deliverOneSettledBatch(params: {
  state: HubPersistedState;
  config: HubConfig;
  env: AppEnv;
  nowMs: number;
  budget: SubrequestBudget;
  attemptedDeliveries: Set<string>;
}): Promise<{
  status: "progressed" | "partial" | "failed" | "budget_exhausted" | "empty";
  completedBatches: number;
  changed: boolean;
}> {
  let changed = false;
  const batches = params.state.activeBatches as ActiveBatchInternal[];
  const nonEmpty = batches.filter((b) => b.items.length > 0);
  if (nonEmpty.length !== batches.length) {
    params.state.activeBatches = nonEmpty;
    changed = true;
  }

  const activeBatches = params.state.activeBatches as ActiveBatchInternal[];
  const targetIdx = activeBatches.findIndex(
    (batch) =>
      batch.items.length > 0 &&
      batch.items.every(isItemSettled) &&
      !params.attemptedDeliveries.has(batch.batchId),
  );
  if (targetIdx === -1) {
    return { status: "empty", completedBatches: 0, changed };
  }

  const batch = activeBatches[targetIdx]!;
  const freshConfig = await loadHubConfig(params.env);
  if (retireStaleItemsFromBatch(params.state, batch, freshConfig, params.nowMs)) {
    changed = true;
    if (batch.items.length === 0) {
      activeBatches.splice(targetIdx, 1);
      return { status: "progressed", completedBatches: 0, changed: true };
    }
  }
  const prevAttempts = batch.notifyAttempts ?? 0;
  const outcome = await tryDeliverSettledBatch({
    batch,
    config: freshConfig,
    env: params.env,
    nowMs: params.nowMs,
    budget: params.budget,
    attemptedDeliveries: params.attemptedDeliveries,
  });

  if (outcome === "delivered" || outcome === "dropped") {
    activeBatches.splice(targetIdx, 1);
    recordBatchClaims(params.state, batch, params.nowMs);
    return {
      status: "progressed",
      completedBatches: outcome === "delivered" ? 1 : 0,
      changed: true,
    };
  }
  if (outcome === "partial") {
    return { status: "partial", completedBatches: 0, changed: true };
  }
  if ((batch.notifyAttempts ?? 0) !== prevAttempts) {
    return { status: "failed", completedBatches: 0, changed: true };
  }
  return { status: "budget_exhausted", completedBatches: 0, changed };
}

async function deliverSettledBatches(params: {
  state: HubPersistedState;
  config: HubConfig;
  env: AppEnv;
  nowMs: number;
  budget: SubrequestBudget;
  attemptedDeliveries?: Set<string>;
}): Promise<{ completedBatches: number; changed: boolean }> {
  const attemptedDeliveries = params.attemptedDeliveries ?? new Set<string>();
  let completedBatches = 0;
  let changed = false;

  while (true) {
    const res = await deliverOneSettledBatch({
      state: params.state,
      config: params.config,
      env: params.env,
      nowMs: params.nowMs,
      budget: params.budget,
      attemptedDeliveries,
    });
    completedBatches += res.completedBatches;
    if (res.changed) changed = true;
    if (res.status === "empty" || res.status === "budget_exhausted" || res.status === "partial") {
      break;
    }
  }

  return { completedBatches, changed };
}

async function pollActiveBatchesRoundRobin(params: {
  state: HubPersistedState;
  config: HubConfig;
  env: AppEnv;
  nowMs: number;
  budget: SubrequestBudget;
  regexBudget: RegexStepBudget;
  polledItems: Set<JobRunTrackerWithAttempt>;
  attemptedDeliveries?: Set<string>;
  bypassMinAge?: boolean;
}): Promise<{ completedBatches: number; changed: boolean }> {
  const bypassMinAge = params.bypassMinAge ?? false;
  const batches = params.state.activeBatches as ActiveBatchInternal[];
  if (batches.length === 0 || !params.env.GITHUB_PAT) {
    return { completedBatches: 0, changed: false };
  }

  // Deterministic sequence index across all active batch items for tie-breaking same-target dispatches.
  const itemOrderMap = new Map<JobRunTrackerWithAttempt, number>();
  let seq = 0;
  for (const batch of batches) {
    for (const item of batch.items) {
      itemOrderMap.set(item, seq++);
    }
  }

  interface BatchQueue {
    batch: ActiveBatchInternal;
    index: number;
    createdAtMs: number;
    hasPendingCompletion: boolean;
    lastPolledMs: number;
    items: JobRunTrackerWithAttempt[];
    cursor: number;
    removed: boolean;
  }

  const queues: BatchQueue[] = batches
    .map((batch, index) => {
      const eligible = batch.items
        .map((item, itemIdx) => ({ item, itemIdx }))
        .filter(({ item }) =>
          isItemEligibleForPoll(item, params.nowMs, bypassMinAge, params.polledItems),
        )
        .sort((a, b) => {
          const aPending = a.item.pendingCompletion && !isPendingCompletionStale(a.item, params.state) ? 0 : 1;
          const bPending = b.item.pendingCompletion && !isPendingCompletionStale(b.item, params.state) ? 0 : 1;
          if (aPending !== bPending) return aPending - bPending;
          const aPolled = parseTimestampOrNegInf(a.item.lastPolledAt);
          const bPolled = parseTimestampOrNegInf(b.item.lastPolledAt);
          if (aPolled !== bPolled) return aPolled - bPolled;
          return a.itemIdx - b.itemIdx;
        })
        .map(({ item }) => item);

      return {
        batch,
        index,
        createdAtMs: Date.parse(batch.createdAt),
        hasPendingCompletion: eligible.some(
          (it) => Boolean(it.pendingCompletion) && !isPendingCompletionStale(it, params.state),
        ),
        lastPolledMs: parseTimestampOrNegInf(batch.lastPolledAt),
        items: eligible,
        cursor: 0,
        removed: false,
      };
    })
    .filter((q) => q.items.length > 0)
    .sort((a, b) => {
      if (a.hasPendingCompletion !== b.hasPendingCompletion) {
        return a.hasPendingCompletion ? -1 : 1;
      }
      if (a.lastPolledMs !== b.lastPolledMs) {
        return a.lastPolledMs - b.lastPolledMs;
      }
      const aCreated = Number.isFinite(a.createdAtMs) ? a.createdAtMs : Infinity;
      const bCreated = Number.isFinite(b.createdAtMs) ? b.createdAtMs : Infinity;
      if (aCreated !== bCreated) {
        return aCreated - bCreated;
      }
      return a.index - b.index;
    });

  let completedBatches = 0;
  let changed = false;
  const removedBatches = new Set<ActiveBatchInternal>();
  const nowIso = new Date(params.nowMs).toISOString();

  let madeProgress = true;
  while (madeProgress) {
    madeProgress = false;

    for (const queue of queues) {
      if (queue.removed || queue.cursor >= queue.items.length) {
        continue;
      }

      let pickedIdx = -1;
      for (let idx = queue.cursor; idx < queue.items.length; idx++) {
        const candidate = queue.items[idx]!;
        if (!canPollItemWithBudget(candidate, params.state, params.budget)) {
          continue;
        }
        // Preserve strict dispatchedAt order for unclaimed trackers on the same repo#workflow#ref.
        if (
          hasOlderUnclaimedTracker(
            candidate,
            itemOrderMap.get(candidate) ?? Infinity,
            batches,
            itemOrderMap,
          )
        ) {
          continue;
        }
        pickedIdx = idx;
        break;
      }
      if (pickedIdx === -1) {
        continue;
      }

      if (pickedIdx !== queue.cursor) {
        const tmp = queue.items[queue.cursor]!;
        queue.items[queue.cursor] = queue.items[pickedIdx]!;
        queue.items[pickedIdx] = tmp;
      }
      const item = queue.items[queue.cursor]!;
      queue.cursor += 1;

      const pollOutcome = await pollSingleItem(
        item,
        queue.createdAtMs,
        params.env,
        params.config,
        params.state,
        params.nowMs,
        params.budget,
        params.regexBudget,
        bypassMinAge,
      );
      if (pollOutcome === "retired") {
        queue.batch.items = queue.batch.items.filter((entry) => entry !== item);
        delete queue.batch.pendingDigestChunks;
        changed = true;
        madeProgress = true;
        if (queue.batch.items.length === 0) {
          queue.removed = true;
          removedBatches.add(queue.batch);
          continue;
        }
      } else if (pollOutcome === "updated") {
        params.polledItems.add(item);
        queue.batch.lastPolledAt = nowIso;
        changed = true;
        madeProgress = true;
      }

      if (queue.batch.items.length > 0 && queue.batch.items.every(isItemSettled)) {
        const freshConfig = await loadHubConfig(params.env);
        if (retireStaleItemsFromBatch(params.state, queue.batch, freshConfig, params.nowMs)) {
          changed = true;
          if (queue.batch.items.length === 0) {
            queue.removed = true;
            removedBatches.add(queue.batch);
            continue;
          }
        }
        const prevAttempts = queue.batch.notifyAttempts ?? 0;
        const outcome = await tryDeliverSettledBatch({
          batch: queue.batch,
          config: freshConfig,
          env: params.env,
          nowMs: params.nowMs,
          budget: params.budget,
          attemptedDeliveries: params.attemptedDeliveries,
        });
        if (outcome === "delivered" || outcome === "dropped") {
          if (outcome === "delivered") completedBatches += 1;
          recordBatchClaims(params.state, queue.batch, params.nowMs);
          queue.removed = true;
          removedBatches.add(queue.batch);
          changed = true;
        } else if (outcome === "partial" || (queue.batch.notifyAttempts ?? 0) !== prevAttempts) {
          changed = true;
        }
      }
    }
  }

  if (removedBatches.size > 0) {
    params.state.activeBatches = batches.filter((b) => !removedBatches.has(b));
  }

  return { completedBatches, changed };
}

/**
 * Immediately polls any active batches when the user clicks `[🔄 刷新同步]`
 * in Telegram or Web UI so manual triggers settle without waiting for the 5-min cron.
 */
export async function syncActiveBatchesNow(
  env: AppEnv,
  nowMs = Date.now(),
  options?: { subrequestLimit?: number },
): Promise<{ completedBatches: number; activeRemaining: number }> {
  const state = await loadHubState(env);
  if (state.activeBatches.length === 0 || !env.GITHUB_PAT) {
    return { completedBatches: 0, activeRemaining: state.activeBatches.length };
  }

  const config = await loadHubConfig(env);
  const baseline = snapshotSchedulerState(state);
  const retiredChanged = retireStaleActiveBatchItems(state, config, nowMs);
  const budget = createSubrequestBudget(options?.subrequestLimit ?? MAX_SUBREQUESTS_PER_INVOCATION);
  const regexBudget = createRegexStepBudget(INVOCATION_REGEX_STEP_LIMIT);
  const polledItems = new Set<JobRunTrackerWithAttempt>();
  const attemptedDeliveries = new Set<string>();

  const pendingDelivery = await deliverSettledBatches({
    state,
    config,
    env,
    nowMs,
    budget,
    attemptedDeliveries,
  });

  const pollRes = await pollActiveBatchesRoundRobin({
    state,
    config,
    env,
    nowMs,
    budget,
    regexBudget,
    polledItems,
    attemptedDeliveries,
    bypassMinAge: true,
  });

  if (retiredChanged || pendingDelivery.changed || pollRes.changed) {
    await reconcileStateWithFreshConfigBeforeSave(env, config, baseline, state, nowMs);
    await saveHubState(env, state, nowMs);
  }
  return {
    completedBatches: pendingDelivery.completedBatches + pollRes.completedBatches,
    activeRemaining: state.activeBatches.length,
  };
}

/**
 * Builds an on-demand N-in-1 Consolidated Digest across all enabled jobs using
 * their latest GitHub Actions runs (caching extracted log summaries in `hub:state`).
 */
export async function generateLiveDigestHtml(
  env: AppEnv,
  nowMs = Date.now(),
  forceRefreshLogs = false,
  options?: { subrequestLimit?: number },
): Promise<string> {
  const config = await loadHubConfig(env);
  const state = await loadHubState(env);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";

  if (!env.GITHUB_PAT) {
    return "❌ 未配置 <code>GITHUB_PAT</code> Secret，无法拉取实时战报。";
  }

  const enabledJobs = config.jobs.filter((j) => j.enabled !== false && !config.pendingCleanupJobIds?.includes(j.id));
  const items: JobRunTracker[] = [];
  const updates = new Map<string, LatestRunSummaryWithAttempt & { runId: number }>();
  const observations: Record<string, number> = {};
  let statusSkipped = 0;
  let uncachedStatusSkipped = 0;
  let statusFailed = 0;
  let logsSkipped = 0;
  const budget = createSubrequestBudget(options?.subrequestLimit ?? MAX_SUBREQUESTS_PER_INVOCATION);
  const regexBudget = createRegexStepBudget(INVOCATION_REGEX_STEP_LIMIT);
  const configuredTail = Math.min(Math.max(Number(env.LOG_TAIL_LINES || 4), 3), 12);
  const schedulerClaimedIds = collectSchedulerClaimedRunIds(state, nowMs);

  for (const job of enabledJobs) {
    const previous = state.latestRuns[job.id] as LatestRunSummaryWithAttempt | undefined;
    const cached = isLatestRunMatchingConfiguredJob(previous, job) ? previous : undefined;
    const jobRef = job.ref || "main";
    let run: GitHubWorkflowRun | null = null;
    let observedAt: string | undefined;

    if (canSpendSubrequests(budget, 1)) {
      spendSubrequests(budget, 1);
      const latestRun = await getLatestWorkflowRun({
        pat: env.GITHUB_PAT,
        repo: job.repo,
        workflow: job.workflow,
        branch: jobRef,
      });
      if (latestRun && (!latestRun.head_branch || latestRun.head_branch === jobRef)) {
        const observedMs = Date.now();
        observedAt = new Date(observedMs).toISOString();
        if (Number.isSafeInteger(latestRun.id)) {
          const key = `${RUN_OBSERVATION_PREFIX}${latestRun.id}`;
          observations[key] = Math.min(observations[key] ?? Infinity, observedMs);
        }
        if (!shouldKeepCachedAttempt(cached, latestRun, getRunAttempt(latestRun))) {
          run = latestRun;
        }
      }
      if (!run) statusFailed += 1;
    } else {
      statusSkipped += 1;
      if (!cached) {
        uncachedStatusSkipped += 1;
      }
    }

    const runAttempt = run ? getRunAttempt(run) : undefined;
    if (run) {
      const sameAttemptCached = isSameCompletedAttempt(cached, run, runAttempt) ? cached : undefined;
      const existingCleanSummary =
        sameAttemptCached &&
        typeof sameAttemptCached.summary === "string" &&
        sameAttemptCached.summary.length > 0
          ? sameAttemptCached.summary
          : undefined;
      const canReuseCachedSummary = !forceRefreshLogs && Boolean(existingCleanSummary);

      let renderedSummary = existingCleanSummary ?? "";
      let persistedSummary: string | undefined = existingCleanSummary;

      if (!canReuseCachedSummary && run.status === "completed") {
        if (canSpendSubrequests(budget, LOG_TAIL_FETCH_COST)) {
          const logResult = await fetchRunLogTailDetailed({
            pat: env.GITHUB_PAT,
            repo: job.repo,
            runId: run.id,
            runAttempt,
            maxLines: run.conclusion === "success" ? configuredTail : 10,
            forDigest: true,
            extractRegex: job.extractRegex,
            budget: regexBudget,
            onSubrequest: () => spendSubrequests(budget, 1),
          });

          if (!logResult.failed && !logResult.streamCapped) {
            if (logResult.log.length > 0) {
              renderedSummary = logResult.log;
              if (!logResult.regexBudgetExhausted) {
                persistedSummary = logResult.log;
              }
            } else {
              renderedSummary = existingCleanSummary ?? "";
              persistedSummary = existingCleanSummary;
            }
          } else if (logResult.streamCapped) {
            renderedSummary = logResult.log
              ? `${logResult.log}\n${LOG_STREAM_CAPPED_SUMMARY_NOTICE}`
              : existingCleanSummary
                ? `${existingCleanSummary}\n${LOG_STREAM_CAPPED_SUMMARY_NOTICE}`
                : LOG_STREAM_CAPPED_SUMMARY_NOTICE;
            persistedSummary = existingCleanSummary;
          } else {
            renderedSummary = existingCleanSummary ?? "";
            persistedSummary = existingCleanSummary;
          }
        } else {
          logsSkipped += 1;
        }
      }

      if (run.status === "completed") {
        const t0 = Date.parse(run.run_started_at ?? run.created_at);
        const t1 = Date.parse(run.updated_at);
        const durationSeconds =
          Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0
            ? (t1 - t0) / 1000
            : undefined;
        // Preserve scheduler-claimed provenance across live-digest refreshes (never downgrade it).
        const runSource: LatestRunProvenance =
          schedulerClaimedIds.has(run.id) ||
          (cached?.runId === run.id && cached.runSource === "scheduler")
            ? "scheduler"
            : "live_digest";
        const preservedObservedAt = earliestDigestObservation(state, run.id, observedAt);
        const nextLatest: LatestRunSummaryWithAttempt & { runId: number } = {
          jobId: job.id,
          generation: job.generation,
          runId: run.id,
          ...(runAttempt === undefined ? {} : { runAttempt }),
          status: "completed",
          conclusion: run.conclusion,
          finishedAt: run.updated_at,
          durationSeconds,
          htmlUrl: run.html_url,
          summary: persistedSummary,
          runSource,
          ...(preservedObservedAt ? { liveDigestObservedAt: preservedObservedAt } : {}),
          repo: job.repo,
          workflow: job.workflow,
          ref: jobRef,
          runCreatedAt: run.created_at,
        };
        const changed =
          !sameAttemptCached ||
          sameAttemptCached.finishedAt !== nextLatest.finishedAt ||
          sameAttemptCached.summary !== nextLatest.summary ||
          sameAttemptCached.durationSeconds !== nextLatest.durationSeconds ||
          sameAttemptCached.htmlUrl !== nextLatest.htmlUrl ||
          sameAttemptCached.runSource !== nextLatest.runSource ||
          sameAttemptCached.liveDigestObservedAt !== nextLatest.liveDigestObservedAt;
        if (changed) updates.set(job.id, nextLatest);
      }

      items.push({
        jobId: job.id,
        jobName: job.name,
        repo: job.repo,
        workflow: job.workflow,
        ref: job.ref || "main",
        dispatchedAt: run.created_at,
        startedAt: run.run_started_at ?? run.created_at,
        completedAt: run.status === "completed" ? run.updated_at : undefined,
        status: run.status === "completed" ? "completed" : "running",
        conclusion: run.conclusion,
        runId: run.id,
        htmlUrl: run.html_url,
        redeliverCount: 0,
        retryCount: 0,
        maxRetries: job.maxRetries ?? 1,
        timeoutMinutes: job.timeoutMinutes ?? 75,
        logSummary: renderedSummary,
      });
    } else if (cached) {
      const finishedMs = Date.parse(cached.finishedAt);
      const hasValidFinished = Number.isFinite(finishedMs);
      const validDurationMs =
        typeof cached.durationSeconds === "number" &&
        Number.isFinite(cached.durationSeconds) &&
        cached.durationSeconds >= 0 &&
        cached.durationSeconds <= 365 * 86_400
          ? cached.durationSeconds * 1000
          : undefined;
      const rawStartMs =
        hasValidFinished && validDurationMs !== undefined
          ? finishedMs - validDurationMs
          : finishedMs;
      const safeStartedAt =
        hasValidFinished && Number.isFinite(rawStartMs) && Math.abs(rawStartMs) <= 8.64e15
          ? new Date(rawStartMs).toISOString()
          : undefined;
      const safeFinishedAt = hasValidFinished
        ? new Date(finishedMs).toISOString()
        : new Date(nowMs).toISOString();

      items.push({
        jobId: job.id,
        jobName: job.name,
        repo: job.repo,
        workflow: job.workflow,
        ref: job.ref || "main",
        dispatchedAt: safeStartedAt ?? safeFinishedAt,
        startedAt: safeStartedAt,
        completedAt: hasValidFinished ? safeFinishedAt : undefined,
        status: cached.status,
        conclusion: cached.conclusion,
        runId: cached.runId,
        htmlUrl: cached.htmlUrl,
        redeliverCount: 0,
        retryCount: 0,
        maxRetries: 1,
        timeoutMinutes: 75,
        logSummary: cached.summary,
      });
    }
  }

  if (updates.size > 0 || Object.keys(observations).length > 0) {
    // A dispatch, poll, or job deletion/retarget can commit while the GitHub lookups are in flight.
    const [current, freshConfig] = await Promise.all([loadHubState(env), loadHubConfig(env)]);
    const freshById = configuredJobsById(freshConfig);
    const claimedIds = collectSchedulerClaimedRunIds(current, nowMs);
    let changed = mergeRunObservations(current, observations);
    for (const [jobId, latest] of updates) {
      const freshJob = freshById.get(jobId);
      if (!isLatestRunMatchingConfiguredJob(latest, freshJob)) continue;
      const previous = current.latestRuns[jobId] as LatestRunSummaryWithAttempt | undefined;
      const cached = isLatestRunMatchingConfiguredJob(previous, freshJob) ? previous : undefined;
      const cachedAttempt = parseRunAttempt(cached?.runAttempt) ?? 0;
      const nextAttempt = latest.runAttempt ?? 0;
      if (cached?.runId === latest.runId && cachedAttempt > nextAttempt) continue;
      if (
        cached &&
        Date.parse(cached.finishedAt) > Date.parse(latest.finishedAt) &&
        (cached.runId !== latest.runId || cachedAttempt === nextAttempt)
      ) {
        continue;
      }

      if (cached?.runSource === "scheduler" && typeof cached.runId === "number") {
        recordSchedulerClaim(current, cached.runId, nowMs);
      }
      if (claimedIds.has(latest.runId)) latest.runSource = "scheduler";
      latest.liveDigestObservedAt = earliestDigestObservation(
        current,
        latest.runId,
        latest.liveDigestObservedAt,
      );
      if (
        latest.summary === undefined &&
        cached?.runId === latest.runId &&
        cached.runAttempt === latest.runAttempt &&
        cached.finishedAt === latest.finishedAt &&
        cached.conclusion === latest.conclusion
      ) {
        latest.summary = cached.summary;
      }
      current.latestRuns[jobId] = latest;
      changed = true;
    }
    if (changed) await saveHubState(env, current, nowMs);
  }

  const syntheticBatch: ActiveBatch = {
    batchId: `snapshot-${nowMs}`,
    source: "telegram",
    label: `${formatLocalDateTime(nowMs, defaultTz)} 实时快照`,
    createdAt: new Date(nowMs).toISOString(),
    items,
  };

  let digestHtml = formatBatchDigestHtml(syntheticBatch, config, env, nowMs);
  if (statusSkipped > 0 && logsSkipped > 0) {
    digestHtml += `\n\n⚠️ <b>提示：受单次请求子请求配额限制，${statusSkipped} 项任务未能实时刷新状态${
      uncachedStatusSkipped > 0
        ? "（有缓存任务展示历史快照，无缓存任务暂未列出）"
        : "（当前展示历史快照）"
    }，另有 ${logsSkipped} 项已刷新状态的任务未能拉取最新日志摘要。</b>`;
  } else if (statusSkipped > 0) {
    digestHtml += `\n\n⚠️ <b>提示：受单次请求子请求配额限制，部分任务未能实时刷新状态，${
      uncachedStatusSkipped > 0
        ? "有缓存任务展示历史快照，无缓存任务暂未列出"
        : "当前展示历史快照"
    }。</b>`;
  } else if (logsSkipped > 0) {
    const statusMessage = statusFailed === 0 ? "所有任务状态已实时刷新，但有 " : "有 ";
    digestHtml += `\n\n⚠️ <b>提示：受单次请求子请求配额限制，${statusMessage}${logsSkipped} 项任务未能拉取最新日志摘要。</b>`;
  }
  if (statusFailed > 0) {
    digestHtml += `\n\n⚠️ <b>提示：${statusFailed} 项任务未获取到匹配的最新运行状态。有缓存时展示历史快照。</b>`;
  }
  return digestHtml;
}

interface KeepAliveTarget {
  name: string;
  repo: string;
  workflow: string;
}

export interface KeepAliveSweepResult {
  checkedCount: number;
  totalTargets: number;
  remainingCount: number;
  failedCount: number;
  rescued: KeepAliveRescuedEntry[];
}

function keepAliveTargetKey(repo: string, workflow: string): string {
  return `${repo.toLowerCase()}#${workflow}`;
}

function configuredKeepAliveEnabled(config: HubConfig): boolean | undefined {
  return (config as HubConfig & { keepAlive?: { enabled?: boolean } }).keepAlive?.enabled;
}

function collectKeepAliveTargets(config: HubConfig): KeepAliveTarget[] {
  if (configuredKeepAliveEnabled(config) === false) return [];
  const seenKeys = new Set<string>();
  const targets: KeepAliveTarget[] = [];
  for (const job of config.jobs) {
    if (job.enabled === false || job.keepAlive === false) continue;
    const key = keepAliveTargetKey(job.repo, job.workflow);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    targets.push({ name: job.name, repo: job.repo, workflow: job.workflow });
  }
  return targets;
}

function formatKeepAliveRescuedHtml(rescued: KeepAliveRescuedEntry[]): string {
  return `🛡️ <b>60 天防休眠保活通知</b>\n已自动重新激活以下因仓库无提交而被 GitHub 停用的工作流：\n${rescued
    .map((r) => `• <code>${escapeHtml(`${r.name} (${r.repo})`)}</code>`)
    .join("\n")}`;
}

async function loadKeepAliveMeta(env: AppEnv): Promise<KeepAliveMeta> {
  const empty: KeepAliveMeta = {
    lastChecked: {},
    sweepStateSaved: false,
    pendingRescuedNotices: [],
    deferredDispatches: [],
    keepAliveDeferredTicks: 0,
    tightTurn: 0,
    deliveryTurn: 0,
  };
  const raw = await env.STATE_KV.get<
    Partial<KeepAliveMeta> & {
      pendingRescued?: unknown;
      pendingRescuedAttempts?: unknown;
      deferredOverflow?: Array<[string, number, string?, string?, string?, number?]>;
    }
  >(KEEPALIVE_META_KV_KEY, "json");
  if (!raw || typeof raw !== "object") {
    return empty;
  }

  const lastChecked: Record<string, number> = {};
  if (raw.lastChecked && typeof raw.lastChecked === "object") {
    for (const [key, ts] of Object.entries(raw.lastChecked)) {
      if (typeof ts === "number" && Number.isFinite(ts) && ts >= 0) {
        lastChecked[key] = ts;
      }
    }
  }

  const pendingRescuedNotices: KeepAliveNoticeOutboxItem[] = [];
  if (Array.isArray(raw.pendingRescuedNotices)) {
    for (const entry of raw.pendingRescuedNotices) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.id === "string" &&
        entry.id.length > 0 &&
        Array.isArray(entry.chunks)
      ) {
        const chunks = entry.chunks.filter((c): c is string => typeof c === "string" && c.length > 0);
        const attempts =
          typeof entry.attempts === "number" && Number.isFinite(entry.attempts) && entry.attempts >= 0
            ? Math.floor(entry.attempts)
            : 0;
        if (chunks.length > 0) {
          pendingRescuedNotices.push({ id: entry.id, chunks, attempts });
        }
      }
    }
  } else if (Array.isArray(raw.pendingRescued)) {
    // Backward compatibility with legacy `pendingRescued` array format.
    const legacyEntries = raw.pendingRescued.filter(
      (entry): entry is KeepAliveRescuedEntry =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as Partial<KeepAliveRescuedEntry>).name === "string" &&
        typeof (entry as Partial<KeepAliveRescuedEntry>).repo === "string" &&
        typeof (entry as Partial<KeepAliveRescuedEntry>).workflow === "string",
    );
    if (legacyEntries.length > 0) {
      const legacyAttempts =
        typeof raw.pendingRescuedAttempts === "number" &&
        Number.isFinite(raw.pendingRescuedAttempts) &&
        raw.pendingRescuedAttempts >= 0
          ? Math.floor(raw.pendingRescuedAttempts)
          : 0;
      pendingRescuedNotices.push({
        id: "ka-legacy",
        chunks: splitHtmlSafely(formatKeepAliveRescuedHtml(legacyEntries)),
        attempts: legacyAttempts,
      });
    }
  }

  const deferredDispatches: DeferredCronDispatch[] = [];
  if (Array.isArray(raw.deferredDispatches)) {
    for (const entry of raw.deferredDispatches) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.jobId === "string" &&
        entry.jobId.length > 0 &&
        typeof entry.matchedMinuteMs === "number" &&
        Number.isFinite(entry.matchedMinuteMs) &&
        entry.matchedMinuteMs >= 0
      ) {
        const repo = typeof entry.repo === "string" && entry.repo.trim() ? entry.repo.trim() : undefined;
        const workflow =
          typeof entry.workflow === "string" && entry.workflow.trim() ? entry.workflow.trim() : undefined;
        const ref = typeof entry.ref === "string" && entry.ref.trim() ? normalizeJobRef(entry.ref) : undefined;
        const generation = normalizeJobGeneration(entry.generation);
        if (entry.generation !== undefined && generation === undefined) continue;
        deferredDispatches.push({
          jobId: entry.jobId,
          matchedMinuteMs: Math.floor(entry.matchedMinuteMs),
          generation,
          ...(repo && workflow ? { repo, workflow, ref: ref ?? "main" } : {}),
        });
      }
    }
  }

  if (Array.isArray(raw.deferredOverflow)) {
    for (const entry of raw.deferredOverflow) {
      if (!Array.isArray(entry)) continue;
      const [jobId, matchedMinuteMs, rawRepo, rawWorkflow, rawRef, rawGeneration] = entry;
      if (
        typeof jobId === "string" &&
        jobId.length > 0 &&
        typeof matchedMinuteMs === "number" &&
        Number.isSafeInteger(matchedMinuteMs) &&
        matchedMinuteMs >= 0
      ) {
        const repo = typeof rawRepo === "string" && rawRepo.trim() ? rawRepo.trim() : undefined;
        const workflow =
          typeof rawWorkflow === "string" && rawWorkflow.trim() ? rawWorkflow.trim() : undefined;
        const ref = typeof rawRef === "string" && rawRef.trim() ? normalizeJobRef(rawRef) : undefined;
        const generation = normalizeJobGeneration(rawGeneration);
        if (rawGeneration !== undefined && generation === undefined) continue;
        deferredDispatches.push({
          jobId,
          matchedMinuteMs,
          generation,
          ...(repo && workflow ? { repo, workflow, ref: ref ?? "main" } : {}),
        });
      }
    }
  }

  const sweepStateSaved =
    raw.sweepStateSaved === true ||
    typeof raw.lastKeepAliveAt === "string" ||
    typeof raw.keepAliveCursor === "number";
  const lastKeepAliveAt = typeof raw.lastKeepAliveAt === "string" ? raw.lastKeepAliveAt : undefined;
  const keepAliveCursor =
    typeof raw.keepAliveCursor === "number" &&
    Number.isFinite(raw.keepAliveCursor) &&
    raw.keepAliveCursor >= 0
      ? Math.floor(raw.keepAliveCursor)
      : undefined;
  const keepAliveDeferredTicks =
    typeof raw.keepAliveDeferredTicks === "number" &&
    Number.isFinite(raw.keepAliveDeferredTicks) &&
    raw.keepAliveDeferredTicks >= 0
      ? Math.floor(raw.keepAliveDeferredTicks)
      : 0;
  const tightTurn =
    typeof raw.tightTurn === "number" && Number.isFinite(raw.tightTurn) && raw.tightTurn >= 0
      ? Math.floor(raw.tightTurn)
      : 0;
  const deliveryTurn =
    typeof raw.deliveryTurn === "number" && Number.isFinite(raw.deliveryTurn) && raw.deliveryTurn >= 0
      ? Math.floor(raw.deliveryTurn)
      : 0;

  return {
    lastChecked,
    sweepStateSaved,
    lastKeepAliveAt,
    keepAliveCursor,
    pendingRescuedNotices,
    rescueJournalId: typeof raw.rescueJournalId === "string" ? raw.rescueJournalId : undefined,
    rescueJournalCursor: typeof raw.rescueJournalCursor === "number" &&
      Number.isSafeInteger(raw.rescueJournalCursor) && raw.rescueJournalCursor >= 0
      ? raw.rescueJournalCursor
      : undefined,
    rescueJournalQueued: Array.isArray(raw.rescueJournalQueued)
      ? raw.rescueJournalQueued.filter((index) => Number.isSafeInteger(index) && index >= 0)
      : undefined,
    deferredDispatches,
    keepAliveDeferredTicks,
    tightTurn,
    deliveryTurn,
  };
}

async function saveKeepAliveMeta(
  env: AppEnv,
  meta: KeepAliveMeta,
  activeTargetKeys?: ReadonlySet<string>,
): Promise<void> {
  const prunedLastChecked: Record<string, number> = {};
  for (const [key, ts] of Object.entries(meta.lastChecked)) {
    if (!activeTargetKeys || activeTargetKeys.has(key)) {
      prunedLastChecked[key] = ts;
    }
  }
  const deferredOverflow = meta.deferredDispatches
    .slice(MAX_DEFERRED_DISPATCHES)
    .map((entry) =>
      entry.repo && entry.workflow
        ? [
            entry.jobId,
            entry.matchedMinuteMs,
            entry.repo,
            entry.workflow,
            normalizeJobRef(entry.ref),
            ...(entry.generation === undefined ? [] : [entry.generation]),
          ]
        : [entry.jobId, entry.matchedMinuteMs],
    );
  const payload = {
    lastChecked: prunedLastChecked,
    sweepStateSaved: meta.sweepStateSaved,
    lastKeepAliveAt: meta.lastKeepAliveAt,
    keepAliveCursor: meta.keepAliveCursor,
    pendingRescuedNotices: meta.pendingRescuedNotices,
    rescueJournalId: meta.rescueJournalId,
    rescueJournalCursor: meta.rescueJournalCursor,
    rescueJournalQueued: meta.rescueJournalQueued,
    deferredDispatches: meta.deferredDispatches.slice(0, MAX_DEFERRED_DISPATCHES),
    ...(deferredOverflow.length > 0 ? { deferredOverflow } : {}),
    keepAliveDeferredTicks: meta.keepAliveDeferredTicks,
    tightTurn: meta.tightTurn,
    deliveryTurn: meta.deliveryTurn,
  };
  await env.STATE_KV.put(KEEPALIVE_META_KV_KEY, JSON.stringify(payload));
}

function resolveEffectiveKeepAliveState(
  state: HubPersistedState,
  meta: KeepAliveMeta,
): { lastKeepAliveAt: string | undefined; keepAliveCursor: number | undefined } {
  if (!meta.sweepStateSaved) {
    return {
      lastKeepAliveAt: state.lastKeepAliveAt,
      keepAliveCursor: state.keepAliveCursor,
    };
  }
  const stateLastMs = state.lastKeepAliveAt ? Date.parse(state.lastKeepAliveAt) : NaN;
  const metaLastMs = meta.lastKeepAliveAt ? Date.parse(meta.lastKeepAliveAt) : NaN;
  if (
    Number.isFinite(stateLastMs) &&
    (!Number.isFinite(metaLastMs) || stateLastMs > metaLastMs)
  ) {
    return {
      lastKeepAliveAt: state.lastKeepAliveAt,
      keepAliveCursor: state.keepAliveCursor,
    };
  }
  return {
    lastKeepAliveAt: meta.lastKeepAliveAt,
    keepAliveCursor: meta.keepAliveCursor,
  };
}

function isSystemicKeepAliveFailure(previousState: string): boolean {
  if (
    previousState === "network_error" ||
    previousState === "invalid_json" ||
    previousState === "http_401" ||
    previousState === "http_403" ||
    previousState === "http_429"
  ) {
    return true;
  }
  const match = /^http_(\d{3})$/.exec(previousState);
  if (!match) return false;
  const status = Number(match[1]);
  return status >= 500 && status <= 599;
}

function orderKeepAliveTargets(
  targets: KeepAliveTarget[],
  meta: KeepAliveMeta,
): KeepAliveTarget[] {
  return targets
    .map((target, index) => ({
      target,
      index,
      lastChecked: meta.lastChecked[keepAliveTargetKey(target.repo, target.workflow)],
    }))
    .sort((a, b) => {
      const aTime = a.lastChecked ?? -Infinity;
      const bTime = b.lastChecked ?? -Infinity;
      if (aTime !== bTime) return aTime - bTime;
      return a.index - b.index;
    })
    .map((entry) => entry.target);
}

async function deliverOneKeepAliveNotice(params: {
  env: AppEnv;
  meta: KeepAliveMeta;
  budget: SubrequestBudget;
  attemptedDeliveries: Set<string>;
}): Promise<{
  status: "progressed" | "partial" | "failed" | "budget_exhausted" | "empty";
  changed: boolean;
}> {
  const targetIdx = params.meta.pendingRescuedNotices.findIndex(
    (notice) => !params.attemptedDeliveries.has(notice.id),
  );
  if (targetIdx === -1) {
    return { status: "empty", changed: false };
  }

  const notice = params.meta.pendingRescuedNotices[targetIdx]!;
  const res = await sendTelegramChunksBudgeted(params.env, notice.chunks, params.budget);
  if (res.status === "no_target" || res.status === "sent") {
    params.meta.pendingRescuedNotices.splice(targetIdx, 1);
    return { status: "progressed", changed: true };
  }
  if (res.status === "partial_budget") {
    params.meta.pendingRescuedNotices[targetIdx] = { ...notice, chunks: res.remainingChunks };
    return { status: "partial", changed: true };
  }
  if (res.status === "budget_exhausted") {
    return { status: "budget_exhausted", changed: false };
  }

  // Real Telegram API/network failure: record attempt once per tick and retain unsent chunks.
  params.attemptedDeliveries.add(notice.id);
  const nextAttempts = notice.attempts + 1;
  if (nextAttempts >= MAX_TELEGRAM_DELIVERY_ATTEMPTS) {
    console.warn(
      JSON.stringify({
        event: "keepalive_rescue_notice_dropped",
        noticeId: notice.id,
        attempts: nextAttempts,
      }),
    );
    params.meta.pendingRescuedNotices.splice(targetIdx, 1);
    return { status: "progressed", changed: true };
  }
  params.meta.pendingRescuedNotices[targetIdx] = {
    ...notice,
    chunks: res.remainingChunks,
    attempts: nextAttempts,
  };
  return { status: "failed", changed: true };
}

async function tryDeliverPendingKeepAliveNotices(params: {
  env: AppEnv;
  meta: KeepAliveMeta;
  budget: SubrequestBudget;
  attemptedDeliveries?: Set<string>;
}): Promise<boolean> {
  if (params.meta.pendingRescuedNotices.length === 0) {
    return false;
  }

  const attemptedDeliveries = params.attemptedDeliveries ?? new Set<string>();
  let changed = false;

  while (true) {
    const res = await deliverOneKeepAliveNotice({
      env: params.env,
      meta: params.meta,
      budget: params.budget,
      attemptedDeliveries,
    });
    if (res.changed) changed = true;
    if (res.status === "empty" || res.status === "budget_exhausted" || res.status === "partial") {
      break;
    }
  }

  return changed;
}

function hasPendingSettledBatchNotification(
  state: HubPersistedState,
  attemptedDeliveries: ReadonlySet<string>,
): boolean {
  const batches = state.activeBatches as ActiveBatchInternal[];
  return batches.some(
    (b) => b.items.length > 0 && b.items.every(isItemSettled) && !attemptedDeliveries.has(b.batchId),
  );
}

function hasDeliverableKeepAliveNotice(
  meta: KeepAliveMeta,
  attemptedDeliveries: ReadonlySet<string>,
): boolean {
  return meta.pendingRescuedNotices.some((notice) => !attemptedDeliveries.has(notice.id));
}

async function deliverPendingNotifications(params: {
  state: HubPersistedState;
  config: HubConfig;
  env: AppEnv;
  nowMs: number;
  meta: KeepAliveMeta;
  budget: SubrequestBudget;
  attemptedDeliveries?: Set<string>;
}): Promise<{
  completedBatches: number;
  stateChanged: boolean;
  metaChanged: boolean;
}> {
  const attemptedDeliveries = params.attemptedDeliveries ?? new Set<string>();
  let completedBatches = 0;
  let stateChanged = false;
  let metaChanged = false;

  const nonEmpty = params.state.activeBatches.filter((b) => b.items.length > 0);
  if (nonEmpty.length !== params.state.activeBatches.length) {
    params.state.activeBatches = nonEmpty;
    stateChanged = true;
  }

  let batchesBlocked = false;
  let rescuedBlocked = false;

  while (true) {
    const canTryBatch = !batchesBlocked && hasPendingSettledBatchNotification(params.state, attemptedDeliveries);
    const canTryRescued = !rescuedBlocked && hasDeliverableKeepAliveNotice(params.meta, attemptedDeliveries);
    if (!canTryBatch && !canTryRescued) {
      break;
    }

    const contending = canTryBatch && canTryRescued;
    const chooseRescued = contending ? params.meta.deliveryTurn % 2 === 1 : canTryRescued;

    if (chooseRescued) {
      const res = await deliverOneKeepAliveNotice({
        env: params.env,
        meta: params.meta,
        budget: params.budget,
        attemptedDeliveries,
      });
      if (res.changed) metaChanged = true;
      if (res.status === "budget_exhausted" || res.status === "empty") {
        rescuedBlocked = true;
        continue;
      }
      if (res.status === "partial") {
        rescuedBlocked = true;
      }
      if (contending) {
        params.meta.deliveryTurn = 0;
        metaChanged = true;
      }
    } else {
      const res = await deliverOneSettledBatch({
        state: params.state,
        config: params.config,
        env: params.env,
        nowMs: params.nowMs,
        budget: params.budget,
        attemptedDeliveries,
      });
      completedBatches += res.completedBatches;
      if (res.changed) stateChanged = true;
      if (res.status === "budget_exhausted" || res.status === "empty") {
        batchesBlocked = true;
        continue;
      }
      if (res.status === "partial") {
        batchesBlocked = true;
      }
      if (contending) {
        params.meta.deliveryTurn = 1;
        metaChanged = true;
      }
    }
  }

  return { completedBatches, stateChanged, metaChanged };
}

function rescueJournalCursor(meta: KeepAliveMeta, journal: KeepAliveRescueJournal): number {
  return meta.rescueJournalId === journal.id ? (meta.rescueJournalCursor ?? 0) : 0;
}

function isRetryableRescueStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

async function recoverKeepAliveTarget(
  pat: string,
  target: KeepAliveRescuedEntry,
  budget: SubrequestBudget,
): Promise<KeepAliveRescueOutcome> {
  const inspection = await inspectWorkflowForKeepAlive({ pat, ...target });
  spendSubrequests(budget, inspection.subrequestsUsed);
  if (inspection.failed) {
    const status = Number(inspection.previousState.match(/^http_(\d{3})$/)?.[1]);
    return inspection.previousState === "network_error" ||
      inspection.previousState === "invalid_json" || isRetryableRescueStatus(status)
      ? "retry"
      : "skipped";
  }
  if (inspection.previousState === "active") return "rescued";
  if (!inspection.enable) return "skipped";

  // Recovery needs the enable response status to distinguish terminal failures from retries.
  const repo = target.repo.split("/").map(encodeURIComponent).join("/");
  const workflow = encodeURIComponent(target.workflow);
  spendSubrequests(budget, 1);
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/enable`, {
      method: "PUT",
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${pat}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "action-cron-hub",
      },
    });
    if (response.ok) return "rescued";
    return isRetryableRescueStatus(response.status) ? "retry" : "skipped";
  } catch {
    return "retry";
  }
}

async function recoverKeepAliveRescues(
  env: AppEnv,
  pat: string,
  meta: KeepAliveMeta,
  journal: KeepAliveRescueJournal,
  budget: SubrequestBudget,
): Promise<{ changed: boolean; rescued: KeepAliveRescuedEntry[] }> {
  const cursor = rescueJournalCursor(meta, journal);
  const progress = journal.targets.map((_, index) => journal.progress?.[index] ?? null);
  const start = journal.nextIndex ?? 0;
  let nextIndex = start;
  let attempted = false;

  for (let offset = 0; offset < journal.targets.length; offset++) {
    const index = (start + offset) % journal.targets.length;
    const previous = progress[index];
    if (index < cursor || (previous && previous.outcome !== "retry")) continue;
    if (!canSpendSubrequests(budget, KEEPALIVE_TARGET_FETCH_COST)) break;

    const target = journal.targets[index]!;
    const outcome = await recoverKeepAliveTarget(pat, target, budget);
    const attempts = (previous?.attempts ?? 0) + 1;
    progress[index] = {
      outcome: outcome === "retry" && attempts >= MAX_KEEPALIVE_RESCUE_ATTEMPTS
        ? "skipped"
        : outcome,
      attempts,
    };
    nextIndex = (index + 1) % journal.targets.length;
    attempted = true;
  }

  if (attempted) {
    await env.STATE_KV.put(
      KEEPALIVE_RESCUE_JOURNAL_KEY,
      JSON.stringify({ ...journal, progress, nextIndex }),
    );
  }

  const queued = new Set(meta.rescueJournalId === journal.id ? meta.rescueJournalQueued : undefined);
  const rescued: KeepAliveRescuedEntry[] = [];
  for (const [index, target] of journal.targets.entries()) {
    if (index >= cursor && progress[index]?.outcome === "rescued" && !queued.has(index)) {
      rescued.push(target);
      queued.add(index);
    }
  }

  const complete = progress.every(
    (entry, index) => index < cursor || (entry !== null && entry.outcome !== "retry"),
  );
  if (complete || rescued.length > 0) {
    meta.rescueJournalId = journal.id;
    meta.rescueJournalCursor = complete ? journal.targets.length : cursor;
    meta.rescueJournalQueued = complete ? undefined : [...queued];
  }
  return { changed: complete || rescued.length > 0, rescued };
}

/**
 * Inspects up to `batchSize` unique workflows (bounded by `budget`), prioritizing
 * never-checked and oldest-checked targets first so failing front targets cannot
 * starve later targets, while recording sweep progress into `meta` for atomic KV commit.
 */
async function executeKeepAliveBatch(params: {
  pat: string;
  config: HubConfig;
  meta: KeepAliveMeta;
  effectiveLastKeepAliveAt: string | undefined;
  effectiveCursor: number | undefined;
  nowMs: number;
  budget: SubrequestBudget;
  batchSize?: number;
  beforeEnable?: (targets: KeepAliveTarget[]) => Promise<void>;
}): Promise<KeepAliveSweepResult> {
  const rawTargets = collectKeepAliveTargets(params.config);
  const batchSize = Math.max(1, params.batchSize ?? KEEPALIVE_BATCH_SIZE);
  const rescued: KeepAliveRescuedEntry[] = [];

  if (rawTargets.length === 0) {
    params.meta.sweepStateSaved = true;
    params.meta.keepAliveCursor = undefined;
    params.meta.lastKeepAliveAt = new Date(params.nowMs).toISOString();
    params.meta.keepAliveDeferredTicks = 0;
    return { checkedCount: 0, totalTargets: 0, remainingCount: 0, failedCount: 0, rescued };
  }

  const startCursor =
    typeof params.effectiveCursor === "number" &&
    params.effectiveCursor > 0 &&
    params.effectiveCursor < rawTargets.length
      ? params.effectiveCursor
      : 0;

  // Migrate legacy mid-sweep cursor by seeding the already-checked prefix (0..startCursor-1)
  // so unchecked tail targets (startCursor..end) stay strictly ahead across all remaining ticks.
  if (Object.keys(params.meta.lastChecked).length === 0 && startCursor > 0) {
    const legacyLastMs = params.effectiveLastKeepAliveAt
      ? Date.parse(params.effectiveLastKeepAliveAt)
      : NaN;
    const seedTs =
      Number.isFinite(legacyLastMs) && legacyLastMs > 0
        ? legacyLastMs
        : Math.max(0, params.nowMs - 1);
    for (let idx = 0; idx < startCursor; idx++) {
      const prefix = rawTargets[idx]!;
      params.meta.lastChecked[keepAliveTargetKey(prefix.repo, prefix.workflow)] = seedTs;
    }
  }

  const remainingInSweep = rawTargets.length - startCursor;
  const maxToCheck = Math.min(batchSize, remainingInSweep);
  const orderedTargets = orderKeepAliveTargets(rawTargets, params.meta);

  let checkedCount = 0;
  let failedCount = 0;
  let systemicFailedCount = 0;
  const pendingEnables: Array<{ target: KeepAliveTarget; enable: () => Promise<boolean> }> = [];

  try {
    for (let i = 0; i < orderedTargets.length && checkedCount < maxToCheck; i++) {
      if (!canSpendSubrequests(params.budget, KEEPALIVE_TARGET_FETCH_COST)) {
        break;
      }
      const target = orderedTargets[i]!;
      const targetKey = keepAliveTargetKey(target.repo, target.workflow);
      checkedCount += 1;

      const res = await inspectWorkflowForKeepAlive({
        pat: params.pat,
        repo: target.repo,
        workflow: target.workflow,
      });
      spendSubrequests(params.budget, res.subrequestsUsed);
      params.meta.lastChecked[targetKey] = params.nowMs;
      if (res.failed) {
        failedCount += 1;
        if (isSystemicKeepAliveFailure(res.previousState)) systemicFailedCount += 1;
      } else if (res.enable) {
        // Reserve the eventual PUT before inspecting the next target.
        spendSubrequests(params.budget, 1);
        pendingEnables.push({ target, enable: res.enable });
      }
    }
    if (pendingEnables.length > 0) {
      await params.beforeEnable?.(pendingEnables.map(({ target }) => target));
      for (const { target, enable } of pendingEnables) {
        if (await enable()) {
          rescued.push(target);
        } else {
          failedCount += 1;
        }
      }
    }
  } finally {
    if (checkedCount > 0) {
      const nextCursor = startCursor + checkedCount;
      const allSystemicFailed = systemicFailedCount === checkedCount;
      const reachedEnd = nextCursor >= rawTargets.length;

      params.meta.sweepStateSaved = true;
      if (reachedEnd || allSystemicFailed) {
        params.meta.keepAliveCursor = undefined;
      } else {
        params.meta.keepAliveCursor = nextCursor;
      }
      // Always record timestamp (even on partial or full failure) to prevent 5-minute retry storms.
      params.meta.lastKeepAliveAt = new Date(params.nowMs).toISOString();
      params.meta.keepAliveDeferredTicks = 0;
    }
  }

  const remainingCount =
    typeof params.meta.keepAliveCursor === "number"
      ? Math.max(0, rawTargets.length - params.meta.keepAliveCursor)
      : 0;

  return {
    checkedCount,
    totalTargets: rawTargets.length,
    remainingCount,
    failedCount,
    rescued,
  };
}

export async function runKeepAliveSweep(
  env: AppEnv,
  config: HubConfig,
  nowMs = Date.now(),
  options?: { batchSize?: number; budgetLimit?: number },
): Promise<KeepAliveSweepResult> {
  if (!env.GITHUB_PAT) {
    return {
      checkedCount: 0,
      totalTargets: 0,
      remainingCount: 0,
      failedCount: 0,
      rescued: [],
    };
  }

  const [state, meta] = await Promise.all([loadHubState(env), loadKeepAliveMeta(env)]);
  const effective = resolveEffectiveKeepAliveState(state, meta);
  const budget = createSubrequestBudget(options?.budgetLimit ?? MAX_SUBREQUESTS_PER_INVOCATION);
  const activeTargetKeys = new Set(
    collectKeepAliveTargets(config).map((t) => keepAliveTargetKey(t.repo, t.workflow)),
  );
  let sweep: KeepAliveSweepResult | undefined;
  try {
    sweep = await executeKeepAliveBatch({
      pat: env.GITHUB_PAT,
      config,
      meta,
      effectiveLastKeepAliveAt: effective.lastKeepAliveAt,
      effectiveCursor: effective.keepAliveCursor,
      nowMs,
      budget,
      batchSize: options?.batchSize,
    });
    return sweep;
  } finally {
    // Commit keepalive metadata atomically first, then mirror sweep fields into hub:state.
    await saveKeepAliveMeta(env, meta, activeTargetKeys);
    if (sweep && (sweep.checkedCount > 0 || sweep.totalTargets === 0)) {
      const current = await loadHubState(env);
      current.lastKeepAliveAt = meta.lastKeepAliveAt;
      current.keepAliveCursor = meta.keepAliveCursor;
      await saveHubState(env, current, nowMs);
    }
  }
}

export interface ScheduledTickSummary {
  ok: boolean;
  dispatchedJobs: string[];
  completedBatches: number;
  activeBatchesRemaining: number;
  kvWritten: boolean;
  subrequestsUsed?: number;
}

function isOccurrenceMatchingConfiguredJob(occurrence: DeferredCronDispatch, job: JobConfig | undefined): boolean {
  if (!job || occurrence.generation !== job.generation) return false;
  if (!occurrence.repo || !occurrence.workflow) return job.generation === undefined;
  return isSameJobTarget(job, { repo: occurrence.repo, workflow: occurrence.workflow, ref: occurrence.ref });
}

function deferredListEqual(a: DeferredCronDispatch[], b: DeferredCronDispatch[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.jobId !== right.jobId ||
      left.matchedMinuteMs !== right.matchedMinuteMs ||
      left.generation !== right.generation ||
      (left.repo ?? "") !== (right.repo ?? "") ||
      (left.workflow ?? "") !== (right.workflow ?? "") ||
      (left.ref ?? "") !== (right.ref ?? "")
    ) {
      return false;
    }
  }
  return true;
}

function cronOccurrenceKey(jobId: string, matchedMinuteMs: number): string {
  return `${CRON_RECEIPT_PREFIX}${matchedMinuteMs}:${jobId}`;
}

function cronJournalDoneKey(batchId: string): string {
  return `${CRON_JOURNAL_DONE_PREFIX}${batchId}`;
}

async function loadCronIntentItems(
  env: AppEnv,
  manifest: CronDispatchJournal | null,
): Promise<CronDispatchJournal | null> {
  if (!manifest || manifest.intentCount === undefined) return manifest;
  const keys = cronIntentKeys(manifest.batch.batchId, manifest.intentCount);
  const entries = await Promise.all(
    keys.map((key) => env.STATE_KV.get<CronDispatchItemIntent>(key, "json")),
  );
  const items: JobRunTracker[] = [];
  const occurrences: DeferredCronDispatch[] = [];
  for (const entry of entries) {
    if (!entry?.item || !entry.occurrence) continue;
    items.push(entry.item);
    occurrences.push(entry.occurrence);
  }
  return { ...manifest, batch: { ...manifest.batch, items }, occurrences };
}

function recordCronDispatch(state: HubPersistedState, occurrence: DeferredCronDispatch, nowMs: number): void {
  const { jobId, matchedMinuteMs } = occurrence;
  state.firedMap[cronOccurrenceKey(jobId, matchedMinuteMs)] = nowMs;
  state.firedMap[jobId] = Math.max(state.firedMap[jobId] ?? 0, matchedMinuteMs);
  if (occurrence.generation !== undefined) {
    state.firedJobGenerations = { ...state.firedJobGenerations, [jobId]: occurrence.generation };
  }
}

function recoverCronDispatch(
  state: HubPersistedState,
  config: HubConfig,
  journal: CronDispatchJournal | null,
  nowMs: number,
): boolean {
  if (
    !journal ||
    journal.batch.items.length !== journal.occurrences.length ||
    Date.parse(journal.batch.createdAt) < nowMs - DEFERRED_DISPATCH_MAX_AGE_MS
  ) {
    return false;
  }
  const doneKey = cronJournalDoneKey(journal.batch.batchId);
  if (state.firedMap[doneKey] !== undefined) {
    return false;
  }
  const items: JobRunTracker[] = [];
  for (const [index, occurrence] of journal.occurrences.entries()) {
    if (state.firedMap[cronOccurrenceKey(occurrence.jobId, occurrence.matchedMinuteMs)] !== undefined) {
      continue;
    }
    const tracker = journal.batch.items[index]!;
    const job = findConfiguredJob(config, occurrence.jobId);
    if (
      tracker.jobId !== occurrence.jobId ||
      !isCurrentJobIdentity(job, tracker) ||
      !isOccurrenceMatchingConfiguredJob(occurrence, job) ||
      job.enabled === false ||
      state.pausedJobs.includes(job.id)
    ) {
      continue;
    }
    // A send interrupted after journaling uses the normal lookup and redelivery policy.
    items.push(tracker);
    recordCronDispatch(state, occurrence, Date.parse(journal.batch.createdAt));
  }
  if (items.length === 0) return false;
  state.firedMap[doneKey] = nowMs;
  state.activeBatches.push({ ...journal.batch, items });
  return true;
}

export async function runScheduledTick(
  env: AppEnv,
  nowMs = Date.now(),
  options?: { subrequestLimit?: number; keepAliveBatchSize?: number },
): Promise<ScheduledTickSummary> {
  const clockOffsetMs = nowMs - Date.now();
  const budget = createSubrequestBudget(options?.subrequestLimit ?? MAX_SUBREQUESTS_PER_INVOCATION);

  if (!env.GITHUB_PAT) {
    console.error(
      JSON.stringify({ event: "scheduler_error", reason: "missing_github_pat" }),
    );
    let kvWritten = false;
    if (hasTelegramTarget(env)) {
      const state = await loadHubState(env);
      const lastAlertMs = state.lastMissingPatAlertAt
        ? Date.parse(state.lastMissingPatAlertAt)
        : 0;
      if (!lastAlertMs || nowMs - lastAlertMs >= MISSING_PAT_ALERT_INTERVAL_MS) {
        const alertHtml =
          "❌ <b>action-cron-hub 告警</b>：未配置 <code>GITHUB_PAT</code> Secret，定时调度无法执行（24 小时内仅提醒一次）。";
        const sendOutcome = await sendTelegramHtmlBudgeted(env, alertHtml, budget);
        // Throttle after any real Telegram attempt (including API errors), but not after budget deferral.
        if (sendOutcome === "sent" || sendOutcome === "failed") {
          const current = await loadHubState(env);
          current.lastMissingPatAlertAt = new Date(nowMs).toISOString();
          await saveHubState(env, current, nowMs);
          kvWritten = true;
        }
      }
    }
    return {
      ok: false,
      dispatchedJobs: [],
      completedBatches: 0,
      activeBatchesRemaining: 0,
      kvWritten,
      subrequestsUsed: budget.used,
    };
  }

  let config = await loadHubConfig(env);
  if (config.pendingCleanupJobIds?.length) {
    try {
      await drainPendingJobCleanup(env, nowMs);
    } catch (err) {
      console.warn(JSON.stringify({
        event: "job_cleanup_retry_failed",
        error: err instanceof Error ? err.message : String(err),
      }));
    }
    config = await loadHubConfig(env);
  }

  const [state, keepAliveMeta, dispatchIntent, dispatchCheckpoint, rescueJournal] = await Promise.all([
    loadHubState(env),
    loadKeepAliveMeta(env),
    env.STATE_KV.get<CronDispatchJournal>(CRON_DISPATCH_INTENT_KEY, "json"),
    env.STATE_KV.get<CronDispatchJournal>(CRON_DISPATCH_CHECKPOINT_KEY, "json"),
    env.STATE_KV.get<KeepAliveRescueJournal>(KEEPALIVE_RESCUE_JOURNAL_KEY, "json"),
  ]);
  const baseline = snapshotSchedulerState(state);
  const configuredById = configuredJobsById(config);
  const dispatchJournal = dispatchCheckpoint &&
    (!dispatchIntent || dispatchCheckpoint.batch.batchId === dispatchIntent.batch.batchId)
    ? dispatchCheckpoint
    : await loadCronIntentItems(env, dispatchIntent);
  const intentManifests = dispatchIntent ? [dispatchIntent] : [];
  let checkpointToClean = dispatchCheckpoint;
  const retiredStaleReceipts = retireStaleCronReceipts(state, configuredById);
  const recoveredDispatch = recoverCronDispatch(state, config, dispatchJournal, nowMs);
  const retiredStaleItems = retireStaleActiveBatchItems(state, config, nowMs);
  const pendingRescueRecovery = rescueJournal &&
    rescueJournalCursor(keepAliveMeta, rescueJournal) < rescueJournal.targets.length
    ? rescueJournal
    : null;
  const pausedSet = new Set(state.pausedJobs);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const regexBudget = createRegexStepBudget(INVOCATION_REGEX_STEP_LIMIT);
  const polledItems = new Set<JobRunTrackerWithAttempt>();
  const attemptedDeliveries = new Set<string>();

  let stateDirty = recoveredDispatch || retiredStaleItems || retiredStaleReceipts;
  let keepAliveMetaDirty = false;
  let keepAliveStateAdvanced = false;
  let completedBatches = 0;

  for (const [key, timestamp] of Object.entries(state.firedMap)) {
    if (
      (key.startsWith(CRON_RECEIPT_PREFIX) || key.startsWith(CRON_JOURNAL_DONE_PREFIX)) &&
      timestamp < nowMs - DEFERRED_DISPATCH_MAX_AGE_MS
    ) {
      delete state.firedMap[key];
      stateDirty = true;
    }
  }

  if (state.lastMissingPatAlertAt) {
    state.lastMissingPatAlertAt = undefined;
    stateDirty = true;
  }

  const keepAliveTargets = collectKeepAliveTargets(config);
  const hasKeepAliveTargets = keepAliveTargets.length > 0;
  const effectiveKeepAlive = resolveEffectiveKeepAliveState(state, keepAliveMeta);
  const lastKeepAliveMs = effectiveKeepAlive.lastKeepAliveAt
    ? Date.parse(effectiveKeepAlive.lastKeepAliveAt)
    : 0;
  const hasValidLastKeepAlive = Number.isFinite(lastKeepAliveMs) && lastKeepAliveMs > 0;
  const keepAliveDue =
    hasKeepAliveTargets &&
    ((effectiveKeepAlive.keepAliveCursor ?? 0) > 0 ||
      !hasValidLastKeepAlive ||
      nowMs - lastKeepAliveMs >= KEEPALIVE_INTERVAL_MS);

  // Merge previously budget-deferred cron occurrences (oldest first, bounded & pruned) with the
  // current 6-minute lookback window, deduplicating by (jobId, matchedMinuteMs).
  const activeJobById = new Map<string, { job: JobConfig; configIdx: number }>();
  for (let idx = 0; idx < config.jobs.length; idx++) {
    const job = config.jobs[idx]!;
    if (!configuredById.has(job.id) || job.enabled === false || pausedSet.has(job.id)) continue;
    activeJobById.set(job.id, { job, configIdx: idx });
  }

  const dueJobs: Array<{ job: JobConfig; matchedMinuteMs: number; configIdx: number }> = [];
  const seenDueKeys = new Set<string>();
  const survivingDeferred: DeferredCronDispatch[] = [];

  const deferredOccurrences = [
    ...keepAliveMeta.deferredDispatches,
    ...(dispatchJournal?.deferredSuffix ?? []),
  ];
  for (const deferred of deferredOccurrences) {
    const active = activeJobById.get(deferred.jobId);
    if (!active || !isOccurrenceMatchingConfiguredJob(deferred, active.job)) continue;
    if (deferred.matchedMinuteMs > nowMs || nowMs - deferred.matchedMinuteMs > DEFERRED_DISPATCH_MAX_AGE_MS) {
      continue;
    }
    const key = cronOccurrenceKey(deferred.jobId, deferred.matchedMinuteMs);
    if (state.firedMap[key] !== undefined || state.firedMap[deferred.jobId] === deferred.matchedMinuteMs) {
      continue;
    }
    if (seenDueKeys.has(key)) continue;
    seenDueKeys.add(key);
    survivingDeferred.push(deferred);
    dueJobs.push({
      job: active.job,
      matchedMinuteMs: deferred.matchedMinuteMs,
      configIdx: active.configIdx,
    });
  }
  if (!deferredListEqual(survivingDeferred, keepAliveMeta.deferredDispatches)) {
    keepAliveMeta.deferredDispatches = survivingDeferred;
    keepAliveMetaDirty = true;
  }

  const windowStartMs = nowMs - CRON_LOOKBACK_WINDOW_MS;
  for (const { job, configIdx } of activeJobById.values()) {
    const jobTz = job.timezone || defaultTz;
    const match = didCronFireInWindow(job.cron, jobTz, windowStartMs, nowMs);
    if (!match.fired || match.matchedEpochMinuteMs === null) {
      continue;
    }

    const key = cronOccurrenceKey(job.id, match.matchedEpochMinuteMs);
    if (state.firedMap[key] !== undefined || state.firedMap[job.id] === match.matchedEpochMinuteMs) {
      continue;
    }
    if (seenDueKeys.has(key)) {
      continue;
    }
    seenDueKeys.add(key);
    dueJobs.push({ job, matchedMinuteMs: match.matchedEpochMinuteMs, configIdx });
  }
  // Dispatch older deferred due minutes first so backlog drains chronologically.
  dueJobs.sort((a, b) => a.matchedMinuteMs - b.matchedMinuteMs || a.configIdx - b.configIdx);

  const activeBatches = state.activeBatches as ActiveBatchInternal[];
  const hasEligiblePoll = activeBatches.some((batch) =>
    batch.items.some((item) => isItemEligibleForPoll(item, nowMs, false, polledItems)),
  );
  const hasSettledPending =
    activeBatches.some((b) => b.items.length > 0 && b.items.every(isItemSettled)) ||
    keepAliveMeta.pendingRescuedNotices.length > 0;
  const hasDueDispatch = dueJobs.length > 0 && !recoveredDispatch;
  const pollAllowance = Math.max(LOG_TAIL_FETCH_COST, Math.floor(budget.limit * POLL_FIRST_BUDGET_RATIO));

  // Preserve the initial dispatch grace for legacy, implicitly enabled configurations
  // whose due fleet exceeds a small invocation's capacity.
  const legacyFreshDispatchGrace =
    keepAliveDue && configuredKeepAliveEnabled(config) === undefined &&
    !hasValidLastKeepAlive && budget.limit > LOG_TAIL_FETCH_COST && budget.limit <= 10 &&
    hasDueDispatch && keepAliveMeta.keepAliveDeferredTicks < FRESH_KEEPALIVE_DEFER_THRESHOLD &&
    (dueJobs.length > budget.limit || keepAliveMeta.keepAliveDeferredTicks > 0) &&
    dueJobs.length + (hasEligiblePoll ? pollAllowance : 0) > budget.limit - KEEPALIVE_TARGET_FETCH_COST;

  const deliveryChunkCost = hasTelegramTarget(env) ? TELEGRAM_WORST_CASE_COST_PER_CHUNK : 0;
  const phaseCosts = [
    hasEligiblePoll ? Math.min(budget.limit, LOG_TAIL_FETCH_COST) : 0,
    hasSettledPending && deliveryChunkCost <= budget.limit ? deliveryChunkCost : 0,
    (pendingRescueRecovery || (keepAliveDue && !legacyFreshDispatchGrace)) &&
      KEEPALIVE_TARGET_FETCH_COST <= budget.limit ? KEEPALIVE_TARGET_FETCH_COST : 0,
    hasDueDispatch && budget.limit >= 1 ? 1 : 0,
  ] as const;
  const tightContention = phaseCosts.reduce<number>((sum, cost) => sum + cost, 0) > budget.limit;
  const reservations = [0, 0, 0, 0];
  let remaining = budget.limit;
  let firstPhase: number | undefined;
  const firstIndex = tightContention ? keepAliveMeta.tightTurn % phaseCosts.length : 0;
  for (let offset = 0; offset < phaseCosts.length; offset++) {
    const index = (firstIndex + offset) % phaseCosts.length;
    const cost = phaseCosts[index]!;
    if (cost === 0 || cost > remaining) continue;
    firstPhase ??= index;
    reservations[index] = cost;
    remaining -= cost;
  }
  const pollReserve = reservations[0]!;
  const deliveryReserve = reservations[1]!;
  const keepAliveReserve = reservations[2]!;
  const dispatchReserve = reservations[3]!;
  const workLimit = budget.limit - keepAliveReserve;

  // Phase 1: Deliver pending messages while preserving the other phase reservations.
  const shouldRunDeliveryPhase = hasSettledPending && (deliveryChunkCost === 0 || deliveryReserve > 0);
  const deliveryLimit = deliveryChunkCost === 0 ? budget.used : workLimit - pollReserve - dispatchReserve;

  if (shouldRunDeliveryPhase && (deliveryChunkCost === 0 || deliveryLimit > budget.used)) {
    const deliveryBudget: SubrequestBudget = {
      used: budget.used,
      limit: Math.min(workLimit, deliveryLimit),
    };
    try {
      const deliveryRes = await deliverPendingNotifications({
        state,
        config,
        env,
        nowMs,
        meta: keepAliveMeta,
        budget: deliveryBudget,
        attemptedDeliveries,
      });
      completedBatches += deliveryRes.completedBatches;
      if (deliveryRes.stateChanged) {
        stateDirty = true;
      }
      if (deliveryRes.metaChanged) {
        keepAliveMetaDirty = true;
      }
    } finally {
      budget.used = deliveryBudget.used;
    }
  }

  // Phase 2: Polling-First Pass — guarantee active in-flight batches make fair progress
  // with their full polling allowance before new due dispatches consume remaining budget.
  if (hasEligiblePoll && (pollReserve > 0 || !invocationCanFetchLogs(budget))) {
    const pollLimit = workLimit - dispatchReserve;
    const maxBudgetForPollFirst = pollReserve === 0
      ? budget.used
      : hasDueDispatch
        ? Math.min(pollLimit, budget.used + pollAllowance)
        : pollLimit;

    const pollFirstBudget: SubrequestBudget = {
      used: budget.used,
      limit: Math.max(budget.used, maxBudgetForPollFirst),
      invocationLimit: budget.limit,
    };
    try {
      const pollRes = await pollActiveBatchesRoundRobin({
        state,
        config,
        env,
        nowMs,
        budget: pollFirstBudget,
        regexBudget,
        polledItems,
        attemptedDeliveries,
      });
      completedBatches += pollRes.completedBatches;
      if (pollRes.changed) {
        stateDirty = true;
      }
    } finally {
      budget.used = pollFirstBudget.used;
    }
  }

  // Phase 3: Dispatch due cron jobs (including deferred backlog) using remaining workLimit.
  const dispatchedJobIds: string[] = [];
  if (dueJobs.length > 0) {
    // Keep the existing journal until its recovered trackers and receipts are committed.
    const dispatchLimit = recoveredDispatch ? budget.used : Math.max(budget.used, workLimit);
    const dispatchBudget: SubrequestBudget = {
      used: budget.used,
      limit: dispatchLimit,
    };
    const occurrences: DeferredCronDispatch[] = dueJobs.map(({ job, matchedMinuteMs }) => ({
      jobId: job.id,
      matchedMinuteMs,
      generation: job.generation,
      repo: job.repo,
      workflow: job.workflow,
      ref: normalizeJobRef(job.ref),
    }));
    let dispatchRes: Awaited<ReturnType<typeof dispatchJobsIntoBatch>>;
    try {
      const labelTime = formatLocalDateTime(
        dueJobs[0]?.matchedMinuteMs ?? nowMs,
        defaultTz,
      );
      dispatchRes = await dispatchJobsIntoBatch({
        env,
        pat: env.GITHUB_PAT,
        jobs: dueJobs.map((d) => d.job),
        source: "cron",
        label: `${labelTime} (${defaultTz})`,
        nowMs,
        clockOffsetMs,
        budget: dispatchBudget,
        beforeDispatch: async (batch) => {
          const manifest: CronDispatchJournal = {
            batch: { ...batch, items: [] },
            occurrences: [],
            deferredSuffix: occurrences.slice(batch.items.length),
            intentCount: batch.items.length,
            reservedJobs: batch.items.map(({ jobId, generation }) => ({ jobId, generation })),
          };
          await env.STATE_KV.put(CRON_DISPATCH_INTENT_KEY, JSON.stringify(manifest));
          intentManifests.push(manifest);
        },
        beforeItemDispatch: async (batchId, index, item) => {
          const intent: CronDispatchItemIntent = { item, occurrence: occurrences[index]! };
          await env.STATE_KV.put(cronItemIntentKey(batchId, index), JSON.stringify(intent), {
            expirationTtl: DEFERRED_DISPATCH_MAX_AGE_MS / 1000,
          });
        },
      });
    } finally {
      budget.used = dispatchBudget.used;
    }

    const deferredStart = dueJobs.length - dispatchRes.deferredJobs.length;
    const attemptedOccurrences = dispatchRes.attemptedIndices.map((index) => occurrences[index]!);
    const nextDeferred = occurrences.slice(deferredStart);
    const deferredChanged = !deferredListEqual(nextDeferred, keepAliveMeta.deferredDispatches);

    if (attemptedOccurrences.length > 0 || deferredChanged) {
      // A deferral-only checkpoint can share the existing batch ID while its receipts are pending.
      const journal: CronDispatchJournal =
        attemptedOccurrences.length === 0 && dispatchJournal
          ? { ...dispatchJournal, deferredSuffix: nextDeferred }
          : {
              batch: dispatchRes.batch,
              occurrences: attemptedOccurrences,
              deferredSuffix: nextDeferred,
            };
      await env.STATE_KV.put(CRON_DISPATCH_CHECKPOINT_KEY, JSON.stringify(journal));
      checkpointToClean = journal;
    }

    for (const occurrence of attemptedOccurrences) {
      recordCronDispatch(state, occurrence, nowMs);
      dispatchedJobIds.push(occurrence.jobId);
    }

    if (deferredChanged) {
      keepAliveMeta.deferredDispatches = nextDeferred;
      keepAliveMetaDirty = true;
    }

    if (deferredStart > 0) {
      state.firedMap[cronJournalDoneKey(dispatchRes.batch.batchId)] = nowMs;
      stateDirty = true;
    }
    if (dispatchRes.batch.items.length > 0) {
      for (const item of dispatchRes.batch.items) {
        if (item.status === "dispatch_failed") {
          const recordedAt = item.completedAt || item.dispatchedAt || new Date(nowMs).toISOString();
          recordDispatchFailureLatestRun(state, config, item, recordedAt, nowMs);
        }
      }
      state.activeBatches.push(dispatchRes.batch);
      stateDirty = true;
      console.log(
        JSON.stringify({
          event: "cron_batch_dispatched",
          batchId: dispatchRes.batch.batchId,
          jobs: dispatchRes.dispatchedJobIds,
          deferredCount: dispatchRes.deferredJobs.length,
        }),
      );
    }
  }

  // Phase 4: Use any spare budget (within workLimit) to deliver newly settled batches / pending
  // notices and continue polling unpolled active items (never double-retrying failed deliveries).
  if (budget.used < workLimit) {
    const spareBudget: SubrequestBudget = {
      used: budget.used,
      limit: workLimit,
      invocationLimit: budget.limit,
    };
    try {
      const spareDelivery = await deliverPendingNotifications({
        state,
        config,
        env,
        nowMs,
        meta: keepAliveMeta,
        budget: spareBudget,
        attemptedDeliveries,
      });
      completedBatches += spareDelivery.completedBatches;
      if (spareDelivery.stateChanged) {
        stateDirty = true;
      }
      if (spareDelivery.metaChanged) {
        keepAliveMetaDirty = true;
      }

      if (state.activeBatches.length > 0 && canSpendSubrequests(spareBudget, 1)) {
        const sparePoll = await pollActiveBatchesRoundRobin({
          state,
          config,
          env,
          nowMs,
          budget: spareBudget,
          regexBudget,
          polledItems,
          attemptedDeliveries,
        });
        completedBatches += sparePoll.completedBatches;
        if (sparePoll.changed) {
          stateDirty = true;
        }
      }
    } finally {
      budget.used = spareBudget.used;
    }
  }

  // Phase 5: Reconcile a journaled rescue before starting another sweep.
  let rescued: KeepAliveRescuedEntry[] = [];
  if (pendingRescueRecovery) {
    const recovery = await recoverKeepAliveRescues(env, env.GITHUB_PAT, keepAliveMeta, pendingRescueRecovery, budget);
    rescued = recovery.rescued;
    if (recovery.changed) keepAliveMetaDirty = true;
  } else if (keepAliveDue && canSpendSubrequests(budget, KEEPALIVE_TARGET_FETCH_COST)) {
    const sweep = await executeKeepAliveBatch({
      pat: env.GITHUB_PAT,
      config,
      meta: keepAliveMeta,
      effectiveLastKeepAliveAt: effectiveKeepAlive.lastKeepAliveAt,
      effectiveCursor: effectiveKeepAlive.keepAliveCursor,
      nowMs,
      budget,
      batchSize: options?.keepAliveBatchSize,
      beforeEnable: async (targets) => {
        const journal: KeepAliveRescueJournal = { id: crypto.randomUUID(), targets };
        await env.STATE_KV.put(KEEPALIVE_RESCUE_JOURNAL_KEY, JSON.stringify(journal));
        keepAliveMeta.rescueJournalId = journal.id;
        keepAliveMeta.rescueJournalCursor = targets.length;
        keepAliveMeta.rescueJournalQueued = undefined;
      },
    });
    rescued = sweep.rescued;
    if (sweep.checkedCount > 0) {
      keepAliveStateAdvanced = true;
      keepAliveMetaDirty = true;
    }
  }

  if (rescued.length > 0) {
    keepAliveMeta.pendingRescuedNotices.push({
      id: `ka-${nowMs}-${crypto.randomUUID().slice(0, 8)}`,
      chunks: splitHtmlSafely(formatKeepAliveRescuedHtml(rescued)),
      attempts: 0,
    });
    keepAliveMetaDirty = true;
    await tryDeliverPendingKeepAliveNotices({
      env,
      meta: keepAliveMeta,
      budget,
      attemptedDeliveries,
    });
  }

  if (legacyFreshDispatchGrace && !keepAliveStateAdvanced) {
    keepAliveMeta.keepAliveDeferredTicks += 1;
    keepAliveMetaDirty = true;
  }

  if (tightContention && firstPhase !== undefined) {
    keepAliveMeta.tightTurn = (firstPhase + 1) % phaseCosts.length;
    keepAliveMetaDirty = true;
  }

  // Dispatch intents precede dequeues. State commits the trackers and occurrence receipts together.
  // Keepalive commits sweep progress, rescue reconciliation, and the outbox in one record.
  let keepAliveMetaSaved = !keepAliveMetaDirty;
  if (keepAliveMetaDirty) {
    const freshConfig = await loadHubConfig(env);
    const freshById = configuredJobsById(freshConfig);
    keepAliveMeta.deferredDispatches = keepAliveMeta.deferredDispatches.filter((entry) =>
      isOccurrenceMatchingConfiguredJob(entry, freshById.get(entry.jobId)),
    );
    const activeTargetKeys = new Set(
      collectKeepAliveTargets(freshConfig).map((target) => keepAliveTargetKey(target.repo, target.workflow)),
    );
    try {
      await saveKeepAliveMeta(env, keepAliveMeta, activeTargetKeys);
      keepAliveMetaSaved = true;
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: "keepalive_meta_save_error",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  if (keepAliveMetaSaved && keepAliveStateAdvanced) {
    state.lastKeepAliveAt = keepAliveMeta.lastKeepAliveAt;
    state.keepAliveCursor = keepAliveMeta.keepAliveCursor;
    stateDirty = true;
  }

  if (stateDirty) {
    await reconcileStateWithFreshConfigBeforeSave(env, config, baseline, state, nowMs);
    await saveHubState(env, state, nowMs);
  }

  if (keepAliveMetaSaved && typeof env.STATE_KV.delete === "function") {
    try {
      const lastManifest = intentManifests.at(-1);
      if (lastManifest) {
        for (const manifest of intentManifests) {
          for (const key of cronIntentKeys(manifest.batch.batchId, manifest.intentCount)) {
            await env.STATE_KV.delete(key);
          }
        }
        const current = await env.STATE_KV.get<CronDispatchJournal>(CRON_DISPATCH_INTENT_KEY, "json");
        if (current?.batch.batchId === lastManifest.batch.batchId) {
          await env.STATE_KV.delete(CRON_DISPATCH_INTENT_KEY);
        }
      }
      if (checkpointToClean) {
        const current = await env.STATE_KV.get<CronDispatchJournal>(CRON_DISPATCH_CHECKPOINT_KEY, "json");
        if (current?.batch.batchId === checkpointToClean.batch.batchId) {
          await env.STATE_KV.delete(CRON_DISPATCH_CHECKPOINT_KEY);
        }
      }
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: "cron_dispatch_journal_cleanup_error",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  return {
    ok: true,
    dispatchedJobs: dispatchedJobIds,
    completedBatches,
    activeBatchesRemaining: state.activeBatches.length,
    kvWritten: stateDirty || (keepAliveMetaDirty && keepAliveMetaSaved),
    subrequestsUsed: budget.used,
  };
}
