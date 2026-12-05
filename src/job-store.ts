import {
  allocateCollisionSafeJobId,
  areNormalizedJobsEquivalentWithoutId,
  CRON_DISPATCH_JOURNAL_KEY,
  CRON_RECEIPT_PREFIX,
  cronIntentKeys,
  DYNAMIC_JOBS_KV_KEY,
  isSameJobTarget,
  KEEPALIVE_META_KV_KEY,
  loadHubConfig,
  loadHubState,
  MAX_JOB_ID_LENGTH,
  normalizeAndValidateConfig,
  normalizeSingleJob,
  RUN_CLAIM_PREFIX,
  saveHubState,
  workflowTargetTupleKey,
} from "./config";
import type {
  ActiveBatch,
  AppEnv,
  CronDispatchItemIntent,
  CronDispatchJournal,
  DiscoveredWorkflowCandidate,
  HubConfig,
  HubPersistedState,
  JobConfig,
  JobConfigInput,
} from "./types";

export interface UpsertManagedJobEntry {
  requestedId: string;
  finalId: string;
  job: JobConfig;
  action: "inserted" | "updated";
}

export interface UpsertManagedJobsResult {
  config: HubConfig;
  /** Assigned ID when upserting a single job; `undefined` for multi-item batches. */
  finalId?: string;
  /** Per-item assigned IDs in the same order as `incomingList`. */
  assignedIds: string[];
  /** Number of distinct persisted job IDs written by this operation. */
  writtenCount: number;
  results: UpsertManagedJobEntry[];
}

export interface UpsertManagedJobsOptions {
  /** Explicit existing job ID to update in-place when editing that job's own settings. */
  targetId?: string;
}

/**
 * Canonical case-insensitive deduplication key matching GitHub's `discoverUserWorkflows`
 * `managedKeys` format (`owner/repo.toLowerCase()#workflow`).
 */
export function normalizeWorkflowTargetKey(repo: string, workflow: string): string {
  return `${repo.trim().toLowerCase()}#${workflow.trim()}`;
}

/**
 * Returns every job ID present in `previousJobs` that was either removed from `nextJobs`
 * or retargeted to a different `(repo, workflow, ref)` identity.
 */
export function collectRemovedOrRetargetedJobIds(
  previousJobs: readonly JobConfig[],
  nextJobs: readonly JobConfig[],
): string[] {
  const nextById = new Map<string, JobConfig>();
  for (const job of nextJobs) {
    nextById.set(job.id, job);
  }
  const affected: string[] = [];
  for (const prev of previousJobs) {
    const next = nextById.get(prev.id);
    if (!next || !isSameJobTarget(prev, next)) {
      affected.push(prev.id);
    }
  }
  return affected;
}

interface ManagedConfigApplyOptions {
  nowMs: number;
  cleanupJobIds: Iterable<string>;
  fingerprint?: (config: HubConfig) => Promise<string>;
}

