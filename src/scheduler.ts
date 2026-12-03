import { loadHubConfig, loadHubState, saveHubState } from "./config";
import { didCronFireInWindow, formatLocalDateTime } from "./cron";
import {
  dispatchWorkflow,
  ensureWorkflowActive,
  fetchRunLogTail,
  findMatchingWorkflowRun,
  getLatestWorkflowRun,
  getWorkflowRun,
  rerunFailedJobs,
} from "./github";
import { escapeHtml, formatBatchDigestHtml, sendTelegramHtml } from "./telegram";
import type {
  ActiveBatch,
  AppEnv,
  HubConfig,
  HubPersistedState,
  JobConfig,
  JobRunTracker,
} from "./types";

const CRON_LOOKBACK_WINDOW_MS = 6 * 60_000;
const MIN_AGE_BEFORE_POLL_MS = 15_000;
const REDELIVER_AFTER_MS = 3 * 60_000;
const MISSED_GIVE_UP_AFTER_MS = 10 * 60_000;
const KEEPALIVE_INTERVAL_MS = 7 * 24 * 3600_000;
const MISSING_PAT_ALERT_INTERVAL_MS = 24 * 3600_000;
/**
 * Hard per-invocation external `fetch` ceiling (leaves 10-subrequest headroom below
 * Cloudflare Workers Free plan's 50-subrequest limit for Telegram notifications).
 */
export const MAX_SUBREQUESTS_PER_INVOCATION = 40;
/** Max unique workflows inspected in a single keepalive batch (<= 15 * 2 = 30 fetches). */
export const KEEPALIVE_BATCH_SIZE = 15;
/** Worst-case external `fetch` count inside `fetchRunLogTail` (jobs + redirect + blob). */
const LOG_TAIL_FETCH_COST = 3;

export interface SubrequestBudget {
  used: number;
  limit: number;
}

export function createSubrequestBudget(
  limit = MAX_SUBREQUESTS_PER_INVOCATION,
): SubrequestBudget {
  return { used: 0, limit };
}

function canSpendSubrequests(budget: SubrequestBudget, cost: number): boolean {
  return budget.used + cost <= budget.limit;
}

function spendSubrequests(budget: SubrequestBudget, cost: number): void {
  budget.used += cost;
}

function isItemSettled(item: JobRunTracker): boolean {
  return (
    item.status === "completed" ||
    item.status === "dispatch_failed" ||
    item.status === "missed" ||
    item.status === "timed_out"
  );
}

/** Run IDs already attributed to any tracked item, so one run is never matched twice. */
function collectClaimedRunIds(state: HubPersistedState): Set<number> {
  const ids = new Set<number>();
  for (const batch of state.activeBatches) {
    for (const item of batch.items) {
      if (typeof item.runId === "number") ids.add(item.runId);
    }
  }
  return ids;
}

