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
/** Protects Cloudflare Workers Free plan's 50-subrequest ceiling even when 25+ repos are configured. */
const MAX_GITHUB_SETTLEMENTS_PER_INVOCATION = 10;

interface SubrequestBudget {
  settledOrFetched: number;
  maxAllowed: number;
}

function isItemSettled(item: JobRunTracker): boolean {
  return (
    item.status === "completed" ||
    item.status === "dispatch_failed" ||
    item.status === "missed" ||
    item.status === "timed_out"
  );
}

async function dispatchJobsIntoBatch(params: {
  pat: string;
  jobs: JobConfig[];
  source: "cron" | "telegram" | "http";
  label: string;
  nowMs: number;
  extraInputs?: Record<string, string>;
}): Promise<ActiveBatch> {
  const nowIso = new Date(params.nowMs).toISOString();
  const items: JobRunTracker[] = [];

  for (const job of params.jobs) {
    const mergedInputs =
      job.inputs || params.extraInputs
        ? { ...(job.inputs ?? {}), ...(params.extraInputs ?? {}) }
        : undefined;

    const ref = job.ref || "main";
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
    batchId: `${params.source}-${params.nowMs}-${crypto.randomUUID().slice(0, 8)}`,
    source: params.source,
    label: params.label,
    createdAt: nowIso,
    items,
  };
}