export async function persistManagedConfig(
  env: AppEnv,
  previous: HubConfig,
  next: HubConfig,
  apply?: ManagedConfigApplyOptions,
): Promise<HubConfig> {
  let jobGenerationCounter = previous.jobGenerationCounter ?? 0;
  const previousById = new Map<string, JobConfig>();
  for (const job of previous.jobs) {
    previousById.set(job.id, job);
    jobGenerationCounter = Math.max(jobGenerationCounter, job.generation ?? 0);
  }

  const jobs = next.jobs.map((job) => {
    const oldJob = previousById.get(job.id);
    const persisted = { ...job };
    if (oldJob && isSameJobTarget(oldJob, job)) {
      if (oldJob.generation === undefined) delete persisted.generation;
      else persisted.generation = oldJob.generation;
    } else {
      jobGenerationCounter = Math.max(Date.now(), jobGenerationCounter + 1);
      if (!Number.isSafeInteger(jobGenerationCounter)) {
        throw new Error("Job generation counter exhausted");
      }
      persisted.generation = jobGenerationCounter;
    }
    return persisted;
  });

  const affectedIds = collectRemovedOrRetargetedJobIds(previous.jobs, jobs);
  if (!apply && previous.pendingCleanupJobIds?.length) {
    await cleanupJobRuntimeState(env, previous.pendingCleanupJobIds);
  }
  const cleanupIds = apply
    ? [...new Set([...(previous.pendingCleanupJobIds ?? []), ...affectedIds, ...apply.cleanupJobIds])]
    : affectedIds;

  const config: HubConfig = {
    ...next,
    jobs,
    jobGenerationCounter: jobGenerationCounter || undefined,
    pendingCleanupJobIds: cleanupIds.length > 0 ? cleanupIds : undefined,
  };
  if (config.pendingCleanupJobIds === undefined) delete config.pendingCleanupJobIds;
  if (config.jobGenerationCounter === undefined) delete config.jobGenerationCounter;
  const persisted = apply?.fingerprint
    ? { ...config, aiApplyFingerprint: await apply.fingerprint(config) }
    : config;
  const snapshot = JSON.stringify(persisted, null, 2);
  await env.STATE_KV.put(DYNAMIC_JOBS_KV_KEY, snapshot);

  if (cleanupIds.length > 0) {
    await cleanupJobRuntimeState(env, cleanupIds, apply?.nowMs);
    if (apply) {
      try {
        if (await acknowledgeJobCleanup(env, snapshot, persisted)) delete config.pendingCleanupJobIds;
      } catch (err) {
        // A later tick can acknowledge completed cleanup if this write fails.
        console.warn(JSON.stringify({
          event: "job_cleanup_acknowledgment_failed",
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }
  }
  return config;
}

async function acknowledgeJobCleanup(env: AppEnv, snapshot: string, raw: HubConfig): Promise<boolean> {
  if (await env.STATE_KV.get(DYNAMIC_JOBS_KV_KEY) !== snapshot) return false;
  const acknowledged = { ...raw };
  delete acknowledged.pendingCleanupJobIds;
  await env.STATE_KV.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(acknowledged, null, 2));
  return true;
}

/**
 * Acknowledges pending cleanup on a subsequent tick. The snapshot check preserves
 * changes to the config document made while cleanup was in progress.
 */
export async function drainPendingJobCleanup(env: AppEnv, nowMs: number): Promise<boolean> {
  const snapshot = await env.STATE_KV.get(DYNAMIC_JOBS_KV_KEY);
  if (!snapshot) return false;

  const raw = JSON.parse(snapshot) as HubConfig;
  const { pendingCleanupJobIds } = normalizeAndValidateConfig(raw, env.DEFAULT_TIMEZONE || "Asia/Shanghai");
  if (!pendingCleanupJobIds?.length) return false;

  const result = await cleanupJobRuntimeState(env, pendingCleanupJobIds, nowMs);
  const acknowledged = await acknowledgeJobCleanup(env, snapshot, raw);
  return acknowledged || result.journalChanged || result.keepAliveChanged || result.stateChanged;
}

/**
 * Converts a discovered GitHub workflow candidate into a normalized `JobConfig`,
 * automatically avoiding short-ID collisions when multiple workflows come from the same repo.
 */
export function buildJobFromCandidate(
  cand: DiscoveredWorkflowCandidate,
  cron: string,
  usedIds: Set<string>,
): JobConfig {
  const repoBase = cand.repo.split("/")[1] || "job";
  const baseSlug =
    repoBase
      .toLowerCase()
      .replace(/-(?:daily-)?checkin$/i, "")
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 18) || "job";

  let id = baseSlug;
  if (usedIds.has(id)) {
    const wfSlug = cand.workflowFile
      .replace(/\.ya?ml$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 10);
    id = wfSlug ? `${baseSlug}-${wfSlug}`.slice(0, 26) : `${baseSlug}-2`;
  }
  if (usedIds.has(id)) {
    id = allocateCollisionSafeJobId(baseSlug, usedIds, MAX_JOB_ID_LENGTH);
  }
  usedIds.add(id);

  const displayName =
    cand.workflowName && !cand.workflowName.endsWith(".yml") && !cand.workflowName.endsWith(".yaml")
      ? cand.workflowName
      : repoBase;

  return {
    id,
    name: displayName,
    repo: cand.repo,
    workflow: cand.workflowFile,
    ref: cand.defaultBranch || "main",
    cron,
    keepAlive: true,
    maxRetries: 1,
  };
}

/**
 * Atomically adds or updates one or more job definitions in `STATE_KV` (`config:jobs`)
 * with strict write validation on incoming entries, O(N) canonical `repo#workflow`
 * deduplication, collision-safe ID allocation (never overwriting another repo), and
 * runtime cleanup whenever an existing job ID is retargeted to a different target.
 */
export async function upsertManagedJobs(
  env: AppEnv,
  incomingList: JobConfigInput[],
  options?: UpsertManagedJobsOptions,
): Promise<UpsertManagedJobsResult> {
  const current = await loadHubConfig(env);
  const fallbackTz = env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const defaultTz = current.timezone || fallbackTz;

  // When seeding a brand-new instance whose `config:jobs` KV is still empty (using placeholder `your-username/*` defaults),
  // replace the sample placeholder jobs cleanly on the user's first real import!
  const existingOverride = await env.STATE_KV.get(DYNAMIC_JOBS_KV_KEY);
  const baseJobs = existingOverride
    ? [...current.jobs]
    : current.jobs.filter((j) => !j.repo.startsWith("your-username/"));

  const explicitTargetId = options?.targetId?.trim() || undefined;
  if (explicitTargetId && incomingList.length !== 1) {
    throw new Error("targetId option is only supported when upserting a single job");
  }

  const usedIds = new Set<string>();
  const idToIndex = new Map<string, number>();
  const targetToIndices = new Map<string, number[]>();

  const registerIndex = (index: number, job: JobConfig): void => {
    usedIds.add(job.id);
    idToIndex.set(job.id, index);
    const key = workflowTargetTupleKey(job.repo, job.workflow);
    const list = targetToIndices.get(key);
    if (list) {
      list.push(index);
    } else {
      targetToIndices.set(key, [index]);
    }
  };

  const reindexTarget = (index: number, oldJob: JobConfig, newJob: JobConfig): void => {
    const oldKey = workflowTargetTupleKey(oldJob.repo, oldJob.workflow);
    const newKey = workflowTargetTupleKey(newJob.repo, newJob.workflow);
    if (oldKey === newKey) {
      return;
    }
    const oldList = targetToIndices.get(oldKey);
    if (oldList) {
      const nextOld = oldList.filter((i) => i !== index);
      if (nextOld.length > 0) targetToIndices.set(oldKey, nextOld);
      else targetToIndices.delete(oldKey);
    }
    const newList = targetToIndices.get(newKey);
    if (newList) {
      newList.push(index);
    } else {
      targetToIndices.set(newKey, [index]);
    }
  };

  for (let i = 0; i < baseJobs.length; i++) {
    registerIndex(i, baseJobs[i]!);
  }

  const results: UpsertManagedJobEntry[] = [];
  const incomingById = new Map<string, JobConfig>();

  for (const rawJob of incomingList) {
    if (!rawJob || typeof rawJob !== "object" || Array.isArray(rawJob)) {
      throw new Error("Invalid job object");
    }

    if (explicitTargetId) {
      const targetIdx = idToIndex.get(explicitTargetId);
      if (targetIdx === undefined) {
        throw new Error(`Target job "${explicitTargetId}" not found`);
      }
      // Allow editing an existing legacy over-long ID job's own settings when explicitly
      // targeted by `targetId`, while still enforcing strict validation on all other fields.
      const rawId = typeof rawJob.id === "string" ? rawJob.id.trim() : "";
      const validationInput =
        rawId === explicitTargetId && explicitTargetId.length > MAX_JOB_ID_LENGTH
          ? { ...rawJob, id: explicitTargetId.slice(0, MAX_JOB_ID_LENGTH) }
          : rawJob;
      const normalizedIncoming = normalizeSingleJob(validationInput, defaultTz, true);
      const incomingKey = workflowTargetTupleKey(
        normalizedIncoming.repo,
        normalizedIncoming.workflow,
      );
      const conflictingIdx = (targetToIndices.get(incomingKey) ?? []).find(
        (idx) => idx !== targetIdx,
      );
      if (conflictingIdx !== undefined) {
        throw new Error(
          `Workflow target "${normalizedIncoming.repo}#${normalizedIncoming.workflow}" is already managed by job "${baseJobs[conflictingIdx]!.id}"`,
        );
      }
      const previousJob = baseJobs[targetIdx]!;
      const updatedJob: JobConfig = { ...normalizedIncoming, id: explicitTargetId };
      baseJobs[targetIdx] = updatedJob;
      reindexTarget(targetIdx, previousJob, updatedJob);
      results.push({
        requestedId: rawId || normalizedIncoming.id,
        finalId: explicitTargetId,
        job: updatedJob,
        action: "updated",
      });
      continue;
    }

    // Strict write validation applies ONLY to incoming jobs so legacy persisted jobs
    // with old/over-long IDs or legacy `extractRegex` never block unrelated saves.
    const normalizedIncoming = normalizeSingleJob(rawJob, defaultTz, true);
    const requestedId = normalizedIncoming.id;
    const incomingKey = workflowTargetTupleKey(
      normalizedIncoming.repo,
      normalizedIncoming.workflow,
    );

    const sameTargetIndices = targetToIndices.get(incomingKey) ?? [];
    const idMatchIdx = idToIndex.get(requestedId);
    const idMatch = idMatchIdx === undefined ? undefined : baseJobs[idMatchIdx];
    const exactIdMatchIdx = idMatch && workflowTargetTupleKey(idMatch.repo, idMatch.workflow) === incomingKey
      ? idMatchIdx
      : undefined;

    if (sameTargetIndices.length > 1 && exactIdMatchIdx === undefined) {
      const existingIds = sameTargetIndices.map((idx) => baseJobs[idx]!.id).join(", ");
      throw new Error(
        `Ambiguous workflow target "${normalizedIncoming.repo}#${normalizedIncoming.workflow}" matches multiple existing jobs (${existingIds}); specify targetId or an existing job id`,
      );
    }

    const matchedIdx =
      exactIdMatchIdx !== undefined
        ? exactIdMatchIdx
        : sameTargetIndices.length === 1
          ? sameTargetIndices[0]!
          : -1;

    const finalId = matchedIdx >= 0
      ? baseJobs[matchedIdx]!.id
      : allocateCollisionSafeJobId(requestedId, usedIds, MAX_JOB_ID_LENGTH);
    const job: JobConfig = { ...normalizedIncoming, id: finalId };
    const comparable: JobConfig = {
      ...job,
      name: rawJob.name?.trim() || finalId,
      repo: job.repo.toLowerCase(),
    };
    const earlier = incomingById.get(finalId);
    if (earlier) {
      if (!areNormalizedJobsEquivalentWithoutId(earlier, comparable, defaultTz)) {
        throw new Error(`Conflicting batch entries for job "${finalId}"`);
      }
    } else {
      incomingById.set(finalId, comparable);
      if (matchedIdx >= 0) {
        baseJobs[matchedIdx] = job;
      } else {
        registerIndex(baseJobs.length, job);
        baseJobs.push(job);
      }
    }

    results.push({ requestedId, finalId, job, action: matchedIdx >= 0 ? "updated" : "inserted" });
  }

  // Final pass stays lenient (`strict = false`) so untouched legacy jobs are preserved cleanly.
  const validated = normalizeAndValidateConfig(
    {
      ...current,
      jobs: baseJobs,
    },
    fallbackTz,
    false,
  );

  const config = await persistManagedConfig(env, current, validated);
  const jobsById = new Map(config.jobs.map((job) => [job.id, job] as const));
  const distinctWrittenIds = new Set(results.map((entry) => entry.finalId));
  return {
    config,
    finalId: results.length === 1 ? results[0]!.finalId : undefined,
    assignedIds: results.map((entry) => entry.finalId),
    writtenCount: distinctWrittenIds.size,
    results: results.map((entry) => ({ ...entry, job: jobsById.get(entry.finalId)! })),
  };
}

/**
 * Replaces the full dynamic configuration in `STATE_KV` (`config:jobs`) with strict validation
 * and cleans up runtime state for any removed or retargeted job IDs.
 */
export async function replaceHubConfig(
  env: AppEnv,
  rawConfig: HubConfig,
): Promise<HubConfig> {
  const previous = await loadHubConfig(env);
  const fallbackTz = env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const validated = normalizeAndValidateConfig(rawConfig, fallbackTz, true);
  return persistManagedConfig(env, previous, validated);
}

/**
 * Adds or updates a single job definition dynamically inside `STATE_KV` (`config:jobs`).
 */
export async function upsertManagedJob(
  env: AppEnv,
  incoming: JobConfigInput,
  options?: UpsertManagedJobsOptions,
): Promise<HubConfig> {
  return (await upsertManagedJobs(env, [incoming], options)).config;
}

/**
 * Atomically adds or updates multiple job definitions in a single KV write,
 * deduplicating by case-insensitive `repo#workflow` and allocating collision-safe IDs.
 */
export async function upsertManagedJobsBatch(
  env: AppEnv,
  incomingList: JobConfigInput[],
): Promise<HubConfig> {
  return (await upsertManagedJobs(env, incomingList)).config;
}

/**
 * Removes persisted runtime state belonging to a deleted or retargeted job ID (`pausedJobs`,
 * `latestRuns`, `firedMap` + cron occurrence receipts, and tracked `activeBatches` items),
 * invalidating cached `pendingDigestChunks` on modified batches while preserving numeric
 * GitHub `runId` claim keys so historical runs are never re-adopted.
 */
export function cleanupRemovedJobState(
  state: HubPersistedState,
  jobId: string,
  nowMs = Date.now(),
  replacementGeneration?: number,
): boolean {
  let changed = false;
  const isOldGeneration = (generation?: number): boolean =>
    replacementGeneration === undefined || generation !== replacementGeneration;

  if (isOldGeneration(state.pausedJobGenerations?.[jobId])) {
    const nextPaused = state.pausedJobs.filter((id) => id !== jobId);
    if (nextPaused.length !== state.pausedJobs.length) {
      state.pausedJobs = nextPaused;
      changed = true;
    }
    if (state.pausedJobGenerations && Object.hasOwn(state.pausedJobGenerations, jobId)) {
      delete state.pausedJobGenerations[jobId];
      changed = true;
    }
  }

  if (Object.hasOwn(state.latestRuns, jobId) && isOldGeneration(state.latestRuns[jobId]?.generation)) {
    const removedLatest = state.latestRuns[jobId] as
      | (HubPersistedState["latestRuns"][string] & { runSource?: string })
      | undefined;
    if (
      removedLatest?.runSource === "scheduler" &&
      typeof removedLatest.runId === "number" &&
      Number.isSafeInteger(removedLatest.runId)
    ) {
      state.firedMap[`${RUN_CLAIM_PREFIX}${removedLatest.runId}`] = nowMs;
    }
    delete state.latestRuns[jobId];
    changed = true;
  }

  if (isOldGeneration(state.firedJobGenerations?.[jobId])) {
    if (Object.hasOwn(state.firedMap, jobId)) {
      delete state.firedMap[jobId];
      changed = true;
    }
    if (state.firedJobGenerations && Object.hasOwn(state.firedJobGenerations, jobId)) {
      delete state.firedJobGenerations[jobId];
      changed = true;
    }
    for (const key of Object.keys(state.firedMap)) {
      if (!key.startsWith(CRON_RECEIPT_PREFIX)) continue;
      const sepIdx = key.indexOf(":", CRON_RECEIPT_PREFIX.length);
      if (sepIdx > 0 && key.slice(sepIdx + 1) === jobId) {
        delete state.firedMap[key];
        changed = true;
      }
    }
  }

  const nextBatches: ActiveBatch[] = [];
  for (const batch of state.activeBatches) {
    const remainingItems = [];
    let batchModified = false;
    for (const item of batch.items) {
      if (item.jobId === jobId && isOldGeneration(item.generation)) {
        if (typeof item.runId === "number" && Number.isSafeInteger(item.runId)) {
          state.firedMap[`${RUN_CLAIM_PREFIX}${item.runId}`] = nowMs;
        }
        batchModified = true;
        changed = true;
      } else {
        remainingItems.push(item);
      }
    }
    if (remainingItems.length > 0) {
      if (batchModified) {
        const cleanedBatch = {
          ...batch,
          items: remainingItems,
        } as ActiveBatch & { pendingDigestChunks?: unknown };
        // Invalidate cached digest chunks so removed job logs cannot leak on retry delivery.
        delete cleanedBatch.pendingDigestChunks;
        nextBatches.push(cleanedBatch);
      } else {
        nextBatches.push(batch);
      }
    } else if (batch.items.length > 0) {
      changed = true;
    }
  }
  if (changed) {
    state.activeBatches = nextBatches;
  }

  return changed;
}

type ShouldCleanJob = (id: string, generation: unknown) => boolean;

async function pruneCronDispatchJournalForJobs(
  env: AppEnv,
  shouldClean: ShouldCleanJob,
): Promise<boolean> {
  const snapshot = await env.STATE_KV.get(CRON_DISPATCH_JOURNAL_KEY);
  if (!snapshot) return false;

  const raw = JSON.parse(snapshot) as CronDispatchJournal | null;
  if (
    !raw ||
    typeof raw !== "object" ||
    !raw.batch ||
    typeof raw.batch.batchId !== "string" ||
    !Array.isArray(raw.batch.items) ||
    !Array.isArray(raw.occurrences) ||
    raw.batch.items.length !== raw.occurrences.length
  ) {
    return false;
  }

  const keptItems: ActiveBatch["items"] = [];
  const keptOccurrences: CronDispatchJournal["occurrences"] = [];
  for (let i = 0; i < raw.occurrences.length; i++) {
    const occ = raw.occurrences[i]!;
    const item = raw.batch.items[i]!;
    if ((typeof occ?.jobId === "string" && shouldClean(occ.jobId, occ.generation)) ||
        shouldClean(item.jobId, item.generation)) {
      continue;
    }
    keptItems.push(item);
    keptOccurrences.push(occ);
  }

  const canDelete = typeof env.STATE_KV.delete === "function";
  const keys = cronIntentKeys(raw.batch.batchId, raw.intentCount);
  const intents = await Promise.all(keys.map(async (key) => ({
    key,
    intent: await env.STATE_KV.get<CronDispatchItemIntent>(key, "json"),
  })));
  let keptIntent = false;
  let intentsChanged = false;
  for (const { key, intent } of intents) {
    const { item, occurrence } = intent ?? {};
    if ((item && shouldClean(item.jobId, item.generation)) ||
        (occurrence && shouldClean(occurrence.jobId, occurrence.generation))) {
      if (canDelete) {
        await env.STATE_KV.delete(key);
        intentsChanged = true;
      }
    } else if (item && occurrence && typeof item.jobId === "string" &&
               item.jobId === occurrence.jobId && item.generation === occurrence.generation) {
      keptIntent = true;
    }
  }

  const deferredSuffix = raw.deferredSuffix?.filter(
    (occ) => typeof occ?.jobId !== "string" || !shouldClean(occ.jobId, occ.generation),
  );
  // Keep reservations for jobs that can still write their slots. Slot indices remain stable.
  const reservedJobs = raw.reservedJobs?.filter(
    (job) => typeof job?.jobId === "string" && !shouldClean(job.jobId, job.generation),
  );
  const deleteManifest = canDelete && keptOccurrences.length === 0 &&
    !deferredSuffix?.length && !keptIntent && !reservedJobs?.length;
  const pruneManifest = keptOccurrences.length !== raw.occurrences.length ||
    deferredSuffix?.length !== raw.deferredSuffix?.length ||
    reservedJobs?.length !== raw.reservedJobs?.length;

  if ((!deleteManifest && !pruneManifest) ||
      await env.STATE_KV.get(CRON_DISPATCH_JOURNAL_KEY) !== snapshot) {
    return intentsChanged;
  }

  if (deleteManifest) {
    await env.STATE_KV.delete(CRON_DISPATCH_JOURNAL_KEY);
  } else {
    await env.STATE_KV.put(
      CRON_DISPATCH_JOURNAL_KEY,
      JSON.stringify({
        ...raw,
        batch: { ...raw.batch, items: keptItems },
        occurrences: keptOccurrences,
        deferredSuffix,
        reservedJobs,
      }),
    );
  }
  return true;
}

async function pruneDeferredDispatchesForJobs(
  env: AppEnv,
  shouldClean: ShouldCleanJob,
): Promise<boolean> {
  const raw = await env.STATE_KV.get<Record<string, unknown>>(KEEPALIVE_META_KV_KEY, "json");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }

  let dirty = false;
  const nextMeta: Record<string, unknown> = { ...raw };

  if (Array.isArray(raw.deferredDispatches)) {
    const filtered = raw.deferredDispatches.filter(
      (entry) =>
        !(
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as { jobId?: unknown }).jobId === "string" &&
          shouldClean(
            (entry as { jobId: string }).jobId,
            (entry as { generation?: unknown }).generation,
          )
        ),
    );
    if (filtered.length !== raw.deferredDispatches.length) {
      nextMeta.deferredDispatches = filtered;
      dirty = true;
    }
  }

  if (Array.isArray(raw.deferredOverflow)) {
    const filtered = raw.deferredOverflow.filter(
      (entry) => !(Array.isArray(entry) && typeof entry[0] === "string" && shouldClean(entry[0], entry[5])),
    );
    if (filtered.length !== raw.deferredOverflow.length) {
      if (filtered.length > 0) {
        nextMeta.deferredOverflow = filtered;
      } else {
        delete nextMeta.deferredOverflow;
      }
      dirty = true;
    }
  }

  if (dirty) {
    await env.STATE_KV.put(KEEPALIVE_META_KV_KEY, JSON.stringify(nextMeta));
  }
  return dirty;
}

