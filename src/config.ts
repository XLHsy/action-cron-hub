import defaultJobsConfig from "../jobs.config.json";
import { parseCronExpression, validateTimeZone } from "./cron";
import { parseRepoSlug } from "./github";
import type { AppEnv, HubConfig, HubPersistedState, JobConfig } from "./types";

export const HUB_STATE_KV_KEY = "hub:state";
export const DYNAMIC_JOBS_KV_KEY = "config:jobs";

const FIRED_MAP_RETENTION_MS = 48 * 3600_000;

export function normalizeAndValidateConfig(raw: HubConfig, fallbackTz: string): HubConfig {
  const defaultTz = raw.timezone?.trim() || fallbackTz || "Asia/Shanghai";
  validateTimeZone(defaultTz);

  if (!Array.isArray(raw.jobs)) {
    throw new Error("Invalid configuration: `jobs` must be an array");
  }

  const seenIds = new Set<string>();
  const normalizedJobs: JobConfig[] = raw.jobs.map((job) => {
    const id = job.id.trim();
    if (!id || !/^[\w-]+$/.test(id)) {
      throw new Error(`Invalid job id "${job.id}" (use letters, digits, hyphens, underscores)`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate job id "${id}" in configuration`);
    }
    seenIds.add(id);

    parseRepoSlug(job.repo);
    parseCronExpression(job.cron);
    const jobTz = job.timezone?.trim() || defaultTz;
    validateTimeZone(jobTz);

    return {
      ...job,
      id,
      name: job.name.trim() || id,
      repo: job.repo.trim(),
      workflow: job.workflow.trim(),
      ref: job.ref?.trim() || "main",
      cron: job.cron.trim(),
      timezone: jobTz,
      maxRetries: job.maxRetries ?? 1,
      timeoutMinutes: job.timeoutMinutes ?? 75,
      keepAlive: job.keepAlive ?? true,
      enabled: job.enabled ?? true,
    };
  });

  return {
    title: raw.title?.trim() || "📋 GitHub Actions 定时任务战报",
    timezone: defaultTz,
    jobs: normalizedJobs,
  };
}

/**
 * Loads job definitions. Supports an optional `config:jobs` JSON override in `STATE_KV`
 * so users can deploy private job schedules without modifying `jobs.config.json` in Git.
 */
export async function loadHubConfig(env: AppEnv): Promise<HubConfig> {
  const fallbackTz = env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const kvOverride = await env.STATE_KV.get(DYNAMIC_JOBS_KV_KEY);
  if (kvOverride) {
    const parsed = JSON.parse(kvOverride) as HubConfig;
    return normalizeAndValidateConfig(parsed, fallbackTz);
  }
  return normalizeAndValidateConfig(defaultJobsConfig as HubConfig, fallbackTz);
}

export async function loadHubState(env: AppEnv): Promise<HubPersistedState> {
  const stored = await env.STATE_KV.get<Partial<HubPersistedState>>(HUB_STATE_KV_KEY, "json");
  if (!stored) {
    return {
      firedMap: {},
      pausedJobs: [],
      activeBatches: [],
      latestRuns: {},
    };
  }

  return {
    firedMap: stored.firedMap ?? {},
    pausedJobs: Array.isArray(stored.pausedJobs) ? stored.pausedJobs : [],
    activeBatches: Array.isArray(stored.activeBatches) ? stored.activeBatches : [],
    latestRuns: stored.latestRuns ?? {},
    lastKeepAliveAt: stored.lastKeepAliveAt,
    keepAliveCursor:
      typeof stored.keepAliveCursor === "number" && stored.keepAliveCursor >= 0
        ? Math.floor(stored.keepAliveCursor)
        : undefined,
    lastMissingPatAlertAt: stored.lastMissingPatAlertAt,
  };
}

export async function saveHubState(
  env: AppEnv,
  state: HubPersistedState,
  nowMs = Date.now(),
): Promise<void> {
  const prunedFiredMap: Record<string, number> = {};
  for (const [jobId, firedMs] of Object.entries(state.firedMap)) {
    if (nowMs - firedMs <= FIRED_MAP_RETENTION_MS) {
      prunedFiredMap[jobId] = firedMs;
    }
  }

  const nextState: HubPersistedState = {
    ...state,
    firedMap: prunedFiredMap,
  };

  await env.STATE_KV.put(HUB_STATE_KV_KEY, JSON.stringify(nextState));
}
