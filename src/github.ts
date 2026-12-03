import type {
  DiscoveredWorkflowCandidate,
  GitHubWorkflowInfo,
  GitHubWorkflowJob,
  GitHubWorkflowRun,
} from "./types";
import { APP_VERSION } from "./version";

const GITHUB_API_BASE = "https://api.github.com";
const USER_AGENT = `action-cron-hub/${APP_VERSION}`;
const DEFAULT_MAX_LOG_BYTES = 65_536; // 64 KB sliding tail window to protect 128 MB Worker memory limit

export function parseRepoSlug(repo: string): { owner: string; name: string } {
  const trimmed = repo.trim();
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(trimmed);
  if (!match || !match[1] || !match[2]) {
    throw new Error(`Invalid GitHub repo slug "${repo}" (expected "owner/repo")`);
  }
  return { owner: match[1], name: match[2] };
}

function buildGitHubHeaders(pat: string): HeadersInit {
  return {
    Authorization: `Bearer ${pat}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": USER_AGENT,
  };
}

/**
 * Reads at most the last `maxBytes` bytes from a streaming `Response` body without
 * buffering the entire response in memory. Safe on multi-megabyte Action job logs.
 */
export async function readResponseTailText(
  response: Response,
  maxBytes = DEFAULT_MAX_LOG_BYTES,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    return { text: "", truncated: false };
  }

  const reader = response.body.getReader();
  let ring = new Uint8Array(0);
  let totalRead = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalRead += value.byteLength;
      if (value.byteLength >= maxBytes) {
        ring = value.slice(value.byteLength - maxBytes);
      } else if (ring.byteLength + value.byteLength <= maxBytes) {
        const merged = new Uint8Array(ring.byteLength + value.byteLength);
        merged.set(ring, 0);
        merged.set(value, ring.byteLength);
        ring = merged;
      } else {
        const keepFromOld = maxBytes - value.byteLength;
        const merged = new Uint8Array(maxBytes);
        merged.set(ring.subarray(ring.byteLength - keepFromOld), 0);
        merged.set(value, keepFromOld);
        ring = merged;
      }
    }
  } finally {
    reader.releaseLock();
  }

  const truncated = totalRead > maxBytes;
  const decoded = new TextDecoder("utf-8").decode(ring);
  if (!truncated) {
    return { text: decoded, truncated: false };
  }

  const firstNewline = decoded.indexOf("\n");
  return {
    text: firstNewline >= 0 ? decoded.slice(firstNewline + 1) : decoded,
    truncated: true,
  };
}

async function readBoundedError(response: Response, maxChars = 280): Promise<string> {
  const { text } = await readResponseTailText(response, 4096);
  return text.replace(/\s+/g, " ").trim().slice(0, maxChars);
}

const RUNNER_NOISE_PREFIXES = [
  "[command]",
  "##[command]",
  "Current runner version:",
  "Prepare all required actions",
  "Getting action download info",
  "Download action repository ",
  "Temporarily overriding HOME=",
  "Adding repository directory to the temporary git global config",
  "Deleting the contents of '/home/runner/work/",
  "(Use `node --trace-deprecation",
  "Node.js 20 actions are deprecated",
  "Collecting ",
  "Downloading ",
  "Installing collected packages:",
  "Successfully installed ",
  "Requirement already satisfied:",
  "开始推送到:",
  "使用代理：",
  "Response status: OK",
  'Response content: {"ok":true',
  "未配置 TG_BOT_TOKEN 或 TG_CHAT_ID，跳过通知",
];

const DIGEST_BOILERPLATE_PREFIXES = [
  "应用目录：",
  "运行环境：",
  "运行结束",
  "FlowStart ",
  "FlowCompleted ",
  "Cookie完整，不需要Set Cookie",
  "BiliBiliToolPro 开始运行",
];

function isRunnerNoiseLine(trimmed: string, forDigest: boolean): boolean {
  if (!trimmed) return true;
  for (const prefix of RUNNER_NOISE_PREFIXES) {
    if (trimmed.startsWith(prefix)) return true;
  }
  // 40-char git commit SHA emitted by actions/checkout
  if (/^[0-9a-f]{40}$/i.test(trimmed)) return true;
  // pip / tqdm Unicode progress bars
  if (/^[━█▏▎▍▌▋▊▉\s0-9./]+(?:MB|kB|B)\b/.test(trimmed)) return true;

  if (forDigest) {
    if (/^[=\-*_#]{3,}.*[=\-*_#]{3,}$/.test(trimmed)) return true;
    if (/^[=\-*_#]{6,}$/.test(trimmed)) return true;
    if (trimmed.includes("开源 by https://github.com/")) return true;
    for (const bp of DIGEST_BOILERPLATE_PREFIXES) {
      if (trimmed.startsWith(bp)) return true;
    }
  }
  return false;
}

/**
 * Cleans raw GitHub Actions job logs:
 * - Strips leading UTC timestamps (even when nested), ANSI codes, and Serilog `[HH:MM:SS INF]` tags
 * - Skips verbose `##[group] ... ##[endgroup]`, checkout git noise, pip bars, and push webhook receipts
 * - Stops before `Post job cleanup.` teardown noise
 */
export function extractCleanActionLog(
  rawLog: string,
  options: { maxLines: number; forDigest?: boolean; extractRegex?: string } = {
    maxLines: 20,
  },
): string {
  const lines = rawLog.replace(/\r\n/g, "\n").split("\n");
  const cleaned: string[] = [];
  let inGroup = false;
  const forDigest = Boolean(options.forDigest);

  for (const rawLine of lines) {
    let stripped = rawLine
      .replace(/^\uFEFF/, "")
      // Strip one or two leading ISO-8601 UTC timestamps
      .replace(/^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*)+/, "")
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
      .trimEnd();

    if (stripped.startsWith("##[group]")) {
      inGroup = true;
      continue;
    }
    if (stripped.startsWith("##[endgroup]")) {
      inGroup = false;
      continue;
    }
    if (stripped === "Post job cleanup." || stripped === "Cleaning up orphan processes") {
      break;
    }

    if (inGroup && !stripped.startsWith("##[error]")) {
      continue;
    }

    // Strip optional Serilog `[02:56:38 INF] ` prefix for cleaner readability
    stripped = stripped.replace(/^\[\d{2}:\d{2}:\d{2}\s+(?:INF|INFO|DBG|WRN)\]\s*/, "");
    const trimmed = stripped.trim();

    if (isRunnerNoiseLine(trimmed, forDigest)) {
      continue;
    }

    cleaned.push(stripped.replace(/^##\[error\]\s*/, "❌ "));
  }

  let filtered = cleaned;
  if (options.extractRegex) {
    try {
      const regex = new RegExp(options.extractRegex, "i");
      const matched = cleaned.filter((line) => regex.test(line));
      if (matched.length > 0) {
        filtered = matched;
      }
    } catch {
      // Ignore invalid user regex and fall back to standard tail lines
    }
  }

  return filtered.slice(-options.maxLines).join("\n");
}

export async function dispatchWorkflow(params: {
  pat: string;
  repo: string;
  workflow: string;
  ref: string;
  inputs?: Record<string, string>;
}): Promise<{ ok: boolean; status: number; errorDetail?: string }> {
  const { owner, name } = parseRepoSlug(params.repo);
  const url = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/workflows/${encodeURIComponent(params.workflow)}/dispatches`;

  const payload: { ref: string; inputs?: Record<string, string> } = {
    ref: params.ref,
  };
  if (params.inputs && Object.keys(params.inputs).length > 0) {
    payload.inputs = params.inputs;
  }

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      ...buildGitHubHeaders(params.pat),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (resp.status === 204) {
    await resp.body?.cancel();
    return { ok: true, status: 204 };
  }

  const errorDetail = await readBoundedError(resp);
  return {
    ok: false,
    status: resp.status,
    errorDetail: `HTTP ${resp.status}${errorDetail ? `: ${errorDetail}` : ""}`,
  };
}

/**
 * GitHub `created_at` has 1-second precision and comes from a different clock than the
 * Worker, so a run created by our dispatch may appear to be up to ~1s "before" it.
 * Kept deliberately tiny so an older run (e.g. one triggered by `schedule` or a manual
 * click right before us) can never be mistaken for ours.
 */
export const DISPATCH_CLOCK_SKEW_MS = 2_000;

/**
 * Result of looking up the run created by our `workflow_dispatch`:
 * - `found`: a run that is definitely ours.
 * - `none`:  GitHub answered successfully and there is no matching run yet.
 * - `error`: the lookup itself failed (5xx / rate limit / network) — callers must NOT
 *            treat this as "missing", otherwise they would re-dispatch and double-run.
 */
export type RunLookupResult =
  | { kind: "found"; run: GitHubWorkflowRun }
  | { kind: "none" }
  | { kind: "error"; status: number };

export async function findMatchingWorkflowRun(params: {
  pat: string;
  repo: string;
  workflow: string;
  ref: string;
  dispatchedAtIso: string;
  /** Run IDs already attributed to other tracked items (never match them twice). */
  excludeRunIds?: ReadonlySet<number>;
}): Promise<RunLookupResult> {
  const { owner, name } = parseRepoSlug(params.repo);
  const dispatchedMs = Date.parse(params.dispatchedAtIso);
  const sinceMs = Math.max(0, dispatchedMs - DISPATCH_CLOCK_SKEW_MS);
  const sinceIso = new Date(sinceMs).toISOString().replace(/\.\d{3}Z$/, "Z");

  const url =
    `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/workflows/${encodeURIComponent(params.workflow)}/runs` +
    `?per_page=20&event=workflow_dispatch&created=${encodeURIComponent(`>=${sinceIso}`)}`;

  let resp: Response;
  try {
    resp = await fetch(url, { headers: buildGitHubHeaders(params.pat) });
  } catch {
    return { kind: "error", status: 0 };
  }

  if (!resp.ok) {
    await resp.body?.cancel();
    return { kind: "error", status: resp.status };
  }

  const data = (await resp.json()) as { workflow_runs?: GitHubWorkflowRun[] };
  const candidates = (data.workflow_runs ?? []).filter(
    (run) =>
      run.event === "workflow_dispatch" &&
      (!run.head_branch || run.head_branch === params.ref) &&
      Date.parse(run.created_at) >= sinceMs &&
      !params.excludeRunIds?.has(run.id),
  );

  if (candidates.length === 0) {
    return { kind: "none" };
  }

  // GitHub lists newest first; take the OLDEST qualifying run so that back-to-back
  // dispatches of the same workflow are attributed in order.
  candidates.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
  return { kind: "found", run: candidates[0]! };
}

export async function getLatestWorkflowRun(params: {
  pat: string;
  repo: string;
  workflow: string;
}): Promise<GitHubWorkflowRun | null> {
  const { owner, name } = parseRepoSlug(params.repo);
  const url = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/workflows/${encodeURIComponent(params.workflow)}/runs?per_page=1`;

  const resp = await fetch(url, {
    headers: buildGitHubHeaders(params.pat),
  });

  if (!resp.ok) {
    await resp.body?.cancel();
    return null;
  }

  const data = (await resp.json()) as { workflow_runs?: GitHubWorkflowRun[] };
  return data.workflow_runs?.[0] ?? null;
}

export async function getWorkflowRun(params: {
  pat: string;
  repo: string;
  runId: number;
}): Promise<GitHubWorkflowRun | null> {
  const { owner, name } = parseRepoSlug(params.repo);
  const url = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/runs/${params.runId}`;

  const resp = await fetch(url, {
    headers: buildGitHubHeaders(params.pat),
  });

  if (!resp.ok) {
    await resp.body?.cancel();
    return null;
  }

  return (await resp.json()) as GitHubWorkflowRun;
}

export async function rerunFailedJobs(params: {
  pat: string;
  repo: string;
  runId: number;
}): Promise<boolean> {
  const { owner, name } = parseRepoSlug(params.repo);
  const url = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/runs/${params.runId}/rerun-failed-jobs`;

  const resp = await fetch(url, {
    method: "POST",
    headers: buildGitHubHeaders(params.pat),
  });
  await resp.body?.cancel();
  return resp.status === 201;
}

export async function fetchRunLogTail(params: {
  pat: string;
  repo: string;
  runId: number;
  maxLines: number;
  forDigest?: boolean;
  extractRegex?: string;
}): Promise<string> {
  const { owner, name } = parseRepoSlug(params.repo);
  const jobsUrl = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/runs/${params.runId}/jobs?per_page=10`;

  const jobsResp = await fetch(jobsUrl, {
    headers: buildGitHubHeaders(params.pat),
  });
  if (!jobsResp.ok) {
    await jobsResp.body?.cancel();
    return "";
  }

  const jobsData = (await jobsResp.json()) as { jobs?: GitHubWorkflowJob[] };
  const jobs = jobsData.jobs ?? [];
  if (jobs.length === 0) {
    return "";
  }

  const targetJob =
    jobs.find((j) => j.conclusion === "failure" || j.conclusion === "timed_out") ??
    jobs[jobs.length - 1];
  if (!targetJob) return "";

  const logEndpoint = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/jobs/${targetJob.id}/logs`;
  const redirectResp = await fetch(logEndpoint, {
    headers: buildGitHubHeaders(params.pat),
    redirect: "manual",
  });

  let finalResp: Response;
  if (
    redirectResp.status >= 300 &&
    redirectResp.status < 400 &&
    redirectResp.headers.get("Location")
  ) {
    const signedBlobUrl = redirectResp.headers.get("Location")!;
    await redirectResp.body?.cancel();
    finalResp = await fetch(signedBlobUrl, {
      headers: { "User-Agent": USER_AGENT },
    });
  } else {
    finalResp = redirectResp;
  }

  if (!finalResp.ok) {
    await finalResp.body?.cancel();
    return "";
  }

  const { text } = await readResponseTailText(finalResp, DEFAULT_MAX_LOG_BYTES);
  return extractCleanActionLog(text, {
    maxLines: params.maxLines,
    forDigest: params.forDigest,
    extractRegex: params.extractRegex,
  });
}

export async function ensureWorkflowActive(params: {
  pat: string;
  repo: string;
  workflow: string;
}): Promise<{
  repo: string;
  workflow: string;
  previousState: string;
  reEnabled: boolean;
  failed: boolean;
  subrequestsUsed: number;
}> {
  const { owner, name } = parseRepoSlug(params.repo);
  const baseUrl = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/workflows/${encodeURIComponent(params.workflow)}`;

  let infoResp: Response;
  try {
    infoResp = await fetch(baseUrl, {
      headers: buildGitHubHeaders(params.pat),
    });
  } catch {
    return {
      repo: params.repo,
      workflow: params.workflow,
      previousState: "network_error",
      reEnabled: false,
      failed: true,
      subrequestsUsed: 1,
    };
  }
  if (!infoResp.ok) {
    await infoResp.body?.cancel();
    return {
      repo: params.repo,
      workflow: params.workflow,
      previousState: `http_${infoResp.status}`,
      reEnabled: false,
      failed: true,
      subrequestsUsed: 1,
    };
  }

  const info = (await infoResp.json()) as GitHubWorkflowInfo;
  if (info.state !== "disabled_inactivity") {
    return {
      repo: params.repo,
      workflow: params.workflow,
      previousState: info.state,
      reEnabled: false,
      failed: false,
      subrequestsUsed: 1,
    };
  }

  let enableResp: Response;
  try {
    enableResp = await fetch(`${baseUrl}/enable`, {
      method: "PUT",
      headers: buildGitHubHeaders(params.pat),
    });
  } catch {
    return {
      repo: params.repo,
      workflow: params.workflow,
      previousState: info.state,
      reEnabled: false,
      failed: true,
      subrequestsUsed: 2,
    };
  }
  await enableResp.body?.cancel();

  const ok = enableResp.status === 204;
  return {
    repo: params.repo,
    workflow: params.workflow,
    previousState: info.state,
    reEnabled: ok,
    failed: !ok,
    subrequestsUsed: 2,
  };
}

export async function verifyGitHubPat(
  pat: string,
): Promise<{ ok: boolean; login?: string; error?: string }> {
  const resp = await fetch(`${GITHUB_API_BASE}/user`, {
    headers: buildGitHubHeaders(pat),
  });
  if (resp.ok) {
    const user = (await resp.json()) as { login?: string };
    return { ok: true, login: user.login || "github-user" };
  }
  await resp.body?.cancel();
  // Fine-grained PATs without Account profile read still succeed on /user/repos
  const repoProbe = await fetch(`${GITHUB_API_BASE}/user/repos?per_page=1`, {
    headers: buildGitHubHeaders(pat),
  });
  if (repoProbe.ok) {
    const repos = (await repoProbe.json()) as Array<{ owner?: { login?: string } }>;
    return { ok: true, login: repos[0]?.owner?.login || "fine-grained-pat" };
  }
  const detail = await readBoundedError(repoProbe, 120);
  return { ok: false, error: `HTTP ${repoProbe.status} ${detail}`.trim() };
}

export interface DiscoverWorkflowsResult {
  candidates: DiscoveredWorkflowCandidate[];
  page: number;
  perPage: number;
  scannedRepos: number;
  hasMore: boolean;
  nextPage: number | null;
}

/**
 * Scans one page of the authenticated user's repositories (sorted by most recently updated)
 * for GitHub Actions workflows. Capped at `perPage <= 18` so each page stays well below
 * Cloudflare Workers Free plan's 50-subrequest limit (`1 + perPage <= 19` fetches).
 */
export async function discoverUserWorkflows(params: {
  pat: string;
  managedKeys: Set<string>;
  page?: number;
  perPage?: number;
  /** Alias for `perPage` kept for backward compatibility. */
  maxRepos?: number;
}): Promise<DiscoverWorkflowsResult> {
  const page = Math.max(1, Math.floor(params.page ?? 1));
  const perPage = Math.min(Math.max(Math.floor(params.perPage ?? params.maxRepos ?? 12), 1), 18);
  const reposUrl = `${GITHUB_API_BASE}/user/repos?per_page=${perPage}&page=${page}&sort=updated&affiliation=owner`;
  const reposResp = await fetch(reposUrl, {
    headers: buildGitHubHeaders(params.pat),
  });
  if (!reposResp.ok) {
    await reposResp.body?.cancel();
    return {
      candidates: [],
      page,
      perPage,
      scannedRepos: 0,
      hasMore: false,
      nextPage: null,
    };
  }

  const linkHeader = reposResp.headers.get("Link") ?? "";
  const hasLinkHeader = linkHeader.length > 0;
  const hasLinkNext = /<[^>]+>;\s*rel="next"/i.test(linkHeader);

  const repos = (await reposResp.json()) as Array<{
    full_name: string;
    private: boolean;
    default_branch?: string;
  }>;

  const hasMore = hasLinkHeader ? hasLinkNext : repos.length >= perPage;

  const candidates: DiscoveredWorkflowCandidate[] = [];
  for (const r of repos) {
    const wfUrl = `${GITHUB_API_BASE}/repos/${r.full_name}/actions/workflows?per_page=10`;
    let wfResp: Response;
    try {
      wfResp = await fetch(wfUrl, {
        headers: buildGitHubHeaders(params.pat),
      });
    } catch {
      continue;
    }
    if (!wfResp.ok) {
      await wfResp.body?.cancel();
      continue;
    }
    const wfData = (await wfResp.json()) as { workflows?: GitHubWorkflowInfo[] };
    for (const wf of wfData.workflows ?? []) {
      if (!wf.path.startsWith(".github/workflows/")) continue;
      const wfFile = wf.path.replace(".github/workflows/", "");
      if (!wfFile.endsWith(".yml") && !wfFile.endsWith(".yaml")) continue;

      const key = `${r.full_name}#${wfFile}`;
      const likelyCi =
        /^(?:ci|test|tests|release|publish|verify|codeql|lint|build|deploy|pages|empty-commit-keepalive)\.ya?ml$/i.test(
          wfFile,
        );
      candidates.push({
        repo: r.full_name,
        repoPrivate: r.private,
        workflowName: wf.name || wfFile,
        workflowFile: wfFile,
        defaultBranch: r.default_branch || "main",
        alreadyManaged: params.managedKeys.has(key),
        likelyCi,
      });
    }
  }

  return {
    candidates,
    page,
    perPage,
    scannedRepos: repos.length,
    hasMore,
    nextPage: hasMore ? page + 1 : null,
  };
}