/**
 * Shared, retryable runtime cleanup for removed or retargeted job IDs.
 * Prunes the cron dispatch journal BEFORE clearing `hub:state` occurrence receipts
 * so an older journal entry can never resurrect deleted work on a subsequent tick.
 */
export async function cleanupJobRuntimeState(
  env: AppEnv,
  jobIds: Iterable<string>,
  nowMs = Date.now(),
): Promise<{ journalChanged: boolean; keepAliveChanged: boolean; stateChanged: boolean }> {
  const targetIds = new Set<string>();
  for (const id of jobIds) {
    const trimmed = id.trim();
    if (trimmed) targetIds.add(trimmed);
  }
  if (targetIds.size === 0) {
    return { journalChanged: false, keepAliveChanged: false, stateChanged: false };
  }

  const config = await loadHubConfig(env);
  const generations = new Map(config.jobs.map((job) => [job.id, job.generation] as const));
  const shouldClean: ShouldCleanJob = (id, generation) => {
    const currentGeneration = generations.get(id);
    return targetIds.has(id) && (currentGeneration === undefined || currentGeneration !== generation);
  };

  const journalChanged = await pruneCronDispatchJournalForJobs(env, shouldClean);
  const keepAliveChanged = await pruneDeferredDispatchesForJobs(env, shouldClean);

  // Read the stored pauses so cleanup can retire legacy and superseded entries.
  const current = await loadHubConfig(env);
  const currentGenerations = new Map(current.jobs.map((job) => [job.id, job.generation] as const));
  const state = await loadHubState(env, { includeStalePauses: true });
  let stateChanged = false;
  for (const jobId of targetIds) {
    if (cleanupRemovedJobState(state, jobId, nowMs, currentGenerations.get(jobId))) {
      stateChanged = true;
    }
  }
  if (stateChanged) {
    await saveHubState(env, state, nowMs);
  }

  return { journalChanged, keepAliveChanged, stateChanged };
}

export async function removeManagedJob(
  env: AppEnv,
  jobId: string,
): Promise<{ removed: boolean; config: HubConfig }> {
  const trimmedId = jobId.trim();
  const current = await loadHubConfig(env);
  const nextJobs = current.jobs.filter((j) => j.id !== trimmedId);
  const removed = nextJobs.length !== current.jobs.length;

  const config = removed || current.pendingCleanupJobIds?.length
    ? await persistManagedConfig(env, current, { ...current, jobs: nextJobs })
    : current;
  if (!removed && !current.pendingCleanupJobIds?.includes(trimmedId)) {
    // Legacy retries may have removed the job before pending cleanup was recorded.
    await cleanupJobRuntimeState(env, [trimmedId]);
  }

  return { removed, config };
}
