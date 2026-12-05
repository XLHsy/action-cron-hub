import defaultJobsConfig from "../jobs.config.json";
import { parseCronExpression, validateTimeZone } from "./cron";
import { parseRepoSlug } from "./github";
import { validateSafeExtractRegex } from "./safe-regex";
import type { AppEnv, HubConfig, HubPersistedState, JobConfig, JobConfigInput } from "./types";

export const HUB_STATE_KV_KEY = "hub:state";
export const DYNAMIC_JOBS_KV_KEY = "config:jobs";
export const KEEPALIVE_META_KV_KEY = "hub:keepalive";
export const CRON_DISPATCH_JOURNAL_KEY = "hub:cron-dispatch-intent";
export const CRON_RECEIPT_PREFIX = "\0cron:";
export const CRON_JOURNAL_DONE_PREFIX = "\0jdone:";
export const RUN_CLAIM_PREFIX = "\0run:";
export const MAX_SAFE_SUBREQUESTS_PER_INVOCATION = 48;

export function cronItemIntentKey(batchId: string, index: number): string {
  return `${CRON_DISPATCH_JOURNAL_KEY}:${batchId}:${index}`;
}

export function cronIntentKeys(batchId: string, count = 0): string[] {
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_SAFE_SUBREQUESTS_PER_INVOCATION) return [];
  return Array.from({ length: count }, (_, index) => cronItemIntentKey(batchId, index));
}

/**
 * Maximum length (in UTF-8 bytes and characters) for newly written job IDs so
 * 4-byte Telegram callback prefixes (`run:`, `log:`, `tog:`, `del:`, `job:`)
 * stay within Telegram's 64-byte `callback_data` limit.
 */
export const MAX_JOB_ID_LENGTH = 60;

const FIRED_MAP_RETENTION_MS = 48 * 3600_000;
const UTF8_ENCODER = new TextEncoder();

export interface JobTargetIdentity {
  repo: string;
  workflow: string;
  ref?: string;
}

export function normalizeJobRef(ref?: string): string {
  return (ref || "main").trim() || "main";
}

