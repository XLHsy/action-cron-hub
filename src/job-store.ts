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
 * Derives a clean, collision-free `JobConfig` from a discovered GitHub workflow candidate.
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
    const candidateId = wfSlug ? `${baseSlug}-${wfSlug}`.slice(0, 26) : `${baseSlug}-2`;
    id = candidateId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseSlug}-${suffix++}`;
    }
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
 * Adds or updates a job definition dynamically inside `STATE_KV` (`config:jobs`)
 * without requiring a code edit or Wrangler redeployment.
 */
export async function upsertManagedJob(env: AppEnv, incoming: JobConfig): Promise<HubConfig> {
  const res = await upsertManagedJobsBatch(env, [incoming]);
  return res.config;
}

/**
 * Atomically upserts multiple job definitions in a single KV write.
 */
export async function upsertManagedJobsBatch(
  env: AppEnv,
  incomingList: JobConfig[],
): Promise<{ count: number; config: HubConfig }> {
  const current = await loadHubConfig(env);
  const fallbackTz = env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const updatedJobs = [...current.jobs];

  for (const incoming of incomingList) {
    const trimmedId = incoming.id.trim();
    const idx = updatedJobs.findIndex((j) => j.id === trimmedId);
    if (idx >= 0) {
      updatedJobs[idx] = incoming;
    } else {
      updatedJobs.push(incoming);
    }
  }

  const validated = normalizeAndValidateConfig(
    {
      ...current,
      jobs: updatedJobs,
    },
    fallbackTz,
  );

  await env.STATE_KV.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(validated, null, 2));
  return { count: incomingList.length, config: validated };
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
