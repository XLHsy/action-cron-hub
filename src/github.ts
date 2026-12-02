import type {
  DiscoveredWorkflowCandidate,
  GitHubWorkflowInfo,
  GitHubWorkflowJob,
  GitHubWorkflowRun,
} from "./types";

const GITHUB_API_BASE = "https://api.github.com";
const USER_AGENT = "action-cron-hub/1.1";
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

export async function findMatchingWorkflowRun(params: {
  pat: string;
  repo: string;
  workflow: string;
  ref: string;
  dispatchedAtIso: string;
}): Promise<GitHubWorkflowRun | null> {
  const { owner, name } = parseRepoSlug(params.repo);
  const sinceMs = Math.max(0, Date.parse(params.dispatchedAtIso) - 20_000);
  const sinceIso = new Date(sinceMs).toISOString().replace(/\.\d{3}Z$/, "Z");

  const url =
    `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/workflows/${encodeURIComponent(params.workflow)}/runs` +
    `?per_page=10&created=${encodeURIComponent(`>=${sinceIso}`)}`;

  const resp = await fetch(url, {
    headers: buildGitHubHeaders(params.pat),
  });

  if (!resp.ok) {
    await resp.body?.cancel();
    return null;
  }

  const data = (await resp.json()) as { workflow_runs?: GitHubWorkflowRun[] };
  const runs = data.workflow_runs ?? [];

  const matched = runs.find(
    (run) =>
      (!run.head_branch || run.head_branch === params.ref) &&
      Date.parse(run.created_at) >= sinceMs,
  );
  return matched ?? runs[0] ?? null;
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
}> {
  const { owner, name } = parseRepoSlug(params.repo);
  const baseUrl = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/workflows/${encodeURIComponent(params.workflow)}`;

  const infoResp = await fetch(baseUrl, {
    headers: buildGitHubHeaders(params.pat),
  });
  if (!infoResp.ok) {
    await infoResp.body?.cancel();
    return {
      repo: params.repo,
      workflow: params.workflow,
      previousState: `http_${infoResp.status}`,
      reEnabled: false,
    };
  }

  const info = (await infoResp.json()) as GitHubWorkflowInfo;
  if (info.state !== "disabled_inactivity") {
    return {
      repo: params.repo,
      workflow: params.workflow,
      previousState: info.state,
      reEnabled: false,
    };
  }

  const enableResp = await fetch(`${baseUrl}/enable`, {
    method: "PUT",
    headers: buildGitHubHeaders(params.pat),
  });
  await enableResp.body?.cancel();

  return {
    repo: params.repo,
    workflow: params.workflow,
    previousState: info.state,
    reEnabled: enableResp.status === 204,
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

/**
 * Scans the authenticated user's most recently updated repositories for GitHub Actions
 * workflows so new users can import repositories in 1 tap inside Telegram!
 */
export async function discoverUserWorkflows(params: {
  pat: string;
  managedKeys: Set<string>;
  maxRepos?: number;
}): Promise<DiscoveredWorkflowCandidate[]> {
  const maxRepos = Math.min(Math.max(params.maxRepos ?? 12, 1), 18);
  const reposUrl = `${GITHUB_API_BASE}/user/repos?per_page=${maxRepos}&sort=updated&affiliation=owner`;
  const reposResp = await fetch(reposUrl, {
    headers: buildGitHubHeaders(params.pat),
  });
  if (!reposResp.ok) {
    await reposResp.body?.cancel();
    return [];
  }

  const repos = (await reposResp.json()) as Array<{
    full_name: string;
    private: boolean;
    default_branch?: string;
  }>;

  const candidates: DiscoveredWorkflowCandidate[] = [];
  for (const r of repos) {
    const wfUrl = `${GITHUB_API_BASE}/repos/${r.full_name}/actions/workflows?per_page=10`;
    const wfResp = await fetch(wfUrl, {
      headers: buildGitHubHeaders(params.pat),
    });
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

  return candidates;
}