export async function triggerManualBatch(params: {
  env: AppEnv;
  jobs: JobConfig[];
  source: "telegram" | "http";
  extraInputs?: Record<string, string>;
  nowMs?: number;
}): Promise<{ ok: boolean; error?: string; batch: ActiveBatch }> {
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

  const batch = await dispatchJobsIntoBatch({
    pat: params.env.GITHUB_PAT,
    jobs: params.jobs,
    source: params.source,
    label,
    nowMs,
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

  return { ok: true, batch };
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
    budget.settledOrFetched >= budget.maxAllowed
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
    run = await findMatchingWorkflowRun({
      pat,
      repo: item.repo,
      workflow: item.workflow,
      ref: item.ref,
      dispatchedAtIso: item.dispatchedAt,
    });

    if (run) {
      item.runId = run.id;
      item.htmlUrl = run.html_url;
      item.startedAt = run.run_started_at ?? run.created_at;
      item.status = "running";
    } else {
      const elapsedSinceDispatch = nowMs - dispatchedMs;
      if (elapsedSinceDispatch >= REDELIVER_AFTER_MS && item.redeliverCount < 1) {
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

  budget.settledOrFetched += 1;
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
  const budget: SubrequestBudget = {
    settledOrFetched: 0,
    maxAllowed: MAX_GITHUB_SETTLEMENTS_PER_INVOCATION,
  };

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
  let fetchedCount = 0;
  const configuredTail = Math.min(Math.max(Number(env.LOG_TAIL_LINES || 4), 3), 12);

  for (const job of enabledJobs) {
    const cached = state.latestRuns[job.id];
    let run = null;

    if (fetchedCount < MAX_GITHUB_SETTLEMENTS_PER_INVOCATION) {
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
        fetchedCount < MAX_GITHUB_SETTLEMENTS_PER_INVOCATION
      ) {
        fetchedCount += 1;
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

export async function runKeepAliveSweep(
  env: AppEnv,
  config: HubConfig,
  nowMs = Date.now(),
): Promise<{
  checkedCount: number;
  rescued: Array<{ repo: string; workflow: string }>;
}> {
  if (!env.GITHUB_PAT) {
    return { checkedCount: 0, rescued: [] };
  }

  const seenKeys = new Set<string>();
  const rescued: Array<{ repo: string; workflow: string }> = [];

  for (const job of config.jobs) {
    if (job.enabled === false || job.keepAlive === false) continue;
    const key = `${job.repo}#${job.workflow}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const res = await ensureWorkflowActive({
      pat: env.GITHUB_PAT,
      repo: job.repo,
      workflow: job.workflow,
    });
    if (res.reEnabled) {
      rescued.push({ repo: job.repo, workflow: job.workflow });
    }
  }

  const state = await loadHubState(env);
  state.lastKeepAliveAt = new Date(nowMs).toISOString();
  await saveHubState(env, state, nowMs);

  return { checkedCount: seenKeys.size, rescued };
}

export interface ScheduledTickSummary {
  ok: boolean;
  dispatchedJobs: string[];
  completedBatches: number;
  activeBatchesRemaining: number;
  kvWritten: boolean;
}

export async function runScheduledTick(
  env: AppEnv,
  nowMs = Date.now(),
): Promise<ScheduledTickSummary> {
  if (!env.GITHUB_PAT) {
    console.error(
      JSON.stringify({ event: "scheduler_error", reason: "missing_github_pat" }),
    );
    await sendTelegramHtml(
      env,
      "❌ <b>action-cron-hub 告警</b>：未配置 <code>GITHUB_PAT</code> Secret，定时调度无法执行。",
    );
    return {
      ok: false,
      dispatchedJobs: [],
      completedBatches: 0,
      activeBatchesRemaining: 0,
      kvWritten: false,
    };
  }

  const config = await loadHubConfig(env);
  const state = await loadHubState(env);
  const pausedSet = new Set(state.pausedJobs);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";

  let stateDirty = false;
  const dueJobs: JobConfig[] = [];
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

    state.firedMap[job.id] = match.matchedEpochMinuteMs;
    batchMinuteMs = match.matchedEpochMinuteMs;
    dueJobs.push(job);
    stateDirty = true;
  }

  if (dueJobs.length > 0) {
    const labelTime = formatLocalDateTime(batchMinuteMs ?? nowMs, defaultTz);
    const batch = await dispatchJobsIntoBatch({
      pat: env.GITHUB_PAT,
      jobs: dueJobs,
      source: "cron",
      label: `${labelTime} (${defaultTz})`,
      nowMs,
    });
    state.activeBatches.push(batch);
    console.log(
      JSON.stringify({
        event: "cron_batch_dispatched",
        batchId: batch.batchId,
        jobs: dueJobs.map((j) => j.id),
      }),
    );
  }

  let completedBatches = 0;
  const budget: SubrequestBudget = {
    settledOrFetched: 0,
    maxAllowed: MAX_GITHUB_SETTLEMENTS_PER_INVOCATION,
  };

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

  // Run weekly keepalive sweep only on idle ticks so subrequest budget stays ample
  const lastKeepAliveMs = state.lastKeepAliveAt ? Date.parse(state.lastKeepAliveAt) : 0;
  if (
    dueJobs.length === 0 &&
    budget.settledOrFetched === 0 &&
    (!lastKeepAliveMs || nowMs - lastKeepAliveMs >= KEEPALIVE_INTERVAL_MS)
  ) {
    const seenKeys = new Set<string>();
    const rescued: string[] = [];

    for (const job of config.jobs) {
      if (job.enabled === false || job.keepAlive === false) continue;
      const key = `${job.repo}#${job.workflow}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const res = await ensureWorkflowActive({
        pat: env.GITHUB_PAT,
        repo: job.repo,
        workflow: job.workflow,
      });
      if (res.reEnabled) {
        rescued.push(`${job.name} (${job.repo})`);
      }
    }

    state.lastKeepAliveAt = new Date(nowMs).toISOString();
    stateDirty = true;

    if (rescued.length > 0) {
      await sendTelegramHtml(
        env,
        `🛡️ <b>60 天防休眠保活通知</b>\n已自动重新激活以下因仓库无提交而被 GitHub 停用的工作流：\n${rescued
          .map((r) => `• <code>${escapeHtml(r)}</code>`)
          .join("\n")}`,
      );
    }
  }

  if (stateDirty) {
    await saveHubState(env, state, nowMs);
  }

  return {
    ok: true,
    dispatchedJobs: dueJobs.map((j) => j.id),
    completedBatches,
    activeBatchesRemaining: state.activeBatches.length,
    kvWritten: stateDirty,
  };
}
