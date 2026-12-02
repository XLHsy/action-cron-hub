import {
  DYNAMIC_JOBS_KV_KEY,
  loadHubConfig,
  loadHubState,
  normalizeAndValidateConfig,
  saveHubState,
} from "./config";
import type {
  AppEnv,
  DiscoveredWorkflowCandidate,
  HubConfig,
  JobConfig,
} from "./types";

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
  let suffix = 2;
  while (usedIds.has(id)) {
    id = `${baseSlug}-${suffix}`;
    suffix += 1;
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
 * Adds or updates a single job definition dynamically inside `STATE_KV` (`config:jobs`).
 */
export async function upsertManagedJob(env: AppEnv, incoming: JobConfig): Promise<HubConfig> {
  return upsertManagedJobsBatch(env, [incoming]);
}

/**
 * Atomically adds or updates multiple job definitions in a single KV write,
 * deduplicating by `id` or `repo#workflow`.
 */
export async function upsertManagedJobsBatch(
  env: AppEnv,
  incomingList: JobConfig[],
): Promise<HubConfig> {
  const current = await loadHubConfig(env);
  const fallbackTz = env.DEFAULT_TIMEZONE || "Asia/Shanghai";

  // When seeding a brand-new instance whose `config:jobs` KV is still empty (using placeholder `your-username/*` defaults),
  // replace the sample placeholder jobs cleanly on the user's first real import!
  const existingOverride = await env.STATE_KV.get(DYNAMIC_JOBS_KV_KEY);
  const baseJobs = existingOverride
    ? [...current.jobs]
    : current.jobs.filter((j) => !j.repo.startsWith("your-username/"));

  const usedIds = new Set(baseJobs.map((j) => j.id));

  for (const rawJob of incomingList) {
    const trimmedId = rawJob.id.trim();
    const byRepoWfIdx = baseJobs.findIndex(
      (j) => j.repo === rawJob.repo.trim() && j.workflow === rawJob.workflow.trim(),
    );
    const byIdIdx = baseJobs.findIndex((j) => j.id === trimmedId);

    if (byRepoWfIdx >= 0) {
      baseJobs[byRepoWfIdx] = { ...rawJob, id: baseJobs[byRepoWfIdx]!.id };
    } else if (byIdIdx >= 0) {
      baseJobs[byIdIdx] = rawJob;
    } else {
      let safeId = trimmedId || "job";
      let n = 2;
      while (usedIds.has(safeId)) {
        safeId = `${trimmedId}-${n}`;
        n += 1;
      }
      usedIds.add(safeId);
      baseJobs.push({ ...rawJob, id: safeId });
    }
  }

  const validated = normalizeAndValidateConfig(
    {
      ...current,
      jobs: baseJobs,
    },
    fallbackTz,
  );

  await env.STATE_KV.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(validated, null, 2));
  return validated;
}

export async function removeManagedJob(
  env: AppEnv,
  jobId: string,
): Promise<{ removed: boolean; config: HubConfig }> {
  const current = await loadHubConfig(env);
  const nextJobs = current.jobs.filter((j) => j.id !== jobId);
  if (nextJobs.length === current.jobs.length) {
    return { removed: false, config: current };
  }

  const nextConfig: HubConfig = {
    ...current,
    jobs: nextJobs,
  };
  await env.STATE_KV.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(nextConfig, null, 2));

  const state = await loadHubState(env);
  state.pausedJobs = state.pausedJobs.filter((id) => id !== jobId);
  await saveHubState(env, state);

  return { removed: true, config: nextConfig };
}
