import {
  DYNAMIC_JOBS_KV_KEY,
  loadHubConfig,
  loadHubState,
  normalizeAndValidateConfig,
  saveHubState,
} from "./config";
import type { AppEnv, HubConfig, JobConfig } from "./types";

/**
 * Adds or updates a job definition dynamically inside `STATE_KV` (`config:jobs`)
 * without requiring a code edit or Wrangler redeployment.
 */
export async function upsertManagedJob(env: AppEnv, incoming: JobConfig): Promise<HubConfig> {
  const current = await loadHubConfig(env);
  const fallbackTz = env.DEFAULT_TIMEZONE || "Asia/Shanghai";

  const idx = current.jobs.findIndex((j) => j.id === incoming.id.trim());
  const updatedJobs = [...current.jobs];
  if (idx >= 0) {
    updatedJobs[idx] = incoming;
  } else {
    updatedJobs.push(incoming);
  }

  const validated = normalizeAndValidateConfig(
    {
      ...current,
      jobs: updatedJobs,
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
