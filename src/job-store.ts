import { ConfigValidationError, DYNAMIC_JOBS_KV_KEY as KEY, loadHubConfig as load, loadHubState, normalizeAndValidateConfig as normalize, saveHubState, validateJobId } from "./config";
import type { AppEnv, DiscoveredWorkflowCandidate, HubConfig, JobConfig } from "./types";

type UpsertOptions = { mode?: "edit" | "discover" };
type JobWriteResult = { config: HubConfig; jobIds: string[] };
function freeId(base: string, used: { has(id: string): boolean }, id = base) {
  for (let n = 2; used.has(id); n++) {
    const suffix = `-${n}`;
    id = base.slice(0, 60 - suffix.length) + suffix;
  }
  return id;
}

export function buildJobFromCandidate(cand: DiscoveredWorkflowCandidate, cron: string, usedIds: Set<string>): JobConfig {
  const repo = cand.repo.split("/")[1] || "job";
  const slug = (s: string, n: number) => s.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, n);
  const base = slug(repo.toLowerCase().replace(/-(?:daily-)?checkin$/i, ""), 18) || "job";
  let id = base;
  if (usedIds.has(base)) {
    const file = slug(cand.workflowFile.replace(/\.ya?ml$/i, "").toLowerCase(), 10) || "2";
    id = freeId(base, usedIds, `${base}-${file}`.slice(0, 26));
  }
  usedIds.add(id);
  const name = cand.workflowName;
  return {
    id, name: name && !name.endsWith(".yml") && !name.endsWith(".yaml") ? name : repo,
    repo: cand.repo, workflow: cand.workflowFile, ref: cand.defaultBranch || "main",
    cron, keepAlive: true, maxRetries: 1,
  };
}

const keyOf = (j: JobConfig) => JSON.stringify([j.repo.trim().toLowerCase(), j.workflow.trim()]);
const byId = (jobs: readonly JobConfig[]) => new Map(jobs.map(j => [j.id, j]));

async function persist(env: AppEnv, current: HubConfig, next: HubConfig, fullRestore = false) {
  const dirty = byId(current.jobs);
  for (const j of next.jobs) {
    const old = dirty.get(j.id);
    if (old && keyOf(old) === keyOf(j) && old.ref === j.ref) dirty.delete(j.id);
    else dirty.set(j.id, j);
  }
  await env.STATE_KV.put(KEY, JSON.stringify(next, null, 2));
  if (!dirty.size && !fullRestore) return next;
  try {
    const state = await loadHubState(env), paused = state.pausedJobs;
    const kept = byId(next.jobs);
    const shouldRemove = (id: string) => dirty.has(id) || (fullRestore && !kept.has(id));
    state.pausedJobs = paused.filter(id => !shouldRemove(id));
    let changed = paused.length !== state.pausedJobs.length;
    for (const records of [state.latestRuns, state.firedMap]) {
      for (const id of Object.keys(records)) {
        if (!shouldRemove(id)) continue;
        delete records[id];
        changed = true;
      }
    }
    state.activeBatches = state.activeBatches.flatMap(batch => {
      const items = batch.items.filter(i => !shouldRemove(i.jobId));
      if (items.length === batch.items.length) return [batch];
      changed = true;
      const { batchId, source, label, createdAt } = batch;
      return items.length ? [{ batchId, source, label, createdAt, items }] : [];
    });
    if (changed) await saveHubState(env, state);
  } catch { console.warn('{"event":"managed_job_state_cleanup_failed"}'); }
  return next;
}

export async function upsertManagedJobWithResult(
  env: AppEnv, incoming: JobConfig, options: UpsertOptions = {},
): Promise<JobWriteResult> {
  return upsertManagedJobsBatchWithResult(env, [incoming], { mode: options.mode ?? "edit" });
}

export async function upsertManagedJobsBatchWithResult(
  env: AppEnv, incomingList: JobConfig[], { mode = "discover" }: UpsertOptions = {},
): Promise<JobWriteResult> {
  const [cfg, override] = await Promise.all([load(env), env.STATE_KV.get(KEY)]);
  const old = byId(cfg.jobs);
  const jobs = byId(cfg.jobs.filter(j => override || !j.repo.startsWith("your-username/")));
  const discover = mode === "discover";
  const keys = new Map((discover ? [...jobs.values()].reverse() : []).map(j => [keyOf(j), j.id]));
  const jobIds = Array.from(incomingList, raw => {
    const key = discover && typeof raw?.repo === "string" && typeof raw.workflow === "string" ? keyOf(raw) : "";
    let id = typeof raw?.id === "string" ? raw.id.trim() : "";
    const match = keys.get(key), known = mode === "edit" ? old.has(id) : id === match;
    validateJobId(id, known ? 128 : 60);
    if (mode !== "edit") id = match ?? freeId(id, jobs);
    const prev = jobs.get(id) ?? (mode === "edit" ? old.get(id) : undefined);
    const job = discover && prev
      ? { ...prev, ...raw, id, ref: prev.ref ?? raw.ref }
      : { ...prev, ...raw, id };
    jobs.set(id, normalize({ ...cfg, jobs: [job] }, env.DEFAULT_TIMEZONE || "Asia/Shanghai", {
      strict: true, existingJobs: prev ? [prev] : [],
    }).jobs[0]!);
    if (key) keys.set(key, id);
    return id;
  });
  return { config: await persist(env, cfg, { ...cfg, jobs: [...jobs.values()] }), jobIds };
}

export async function upsertManagedJob(env: AppEnv, incoming: JobConfig): Promise<HubConfig> {
  return (await upsertManagedJobWithResult(env, incoming)).config;
}

export async function upsertManagedJobsBatch(env: AppEnv, incomingList: JobConfig[]): Promise<HubConfig> {
  return (await upsertManagedJobsBatchWithResult(env, incomingList)).config;
}

export async function replaceManagedConfig(env: AppEnv, incoming: HubConfig): Promise<HubConfig> {
  const timezone = env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const cfg = await load(env).catch(err => {
    if (!(err instanceof SyntaxError || err instanceof ConfigValidationError)) throw err;
    return { title: "", timezone, jobs: [] };
  });
  return persist(env, cfg, normalize(incoming, timezone, {
    strict: true, existingJobs: cfg.jobs, allowHistoricalLongIds: true,
  }), true);
}
export async function removeManagedJob(env: AppEnv, jobId: string): Promise<{ removed: boolean; config: HubConfig }> {
  const cfg = await load(env), jobs = cfg.jobs.filter(j => j.id !== jobId);
  const removed = jobs.length !== cfg.jobs.length;
  return { removed, config: removed ? await persist(env, cfg, { ...cfg, jobs }) : cfg };
}