export function normalizeJobGeneration(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

/**
 * Exact field-by-field target identity comparison (case-insensitive `repo`,
 * exact trimmed `workflow` and `ref`) without delimiter concatenation ambiguity.
 */
export function isSameJobTarget(a: JobTargetIdentity, b: JobTargetIdentity): boolean {
  return (
    a.repo.trim().toLowerCase() === b.repo.trim().toLowerCase() &&
    a.workflow.trim() === b.workflow.trim() &&
    normalizeJobRef(a.ref) === normalizeJobRef(b.ref)
  );
}

/**
 * Unambiguous serialized key for `(repo.toLowerCase(), workflow, ref)` lookups
 * so delimiters inside `workflow` or `ref` can never collide.
 */
export function jobTargetTupleKey(target: JobTargetIdentity): string {
  return JSON.stringify([
    target.repo.trim().toLowerCase(),
    target.workflow.trim(),
    normalizeJobRef(target.ref),
  ]);
}

/**
 * Unambiguous serialized key for canonical `(repo.toLowerCase(), workflow)` deduplication.
 */
export function workflowTargetTupleKey(repo: string, workflow: string): string {
  return JSON.stringify([repo.trim().toLowerCase(), workflow.trim()]);
}

export function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

/**
 * Allocates a collision-free job ID strictly bounded by `maxLength` characters/bytes,
 * truncating the base prefix before appending `-2`, `-3`, ... when needed.
 */
export function allocateCollisionSafeJobId(
  requestedId: string,
  usedIds: ReadonlySet<string>,
  maxLength = MAX_JOB_ID_LENGTH,
): string {
  const safeMax = Math.max(1, Math.floor(maxLength));
  const base = (requestedId.trim() || "job").slice(0, safeMax);
  if (!usedIds.has(base)) {
    return base;
  }

  let suffixNum = 2;
  while (true) {
    const suffix = `-${suffixNum}`;
    const prefixLen = Math.max(1, safeMax - suffix.length);
    const candidate = `${base.slice(0, prefixLen)}${suffix}`;
    if (!usedIds.has(candidate)) {
      return candidate;
    }
    suffixNum += 1;
  }
}

export function normalizeSingleJob(job: JobConfigInput, defaultTz: string, strict = false): JobConfig {
  if (!job || typeof job !== "object" || Array.isArray(job)) {
    throw new Error("Invalid job object");
  }
  if (
    typeof job.id !== "string" ||
    typeof job.repo !== "string" ||
    typeof job.workflow !== "string" ||
    typeof job.cron !== "string"
  ) {
    throw new Error("Job id, repo, workflow, and cron must be strings");
  }

  const id = job.id.trim();
  const repo = job.repo.trim();
  const workflow = job.workflow.trim();
  const cron = job.cron.trim().replace(/\s+/g, " ");

  if (!id || !/^[\w-]+$/.test(id)) {
    throw new Error(`Invalid job id "${job.id}" (use letters, digits, hyphens, underscores)`);
  }
  if (strict && (id.length > MAX_JOB_ID_LENGTH || utf8ByteLength(id) > MAX_JOB_ID_LENGTH)) {
    throw new Error(
      `Invalid job id "${id}" (maximum length is ${MAX_JOB_ID_LENGTH} bytes for Telegram callbacks)`,
    );
  }
  if (strict && !workflow) {
    throw new Error(`Invalid job workflow "${job.workflow}"`);
  }

  const opt = <T>(v: T | null | undefined): T | undefined =>
    !strict && v === null ? undefined : (v as T | undefined);
  const rawName = opt(job.name);
  const rawRef = opt(job.ref);
  const rawTz = opt(job.timezone);
  const rawRegex = opt(job.extractRegex);
  const rawRetries = opt(job.maxRetries);
  const rawTimeout = opt(job.timeoutMinutes);
  const rawKeepAlive = opt(job.keepAlive);
  const rawEnabled = opt(job.enabled);
  const rawInputs = opt(job.inputs);
  const generation = normalizeJobGeneration(job.generation);

  if (strict) {
    if (job.generation !== undefined && generation === undefined) {
      throw new Error("Job generation must be a positive safe integer");
    }
    if ([rawName, rawRef, rawTz, rawRegex].some((value) => value !== undefined && typeof value !== "string")) {
      throw new Error("Optional job string fields must be strings");
    }
    if (
      (rawRetries !== undefined &&
        (typeof rawRetries !== "number" || !Number.isInteger(rawRetries) || rawRetries < 0)) ||
      (rawTimeout !== undefined &&
        (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0))
    ) {
      throw new Error("Invalid numeric job field");
    }
    if ([rawKeepAlive, rawEnabled].some((value) => value !== undefined && typeof value !== "boolean")) {
      throw new Error("Job boolean flags must be booleans");
    }
    if (rawInputs !== undefined && (!rawInputs || typeof rawInputs !== "object" || Array.isArray(rawInputs))) {
      throw new Error("Job inputs must be an object");
    }
    if (rawRegex !== undefined) {
      const regexCheck = validateSafeExtractRegex(rawRegex);
      if (!regexCheck.ok) {
        throw new Error(`Invalid extractRegex: ${regexCheck.reason}`);
      }
    }
  }

  parseRepoSlug(repo);
  parseCronExpression(cron);
  const jobTz = rawTz?.trim() || defaultTz;
  validateTimeZone(jobTz);

  let inputs = rawInputs;
  if (rawInputs && typeof rawInputs === "object" && !Array.isArray(rawInputs)) {
    const keys = Object.keys(rawInputs).sort();
    if (strict) {
      for (const k of keys) {
        if (typeof rawInputs[k] !== "string") {
          throw new Error(`Job input "${k}" must be a string`);
        }
      }
    }
    inputs = keys.length ? Object.fromEntries(keys.map((k) => [k, rawInputs[k]!])) : undefined;
  }

  return {
    id,
    name: rawName?.trim() || id,
    repo,
    workflow,
    ref: rawRef?.trim() || "main",
    cron,
    timezone: jobTz,
    ...(inputs ? { inputs } : {}),
    maxRetries: rawRetries ?? 1,
    timeoutMinutes: rawTimeout ?? 75,
    keepAlive: rawKeepAlive ?? true,
    ...(rawRegex !== undefined ? { extractRegex: rawRegex } : {}),
    enabled: rawEnabled ?? true,
    ...(generation !== undefined ? { generation } : {}),
  };
}

export function areNormalizedJobsEquivalentWithoutId(a: JobConfig, b: JobConfig, defaultTz: string): boolean {
  const na = normalizeSingleJob(a, defaultTz, false);
  const nb = normalizeSingleJob(b, defaultTz, false);
  const aEmpty = typeof a.name !== "string" || !a.name.trim();
  const bEmpty = typeof b.name !== "string" || !b.name.trim();
  const sameName = na.name === nb.name || (bEmpty && na.name === na.id) || (aEmpty && nb.name === nb.id);
  return (
    sameName &&
    na.repo === nb.repo &&
    na.workflow === nb.workflow &&
    na.ref === nb.ref &&
    na.cron === nb.cron &&
    na.timezone === nb.timezone &&
    JSON.stringify(na.inputs ?? {}) === JSON.stringify(nb.inputs ?? {}) &&
    na.maxRetries === nb.maxRetries &&
    na.timeoutMinutes === nb.timeoutMinutes &&
    na.keepAlive === nb.keepAlive &&
    (na.extractRegex || undefined) === (nb.extractRegex || undefined) &&
    na.enabled === nb.enabled
  );
}

export function normalizeAndValidateConfig(
  raw: HubConfig,
  fallbackTz: string,
  strict = false,
): HubConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid configuration object");
  }
  const defaultTz = raw.timezone?.trim() || fallbackTz || "Asia/Shanghai";
  validateTimeZone(defaultTz);

  if (!Array.isArray(raw.jobs)) {
    throw new Error("Invalid configuration: `jobs` must be an array");
  }

  const seenIds = new Set<string>();
  const seenTargets = new Set<string>();
  const normalizedJobs: JobConfig[] = raw.jobs.map((job) => {
    const normalized = normalizeSingleJob(job, defaultTz, strict);
    const id = normalized.id;
    if (seenIds.has(id)) {
      throw new Error(`Duplicate job id "${id}" in configuration`);
    }
    seenIds.add(id);
    if (strict) {
      const targetKey = workflowTargetTupleKey(normalized.repo, normalized.workflow);
      if (seenTargets.has(targetKey)) {
        throw new Error(
          `Duplicate workflow target "${normalized.repo}#${normalized.workflow}" in configuration`,
        );
      }
      seenTargets.add(targetKey);
    }
    return normalized;
  });

  const jobGenerationCounter = normalizeJobGeneration(raw.jobGenerationCounter);
  const pendingCleanupJobIds = Array.isArray(raw.pendingCleanupJobIds)
    ? [...new Set(raw.pendingCleanupJobIds
        .filter((id) => typeof id === "string")
        .map((id) => id.trim())
        .filter((id) => /^[\w-]+$/.test(id)))]
    : [];

  return {
    title: raw.title?.trim() || "📋 GitHub Actions 定时任务战报",
    timezone: defaultTz,
    jobs: normalizedJobs,
    ...(jobGenerationCounter !== undefined ? { jobGenerationCounter } : {}),
    ...(pendingCleanupJobIds.length > 0 ? { pendingCleanupJobIds } : {}),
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

const LOADED_PAUSES = Symbol("loadedPauses");
type HubStateWithPauseSnapshot = HubPersistedState & {
  [LOADED_PAUSES]?: ReadonlySet<string>;
};

export async function loadHubState(
  env: AppEnv,
  options?: { includeStalePauses?: boolean },
): Promise<HubPersistedState> {
  const stored = await env.STATE_KV.get<Partial<HubPersistedState>>(HUB_STATE_KV_KEY, "json");
  const rawPauses: unknown = stored?.pausedJobs;
  let pausedJobs = Array.isArray(rawPauses)
    ? rawPauses.filter((id): id is string => typeof id === "string")
    : rawPauses && typeof rawPauses === "object"
      ? Object.keys(rawPauses).filter((id) => Object.getOwnPropertyDescriptor(rawPauses, id)?.value === true)
      : [];
  const generations = new Map<string, number>();
  for (const [id, value] of Object.entries(stored?.pausedJobGenerations ?? {})) {
    const generation = normalizeJobGeneration(value);
    if (generation !== undefined) generations.set(id, generation);
  }

  if (pausedJobs.length > 0 && !options?.includeStalePauses) {
    const config = await loadHubConfig(env);
    const pendingIds = new Set(config.pendingCleanupJobIds);
    const jobs = new Map(config.jobs.map((job) => [job.id, job] as const));
    pausedJobs = pausedJobs.filter((id) => {
      const generation = generations.get(id);
      return generation === undefined ? !pendingIds.has(id) : jobs.get(id)?.generation === generation;
    });
  }

  const pausedIds = new Set(pausedJobs);
  const pausedJobGenerations = Object.fromEntries(
    [...generations].filter(([id]) => pausedIds.has(id)),
  );
  const state: HubStateWithPauseSnapshot = {
    firedMap: stored?.firedMap ?? {},
    ...(stored?.firedJobGenerations ? { firedJobGenerations: stored.firedJobGenerations } : {}),
    pausedJobs,
    ...(Object.keys(pausedJobGenerations).length > 0 ? { pausedJobGenerations } : {}),
    activeBatches: Array.isArray(stored?.activeBatches) ? stored.activeBatches : [],
    latestRuns: stored?.latestRuns ?? {},
    lastKeepAliveAt: stored?.lastKeepAliveAt,
    keepAliveCursor:
      typeof stored?.keepAliveCursor === "number" && stored.keepAliveCursor >= 0
        ? Math.floor(stored.keepAliveCursor)
        : undefined,
    lastMissingPatAlertAt: stored?.lastMissingPatAlertAt,
    [LOADED_PAUSES]: pausedIds,
  };
  return state;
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

  const firedJobGenerations = Object.fromEntries(
    Object.entries(state.firedJobGenerations ?? {}).filter(([id]) => Object.hasOwn(prunedFiredMap, id)),
  );
  const pausedIds = new Set(state.pausedJobs);
  const pausedGenerations = new Map(
    Object.entries(state.pausedJobGenerations ?? {}).filter(([id]) => pausedIds.has(id)),
  );
  const loadedPauses = (state as HubStateWithPauseSnapshot)[LOADED_PAUSES];
  const newPauses = new Set(
    state.pausedJobs.filter((id) => !loadedPauses?.has(id) && !pausedGenerations.has(id)),
  );
  if (newPauses.size > 0) {
    const config = await loadHubConfig(env);
    for (const job of config.jobs) {
      if (newPauses.has(job.id) && job.generation !== undefined) {
        pausedGenerations.set(job.id, job.generation);
      }
    }
  }
  const nextState: HubPersistedState = {
    ...state,
    firedMap: prunedFiredMap,
    firedJobGenerations: Object.keys(firedJobGenerations).length > 0 ? firedJobGenerations : undefined,
    pausedJobGenerations: pausedGenerations.size > 0 ? Object.fromEntries(pausedGenerations) : undefined,
  };

  await env.STATE_KV.put(HUB_STATE_KV_KEY, JSON.stringify(nextState));
}