async function dispatchJobsIntoBatch(params: {
  pat: string;
  jobs: JobConfig[];
  source: "cron" | "telegram" | "http";
  label: string;
  nowMs: number;
  budget: SubrequestBudget;
  extraInputs?: Record<string, string>;
}): Promise<{ batch: ActiveBatch; dispatchedJobIds: string[]; deferredJobs: JobConfig[] }> {
  const nowIso = new Date(params.nowMs).toISOString();
  const items: JobRunTracker[] = [];
  const dispatchedJobIds: string[] = [];
  const deferredJobs: JobConfig[] = [];

  for (let i = 0; i < params.jobs.length; i++) {
    const job = params.jobs[i]!;
    if (!canSpendSubrequests(params.budget, 1)) {
      deferredJobs.push(...params.jobs.slice(i));
      break;
    }
    spendSubrequests(params.budget, 1);

    const mergedInputs =
      job.inputs || params.extraInputs
        ? { ...(job.inputs ?? {}), ...(params.extraInputs ?? {}) }
        : undefined;

    const ref = job.ref || "main";
    dispatchedJobIds.push(job.id);
    try {
      const res = await dispatchWorkflow({
        pat: params.pat,
        repo: job.repo,
        workflow: job.workflow,
        ref,
        inputs: mergedInputs,
      });

      items.push({
        jobId: job.id,
        jobName: job.name,
        repo: job.repo,
        workflow: job.workflow,
        ref,
        inputs: mergedInputs,
        extractRegex: job.extractRegex,
        dispatchedAt: nowIso,
        status: res.ok ? "dispatched" : "dispatch_failed",
        conclusion: null,
        redeliverCount: 0,
        retryCount: 0,
        maxRetries: job.maxRetries ?? 1,
        timeoutMinutes: job.timeoutMinutes ?? 75,
        errorDetail: res.errorDetail,
      });
    } catch (err) {
      items.push({
        jobId: job.id,
        jobName: job.name,
        repo: job.repo,
        workflow: job.workflow,
        ref,
        inputs: mergedInputs,
        extractRegex: job.extractRegex,
        dispatchedAt: nowIso,
        status: "dispatch_failed",
        conclusion: null,
        redeliverCount: 0,
        retryCount: 0,
        maxRetries: job.maxRetries ?? 1,
        timeoutMinutes: job.timeoutMinutes ?? 75,
        errorDetail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    batch: {
      batchId: `${params.source}-${params.nowMs}-${crypto.randomUUID().slice(0, 8)}`,
      source: params.source,
      label: params.label,
      createdAt: nowIso,
      items,
    },
    dispatchedJobIds,
    deferredJobs,
  };
}

export async function triggerManualBatch(params: {
  env: AppEnv;
  jobs: JobConfig[];
  source: "telegram" | "http";
  extraInputs?: Record<string, string>;
  nowMs?: number;
}): Promise<{ ok: boolean; error?: string; batch: ActiveBatch; deferredCount?: number }> {
  const nowMs = params.nowMs ?? Date.now();
  const emptyBatch: ActiveBatch = {
    batchId: "none",
    source: params.source,
    label: "",
    createdAt: new Date(nowMs).toISOString(),
    items: [],
  };

  if (!params.env.GITHUB_PAT) {
    return { ok: false, error: "未配置 GITHUB_PAT Secret", batch: emptyBatch };
  }

  const config = await loadHubConfig(params.env);
  const defaultTz = config.timezone || params.env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const label = `${formatLocalDateTime(nowMs, defaultTz)} 手动触发`;
  const budget = createSubrequestBudget();

  const { batch, deferredJobs } = await dispatchJobsIntoBatch({
    pat: params.env.GITHUB_PAT,
    jobs: params.jobs,
    source: params.source,
    label,
    nowMs,
    budget,
    extraInputs: params.extraInputs,
  });

  const state = await loadHubState(params.env);
  if (batch.items.every(isItemSettled)) {
    const html = formatBatchDigestHtml(batch, config, params.env, nowMs);
    await sendTelegramHtml(params.env, html);
  } else {
    state.activeBatches.push(batch);
    await saveHubState(params.env, state, nowMs);
  }

  return {
    ok: true,
    batch,
    ...(deferredJobs.length > 0 ? { deferredCount: deferredJobs.length } : {}),
  };
}

async function pollSingleItem(
  item: JobRunTracker,
  batchCreatedAtMs: number,
  env: AppEnv,
  state: HubPersistedState,
  nowMs: number,
  budget: SubrequestBudget,
  bypassMinAge = false,
): Promise<void> {
  if (
    isItemSettled(item) ||
    !env.GITHUB_PAT ||
    !canSpendSubrequests(budget, 1)
  ) {
    return;
  }

  const dispatchedMs = Date.parse(item.dispatchedAt);
  if (!bypassMinAge && nowMs - dispatchedMs < MIN_AGE_BEFORE_POLL_MS) {
    return;
  }

  const pat = env.GITHUB_PAT;
  let run = null;

  if (!item.runId) {
    spendSubrequests(budget, 1);
    const lookup = await findMatchingWorkflowRun({
      pat,
      repo: item.repo,
      workflow: item.workflow,
      ref: item.ref,
      dispatchedAtIso: item.dispatchedAt,
      excludeRunIds: collectClaimedRunIds(state),
    });

    if (lookup.kind === "found") {
      run = lookup.run;
      item.runId = run.id;
      item.htmlUrl = run.html_url;
      item.startedAt = run.run_started_at ?? run.created_at;
      item.status = "running";
    } else if (lookup.kind === "error") {
      // GitHub lookup failed (5xx / rate limit). We do NOT know whether the run exists,
      // so never re-dispatch here — just wait for the next tick, bounded by the job timeout.
      if (nowMs - batchCreatedAtMs >= item.timeoutMinutes * 60_000) {
        item.status = "timed_out";
        item.completedAt = new Date(nowMs).toISOString();
        item.errorDetail = `查询 GitHub 运行记录持续失败（HTTP ${lookup.status}）且超过 ${item.timeoutMinutes} 分钟上限`;
      }
      return;
    } else {
      const elapsedSinceDispatch = nowMs - dispatchedMs;
      if (elapsedSinceDispatch >= REDELIVER_AFTER_MS && item.redeliverCount < 1) {
        if (!canSpendSubrequests(budget, 1)) {
          return;
        }
        spendSubrequests(budget, 1);
        const redeliver = await dispatchWorkflow({
          pat,
          repo: item.repo,
          workflow: item.workflow,
          ref: item.ref,
          inputs: item.inputs,
        });
        item.redeliverCount += 1;
        if (redeliver.ok) {
          item.dispatchedAt = new Date(nowMs).toISOString();
          console.log(
            JSON.stringify({
              event: "missed_run_redelivered",
              jobId: item.jobId,
              repo: item.repo,
            }),
          );
        } else {
          item.status = "dispatch_failed";
          item.errorDetail = redeliver.errorDetail;
        }
        return;
      }

      if (elapsedSinceDispatch >= MISSED_GIVE_UP_AFTER_MS) {
        item.status = "missed";
        item.completedAt = new Date(nowMs).toISOString();
        item.errorDetail = "触发后超 10 分钟 GitHub 未生成运行记录（已自动补发 1 次）";
        state.latestRuns[item.jobId] = {
          jobId: item.jobId,
          status: "missed",
          conclusion: null,
          finishedAt: item.completedAt,
          summary: item.errorDetail,
        };
      }
      return;
    }
  } else {
    spendSubrequests(budget, 1);
    run = await getWorkflowRun({
      pat,
      repo: item.repo,
      runId: item.runId,
    });
  }

  if (!run) {
    if (nowMs - batchCreatedAtMs >= item.timeoutMinutes * 60_000) {
      item.status = "timed_out";
      item.completedAt = new Date(nowMs).toISOString();
      item.errorDetail = `查询运行状态失败且超过 ${item.timeoutMinutes} 分钟上限`;
    }
    return;
  }

  item.htmlUrl = run.html_url;
  item.startedAt = run.run_started_at ?? run.created_at;

  if (run.status !== "completed") {
    item.status = "running";
    if (nowMs - batchCreatedAtMs >= item.timeoutMinutes * 60_000) {
      item.status = "timed_out";
      item.completedAt = new Date(nowMs).toISOString();
      item.errorDetail = `运行超过 ${item.timeoutMinutes} 分钟仍未结束`;
      state.latestRuns[item.jobId] = {
        jobId: item.jobId,
        runId: run.id,
        status: "timed_out",
        conclusion: null,
        finishedAt: item.completedAt,
        htmlUrl: item.htmlUrl,
        summary: item.errorDetail,
      };
    }
    return;
  }

  const isRetriableFailure =
    run.conclusion === "failure" || run.conclusion === "timed_out";

  if (isRetriableFailure && item.retryCount < item.maxRetries) {
    if (!canSpendSubrequests(budget, 1)) {
      return;
    }
    spendSubrequests(budget, 1);
    const rerunTriggered = await rerunFailedJobs({
      pat,
      repo: item.repo,
      runId: run.id,
    });
    if (rerunTriggered) {
      item.retryCount += 1;
      item.status = "running";
      item.conclusion = null;
      item.dispatchedAt = new Date(nowMs).toISOString();
      console.log(
        JSON.stringify({
          event: "failed_job_auto_retried",
          jobId: item.jobId,
          runId: run.id,
          retryCount: item.retryCount,
        }),
      );
      return;
    }
  }

  if (!canSpendSubrequests(budget, LOG_TAIL_FETCH_COST)) {
    // Defer settling to the next tick so we can fetch logs without exceeding subrequest limits.
    return;
  }
  spendSubrequests(budget, LOG_TAIL_FETCH_COST);

  item.status = "completed";
  item.conclusion = run.conclusion;
  item.completedAt = run.updated_at;

  const configuredTail = Number(env.LOG_TAIL_LINES || 4);
  const digestLines =
    run.conclusion === "success"
      ? Math.min(Math.max(configuredTail, 3), 15)
      : 12;

  item.logSummary = await fetchRunLogTail({
    pat,
    repo: item.repo,
    runId: run.id,
    maxLines: digestLines,
    forDigest: true,
    extractRegex: item.extractRegex,
  });

  const startMs = Date.parse(item.startedAt);
  const endMs = Date.parse(item.completedAt);
  const durationSeconds =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
      ? (endMs - startMs) / 1000
      : undefined;

  state.latestRuns[item.jobId] = {
    jobId: item.jobId,
    runId: run.id,
    status: "completed",
    conclusion: item.conclusion,
    finishedAt: item.completedAt,
    durationSeconds,
    htmlUrl: item.htmlUrl,
    summary: item.logSummary,
  };
}

/**
 * Immediately polls any active batches when the user clicks `[🔄 刷新同步]`
 * in Telegram or Web UI so manual triggers settle without waiting for the 5-min cron.
 */
export async function syncActiveBatchesNow(
  env: AppEnv,
  nowMs = Date.now(),
): Promise<{ completedBatches: number; activeRemaining: number }> {
  const state = await loadHubState(env);
  if (state.activeBatches.length === 0 || !env.GITHUB_PAT) {
    return { completedBatches: 0, activeRemaining: state.activeBatches.length };
  }

  const config = await loadHubConfig(env);
  const budget = createSubrequestBudget();

  let completedBatches = 0;
  const remaining: ActiveBatch[] = [];
  for (const batch of state.activeBatches) {
    const createdAtMs = Date.parse(batch.createdAt);
    for (const item of batch.items) {
      await pollSingleItem(item, createdAtMs, env, state, nowMs, budget, true);
    }
    if (batch.items.every(isItemSettled)) {
      const digestHtml = formatBatchDigestHtml(batch, config, env, nowMs);
      await sendTelegramHtml(env, digestHtml);
      spendSubrequests(budget, 1);
      completedBatches += 1;
    } else {
      remaining.push(batch);
    }
  }

  state.activeBatches = remaining;
  await saveHubState(env, state, nowMs);
  return { completedBatches, activeRemaining: remaining.length };
}

/**
 * Builds an on-demand N-in-1 Consolidated Digest across all enabled jobs using
 * their latest GitHub Actions runs (caching extracted log summaries in `hub:state`).
 */
export async function generateLiveDigestHtml(
  env: AppEnv,
  nowMs = Date.now(),
  forceRefreshLogs = false,
): Promise<string> {
  const config = await loadHubConfig(env);
  const state = await loadHubState(env);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";

  if (!env.GITHUB_PAT) {
    return "❌ 未配置 <code>GITHUB_PAT</code> Secret，无法拉取实时战报。";
  }

  const enabledJobs = config.jobs.filter((j) => j.enabled !== false);
  const items: JobRunTracker[] = [];
  let stateUpdated = false;
  const budget = createSubrequestBudget();
  const configuredTail = Math.min(Math.max(Number(env.LOG_TAIL_LINES || 4), 3), 12);

  for (const job of enabledJobs) {
    const cached = state.latestRuns[job.id];
    let run = null;

    if (canSpendSubrequests(budget, 1)) {
      spendSubrequests(budget, 1);
      run = await getLatestWorkflowRun({
        pat: env.GITHUB_PAT,
        repo: job.repo,
        workflow: job.workflow,
      });
    }

    if (run) {
      const canReuseCachedSummary =
        !forceRefreshLogs &&
        cached &&
        cached.runId === run.id &&
        typeof cached.summary === "string" &&
        cached.summary.length > 0;

      let summary = cached?.summary ?? "";
      if (
        !canReuseCachedSummary &&
        run.status === "completed" &&
        canSpendSubrequests(budget, LOG_TAIL_FETCH_COST)
      ) {
        spendSubrequests(budget, LOG_TAIL_FETCH_COST);
        summary = await fetchRunLogTail({
          pat: env.GITHUB_PAT,
          repo: job.repo,
          runId: run.id,
          maxLines: run.conclusion === "success" ? configuredTail : 10,
          forDigest: true,
          extractRegex: job.extractRegex,
        });

        const t0 = Date.parse(run.run_started_at ?? run.created_at);
        const t1 = Date.parse(run.updated_at);
        state.latestRuns[job.id] = {
          jobId: job.id,
          runId: run.id,
          status: "completed",
          conclusion: run.conclusion,
          finishedAt: run.updated_at,
          durationSeconds: Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0 ? (t1 - t0) / 1000 : undefined,
          htmlUrl: run.html_url,
          summary,
        };
        stateUpdated = true;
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
        logSummary: summary,
      });
    } else if (cached) {
      items.push({
        jobId: job.id,
        jobName: job.name,
        repo: job.repo,
        workflow: job.workflow,
        ref: job.ref || "main",
        dispatchedAt: cached.finishedAt,
        startedAt: cached.finishedAt,
        completedAt: cached.durationSeconds !== undefined
          ? new Date(Date.parse(cached.finishedAt) + cached.durationSeconds * 1000).toISOString()
          : cached.finishedAt,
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

  if (stateUpdated) {
    await saveHubState(env, state, nowMs);
  }

  const syntheticBatch: ActiveBatch = {
    batchId: `snapshot-${nowMs}`,
    source: "telegram",
    label: `${formatLocalDateTime(nowMs, defaultTz)} 实时快照`,
    createdAt: new Date(nowMs).toISOString(),
    items,
  };

  return formatBatchDigestHtml(syntheticBatch, config, env, nowMs);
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
  rescued: Array<{ name: string; repo: string; workflow: string }>;
}

function collectKeepAliveTargets(config: HubConfig): KeepAliveTarget[] {
  const seenKeys = new Set<string>();
  const targets: KeepAliveTarget[] = [];
  for (const job of config.jobs) {
    if (job.enabled === false || job.keepAlive === false) continue;
    const key = `${job.repo}#${job.workflow}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    targets.push({ name: job.name, repo: job.repo, workflow: job.workflow });
  }
  return targets;
}

/**
 * Inspects up to `batchSize` unique workflows (bounded by `budget`), advancing
 * `state.keepAliveCursor` across ticks for large fleets and ALWAYS recording
 * `state.lastKeepAliveAt` even if checks fail so outages never trigger 5-minute loops.
 */
async function executeKeepAliveBatch(params: {
  pat: string;
  config: HubConfig;
  state: HubPersistedState;
  nowMs: number;
  budget: SubrequestBudget;
  batchSize?: number;
}): Promise<KeepAliveSweepResult> {
  const targets = collectKeepAliveTargets(params.config);
  const batchSize = Math.max(1, params.batchSize ?? KEEPALIVE_BATCH_SIZE);
  const rescued: Array<{ name: string; repo: string; workflow: string }> = [];

  if (targets.length === 0) {
    params.state.keepAliveCursor = undefined;
    params.state.lastKeepAliveAt = new Date(params.nowMs).toISOString();
    return { checkedCount: 0, totalTargets: 0, remainingCount: 0, failedCount: 0, rescued };
  }

  const startIndex =
    typeof params.state.keepAliveCursor === "number" &&
    params.state.keepAliveCursor > 0 &&
    params.state.keepAliveCursor < targets.length
      ? params.state.keepAliveCursor
      : 0;

  let checkedCount = 0;
  let failedCount = 0;

  try {
    for (
      let i = startIndex;
      i < targets.length && checkedCount < batchSize;
      i++
    ) {
      if (!canSpendSubrequests(params.budget, 2)) {
        break;
      }
      const target = targets[i]!;
      checkedCount += 1;

      try {
        const res = await ensureWorkflowActive({
          pat: params.pat,
          repo: target.repo,
          workflow: target.workflow,
        });
        spendSubrequests(params.budget, res.subrequestsUsed);
        if (res.failed) {
          failedCount += 1;
        } else if (res.reEnabled) {
          rescued.push({
            name: target.name,
            repo: target.repo,
            workflow: target.workflow,
          });
        }
      } catch (err) {
        spendSubrequests(params.budget, 2);
        failedCount += 1;
        console.warn(
          JSON.stringify({
            event: "keepalive_check_error",
            repo: target.repo,
            workflow: target.workflow,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
  } finally {
    const nextCursor = startIndex + checkedCount;
    const allFailed = checkedCount > 0 && failedCount === checkedCount;
    const reachedEnd = nextCursor >= targets.length;

    if (reachedEnd || allFailed) {
      params.state.keepAliveCursor = undefined;
    } else if (checkedCount > 0) {
      params.state.keepAliveCursor = nextCursor;
    }
    // Always record timestamp (even on partial or full failure) to prevent 5-minute retry storms.
    params.state.lastKeepAliveAt = new Date(params.nowMs).toISOString();
  }

  const remainingCount =
    typeof params.state.keepAliveCursor === "number"
      ? Math.max(0, targets.length - params.state.keepAliveCursor)
      : 0;

  return {
    checkedCount,
    totalTargets: targets.length,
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

  const state = await loadHubState(env);
  const budget = createSubrequestBudget(options?.budgetLimit ?? MAX_SUBREQUESTS_PER_INVOCATION);
  try {
    return await executeKeepAliveBatch({
      pat: env.GITHUB_PAT,
      config,
      state,
      nowMs,
      budget,
      batchSize: options?.batchSize,
    });
  } finally {
    await saveHubState(env, state, nowMs);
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

export async function runScheduledTick(
  env: AppEnv,
  nowMs = Date.now(),
  options?: { subrequestLimit?: number; keepAliveBatchSize?: number },
): Promise<ScheduledTickSummary> {
  if (!env.GITHUB_PAT) {
    console.error(
      JSON.stringify({ event: "scheduler_error", reason: "missing_github_pat" }),
    );
    let kvWritten = false;
    if (env.TG_BOT_TOKEN && env.TG_CHAT_ID) {
      const state = await loadHubState(env);
      const lastAlertMs = state.lastMissingPatAlertAt
        ? Date.parse(state.lastMissingPatAlertAt)
        : 0;
      if (!lastAlertMs || nowMs - lastAlertMs >= MISSING_PAT_ALERT_INTERVAL_MS) {
        await sendTelegramHtml(
          env,
          "❌ <b>action-cron-hub 告警</b>：未配置 <code>GITHUB_PAT</code> Secret，定时调度无法执行（24 小时内仅提醒一次）。",
        );
        state.lastMissingPatAlertAt = new Date(nowMs).toISOString();
        await saveHubState(env, state, nowMs);
        kvWritten = true;
      }
    }
    return {
      ok: false,
      dispatchedJobs: [],
      completedBatches: 0,
      activeBatchesRemaining: 0,
      kvWritten,
    };
  }

  const config = await loadHubConfig(env);
  const state = await loadHubState(env);
  const pausedSet = new Set(state.pausedJobs);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const budget = createSubrequestBudget(options?.subrequestLimit ?? MAX_SUBREQUESTS_PER_INVOCATION);

  let stateDirty = false;
  if (state.lastMissingPatAlertAt) {
    state.lastMissingPatAlertAt = undefined;
    stateDirty = true;
  }

  const dueJobs: Array<{ job: JobConfig; matchedMinuteMs: number }> = [];
  let batchMinuteMs: number | null = null;

  const windowStartMs = nowMs - CRON_LOOKBACK_WINDOW_MS;
  for (const job of config.jobs) {
    if (job.enabled === false || pausedSet.has(job.id)) {
      continue;
    }

    const jobTz = job.timezone || defaultTz;
    const match = didCronFireInWindow(job.cron, jobTz, windowStartMs, nowMs);
    if (!match.fired || match.matchedEpochMinuteMs === null) {
      continue;
    }

    if (state.firedMap[job.id] === match.matchedEpochMinuteMs) {
      continue;
    }

    batchMinuteMs = match.matchedEpochMinuteMs;
    dueJobs.push({ job, matchedMinuteMs: match.matchedEpochMinuteMs });
  }

  const dispatchedJobIds: string[] = [];
  if (dueJobs.length > 0) {
    const labelTime = formatLocalDateTime(batchMinuteMs ?? nowMs, defaultTz);
    const dispatchRes = await dispatchJobsIntoBatch({
      pat: env.GITHUB_PAT,
      jobs: dueJobs.map((d) => d.job),
      source: "cron",
      label: `${labelTime} (${defaultTz})`,
      nowMs,
      budget,
    });

    const dispatchedSet = new Set(dispatchRes.dispatchedJobIds);
    for (const d of dueJobs) {
      if (dispatchedSet.has(d.job.id)) {
        state.firedMap[d.job.id] = d.matchedMinuteMs;
        dispatchedJobIds.push(d.job.id);
      }
    }

    if (dispatchRes.batch.items.length > 0) {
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

  let completedBatches = 0;

  if (state.activeBatches.length > 0) {
    const remainingBatches: ActiveBatch[] = [];
    for (const batch of state.activeBatches) {
      const createdAtMs = Date.parse(batch.createdAt);
      for (const item of batch.items) {
        await pollSingleItem(item, createdAtMs, env, state, nowMs, budget, false);
      }

      if (batch.items.every(isItemSettled)) {
        const digestHtml = formatBatchDigestHtml(batch, config, env, nowMs);
        await sendTelegramHtml(env, digestHtml);
        spendSubrequests(budget, 1);
        completedBatches += 1;
        console.log(
          JSON.stringify({
            event: "batch_digest_sent",
            batchId: batch.batchId,
            totalItems: batch.items.length,
          }),
        );
      } else {
        remainingBatches.push(batch);
      }
    }
    state.activeBatches = remainingBatches;
    stateDirty = true;
  }

  // Run weekly keepalive sweep in batches only on idle ticks so subrequest budget stays ample
  const hasKeepAliveTargets = config.jobs.some(
    (j) => j.enabled !== false && j.keepAlive !== false,
  );
  const lastKeepAliveMs = state.lastKeepAliveAt ? Date.parse(state.lastKeepAliveAt) : 0;
  const keepAliveDue =
    (state.keepAliveCursor ?? 0) > 0 ||
    !lastKeepAliveMs ||
    nowMs - lastKeepAliveMs >= KEEPALIVE_INTERVAL_MS;

  if (
    hasKeepAliveTargets &&
    dispatchedJobIds.length === 0 &&
    budget.used === 0 &&
    canSpendSubrequests(budget, 2) &&
    keepAliveDue
  ) {
    const sweep = await executeKeepAliveBatch({
      pat: env.GITHUB_PAT,
      config,
      state,
      nowMs,
      budget,
      batchSize: options?.keepAliveBatchSize,
    });
    stateDirty = true;

    if (sweep.rescued.length > 0) {
      await sendTelegramHtml(
        env,
        `🛡️ <b>60 天防休眠保活通知</b>\n已自动重新激活以下因仓库无提交而被 GitHub 停用的工作流：\n${sweep.rescued
          .map((r) => `• <code>${escapeHtml(`${r.name} (${r.repo})`)}</code>`)
          .join("\n")}`,
      );
      spendSubrequests(budget, 1);
    }
  }

  if (stateDirty) {
    await saveHubState(env, state, nowMs);
  }

  return {
    ok: true,
    dispatchedJobs: dispatchedJobIds,
    completedBatches,
    activeBatchesRemaining: state.activeBatches.length,
    kvWritten: stateDirty,
    subrequestsUsed: budget.used,
  };
}
