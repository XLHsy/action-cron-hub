import defaultJobsConfig from "../jobs.config.json";
import { parseCronExpression, validateTimeZone } from "./cron";
import { parseRepoSlug } from "./github";
import type { AppEnv, HubConfig, HubPersistedState, JobConfig, JobConfigInput } from "./types";

export const HUB_STATE_KV_KEY = "hub:state";
export const DYNAMIC_JOBS_KV_KEY = "config:jobs";

const FIRED_MAP_RETENTION_MS = 48 * 3600_000;

export function normalizeSingleJob(job: JobConfigInput, defaultTz: string, strict = false): JobConfig {
  if (!job || typeof job !== "object" || Array.isArray(job)) throw new Error("Invalid job object");
  if (typeof job.id !== "string" || typeof job.repo !== "string" || typeof job.workflow !== "string" || typeof job.cron !== "string") throw new Error("Job id, repo, workflow, and cron must be strings");
  const id = job.id.trim(), repo = job.repo.trim(), workflow = job.workflow.trim(), cron = job.cron.trim().replace(/\s+/g, " ");
  if (!id || !/^[\w-]+$/.test(id)) throw new Error(`Invalid job id "${job.id}" (use letters, digits, hyphens, underscores)`);
  if (strict && !workflow) throw new Error(`Invalid job workflow "${job.workflow}"`);
  const opt = <T>(v: T | null | undefined): T | undefined => (!strict && v === null ? undefined : (v as T | undefined));
  const rawName = opt(job.name), rawRef = opt(job.ref), rawTz = opt(job.timezone), rawRegex = opt(job.extractRegex);
  const rawRetries = opt(job.maxRetries), rawTimeout = opt(job.timeoutMinutes), rawKeepAlive = opt(job.keepAlive), rawEnabled = opt(job.enabled), rawInputs = opt(job.inputs);
  if (strict) {
    if ([rawName, rawRef, rawTz, rawRegex].some((value) => value !== undefined && typeof value !== "string")) throw new Error("Optional job string fields must be strings");
    if ((rawRetries !== undefined && (typeof rawRetries !== "number" || !Number.isInteger(rawRetries) || rawRetries < 0)) || (rawTimeout !== undefined && (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0))) throw new Error("Invalid numeric job field");
    if ([rawKeepAlive, rawEnabled].some((value) => value !== undefined && typeof value !== "boolean")) throw new Error("Job boolean flags must be booleans");
    if (rawInputs !== undefined && (!rawInputs || typeof rawInputs !== "object" || Array.isArray(rawInputs))) throw new Error("Job inputs must be an object");
  }
  parseRepoSlug(repo); parseCronExpression(cron);
  const jobTz = rawTz?.trim() || defaultTz;
  validateTimeZone(jobTz);
  let inputs = rawInputs;
  if (rawInputs && typeof rawInputs === "object" && !Array.isArray(rawInputs)) {
    const keys = Object.keys(rawInputs).sort();
    if (strict) {
      for (const k of keys) if (typeof rawInputs[k] !== "string") throw new Error(`Job input "${k}" must be a string`);
    }
    inputs = keys.length ? Object.fromEntries(keys.map((k) => [k, rawInputs[k]!])) : undefined;
  }
  return {
    id, name: rawName?.trim() || id, repo, workflow, ref: rawRef?.trim() || "main", cron, timezone: jobTz,
    ...(inputs ? { inputs } : {}), maxRetries: rawRetries ?? 1, timeoutMinutes: rawTimeout ?? 75,
    keepAlive: rawKeepAlive ?? true, ...(rawRegex !== undefined ? { extractRegex: rawRegex } : {}), enabled: rawEnabled ?? true,
  };
}

export function areNormalizedJobsEquivalentWithoutId(a: JobConfig, b: JobConfig, defaultTz: string): boolean {
  const na = normalizeSingleJob(a, defaultTz, false), nb = normalizeSingleJob(b, defaultTz, false);
  const aEmpty = typeof a.name !== "string" || !a.name.trim(), bEmpty = typeof b.name !== "string" || !b.name.trim();
  const sameName = na.name === nb.name || (bEmpty && na.name === na.id) || (aEmpty && nb.name === nb.id);
  return sameName && na.repo === nb.repo && na.workflow === nb.workflow && na.ref === nb.ref && na.cron === nb.cron &&
    na.timezone === nb.timezone && JSON.stringify(na.inputs ?? {}) === JSON.stringify(nb.inputs ?? {}) &&
    na.maxRetries === nb.maxRetries && na.timeoutMinutes === nb.timeoutMinutes && na.keepAlive === nb.keepAlive &&
    (na.extractRegex || undefined) === (nb.extractRegex || undefined) && na.enabled === nb.enabled;
}

export function normalizeAndValidateConfig(raw: HubConfig, fallbackTz: string): HubConfig {
  const defaultTz = raw.timezone?.trim() || fallbackTz || "Asia/Shanghai";
  validateTimeZone(defaultTz);

  if (!Array.isArray(raw.jobs)) {
    throw new Error("Invalid configuration: `jobs` must be an array");
  }

  const seenIds = new Set<string>();
  const normalizedJobs: JobConfig[] = raw.jobs.map((job) => {
    const normalized = normalizeSingleJob(job, defaultTz);
    const id = normalized.id;
    if (seenIds.has(id)) {
      throw new Error(`Duplicate job id "${id}" in configuration`);
    }
    seenIds.add(id);
    return normalized;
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
  return (await loadHubConfigSnapshot(env)).config;
}

export async function loadHubConfigSnapshot(env: AppEnv): Promise<{ config: HubConfig; aiApplyFingerprint?: string }> {
  const fallbackTz = env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const kvOverride = await env.STATE_KV.get(DYNAMIC_JOBS_KV_KEY);
  if (kvOverride) {
    const parsed = JSON.parse(kvOverride) as HubConfig & { aiApplyFingerprint?: string };
    return {
      config: normalizeAndValidateConfig(parsed, fallbackTz),
      aiApplyFingerprint: parsed.aiApplyFingerprint,
    };
  }
  return { config: normalizeAndValidateConfig(defaultJobsConfig as HubConfig, fallbackTz) };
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
