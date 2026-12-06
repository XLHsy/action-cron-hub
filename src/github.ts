import type { DiscoveredWorkflowCandidate, GitHubWorkflowInfo, GitHubWorkflowJob, GitHubWorkflowRun } from "./types";
import { APP_VERSION } from "./version";

const API = "https://api.github.com";
const AGENT = `action-cron-hub/${APP_VERSION}`;
const LOG_CAP = 4 * 1024 * 1024, SCAN_CAP = 262_144;

export interface SubrequestBudget {
  remaining(): number;
  tryConsume(n?: number): boolean;
  used(): number;
  readonly deadlineMs?: number;
}

function createBudget(limit: number): SubrequestBudget {
  let used = 0;
  return {
    remaining: () => limit - used,
    used: () => used,
    tryConsume(n = 1) {
      if (!Number.isInteger(n) || n < 1 || used + n > limit) return false;
      used += n;
      return true;
    },
  };
}

type GitHubRequest = { pat: string; budget?: SubrequestBudget };
type RepoRequest = GitHubRequest & { repo: string };
type WorkflowRequest = RepoRequest & { workflow: string };
type RunRequest = RepoRequest & { runId: number };
type DispatchRequest = WorkflowRequest & { ref: string; inputs?: Record<string, string> };
export type ExtendedRun = GitHubWorkflowRun & { run_attempt?: number };

const trimmed = (s: string) => typeof s === "string" ? s.trim() : "";
const floorOr = (n: number, fallback: number, min = 0) =>
  Number.isFinite(n) ? Math.max(min, Math.floor(n)) : fallback;

export function parseRepoSlug(repo: string) {
  const [owner = "", name = "", extra] = trimmed(repo).split("/");
  if (extra !== undefined || !/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,37}[A-Za-z0-9])?$/.test(owner) ||
      !/^[A-Za-z0-9._-]{1,100}$/.test(name) || name.endsWith(".")) {
    throw new Error(`Invalid GitHub repo slug "${repo}" (expected "owner/repo")`);
  }
  return { owner, name };
}

export function validateWorkflowRef(workflow: string) {
  const value = typeof workflow === "string" && !/[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(workflow)
    ? workflow.trim() : "";
  if (!value || value.length > 255 || value === "." || value === ".." || /[/\\]/.test(value)) {
    throw new Error("Invalid GitHub workflow reference");
  }
  return value;
}

function actionsUrl(repo: string) {
  const { owner, name } = parseRepoSlug(repo);
  return `${API}/repos/${owner}/${name}/actions`;
}
const workflowUrl = ({ repo, workflow }: WorkflowRequest) =>
  `${actionsUrl(repo)}/workflows/${encodeURIComponent(validateWorkflowRef(workflow))}`;
const runUrl = ({ repo, runId }: RunRequest) => `${actionsUrl(repo)}/runs/${encodeURIComponent(String(runId))}`;

class RequestError extends Error {
  constructor(message: string, readonly status = 0, readonly budgetExhausted = false) { super(message); }
}
function failure(e: unknown) {
  const err = e instanceof RequestError ? e : undefined;
  return { status: err?.status ?? 0, budgetExhausted: err?.budgetExhausted ?? false };
}
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const httpError = (status: number) => new RequestError(`HTTP ${status}`, status);
const timeout = () => new RequestError("GitHub request timed out");
const ignore = () => {};

function waitFor<T>(pending: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(timeout());
    const settle = <V>(fn: (v: V) => void) => (v: V) => {
      signal.removeEventListener("abort", abort);
      fn(v);
    };
    pending.then(settle<T>(resolve), settle<unknown>(reject));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

async function timed<T>(budget: SubrequestBudget | undefined, fn: (s: AbortSignal) => Promise<T>) {
  const ctrl = new AbortController();
  const left = (budget?.deadlineMs ?? Infinity) - Date.now();
  const timer = setTimeout(() => ctrl.abort(), Math.max(0, Math.min(12_000, left)));
  try { return await fn(ctrl.signal); }
  finally { clearTimeout(timer); }
}

function signedLogTarget(url: URL) {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return url.protocol === "https:" && !url.username && !url.password && host.includes(".") &&
    !/(?:^|\.)(?:localhost|local|internal)$|^127\.|:|^(?:\d+\.){3}\d+$/.test(host);
}

type WriteMethod = "POST" | "PUT";
type RequestOptions = { method?: WriteMethod; body?: string; signedLog?: boolean };

class Api {
  constructor(private params: GitHubRequest, readonly signal: AbortSignal) {}

  async cancel(r: Response) {
    if (r.body) await waitFor(r.body.cancel(), this.signal).catch(ignore);
  }

  async send(url: string, { method, body, signedLog }: RequestOptions = {}) {
    const { params, signal } = this;
    let redirects = 0, downloads = 0;
    for (;;) {
      if (signal.aborted) throw timeout();
      if (params.budget && !params.budget.tryConsume()) throw new RequestError("GitHub subrequest budget exhausted", 0, true);
      const headers: Record<string, string> = { "User-Agent": AGENT };
      if (!downloads) {
        headers.Authorization = `Bearer ${params.pat}`;
        headers.Accept = "application/vnd.github+json";
        headers["X-GitHub-Api-Version"] = "2022-11-28";
        if (body !== undefined) headers["Content-Type"] = "application/json";
      }
      const r = await waitFor(fetch(url, { method: method ?? "GET", headers, body, redirect: "manual", signal }), signal);
      if (method || ![301, 302, 303, 307, 308].includes(r.status)) return r;
      const location = r.headers.get("Location");
      await this.cancel(r);
      if (!location) throw new RequestError("GitHub redirect has no Location", r.status);
      const target = new URL(location, url);
      if (!downloads && target.origin === API) {
        if (target.username || target.password || redirects >= 1) throw new RequestError("GitHub API redirect rejected", r.status);
        redirects++;
      } else {
        if (!signedLog || downloads >= 2 || !signedLogTarget(target)) throw new RequestError("GitHub log redirect rejected", r.status);
        downloads++;
      }
      url = target.href;
    }
  }

  async check(r: Response) {
    if (r.ok) return;
    await this.cancel(r);
    throw httpError(r.status);
  }

  async read<T>(r: Response) {
    await this.check(r);
    return (await waitFor(r.json(), this.signal)) as T;
  }

  async json<T>(url: string) { return this.read<T>(await this.send(url)); }

  async status(url: string, method: WriteMethod) {
    const r = await this.send(url, { method });
    await this.cancel(r);
    return r.status;
  }

  async enable(params: WorkflowRequest) {
    const status = await this.status(`${workflowUrl(params)}/enable`, "PUT");
    if (status !== 204) throw httpError(status);
  }

  async workflows(repo: string): Promise<GitHubWorkflowInfo[]> {
    const data = await this.json<{ workflows?: GitHubWorkflowInfo[] }>(`${actionsUrl(repo)}/workflows?per_page=10`);
    return Array.isArray(data?.workflows) ? data.workflows : [];
  }
}

function withApi<T>(params: GitHubRequest, fn: (api: Api) => Promise<T>) {
  return timed(params.budget, signal => fn(new Api(params, signal)));
}

type ResponseTail = { text: string; truncated: boolean; streamError?: boolean; sizeExceeded?: boolean };

async function readTail(r: Response, maxBytes: number, signal: AbortSignal): Promise<ResponseTail> {
  if (!r.body) return { text: "", truncated: false };
  const limit = floorOr(maxBytes, LOG_CAP), reader = r.body.getReader();
  const maxTotalRead = Math.max(limit * 4, 16 * 1024 * 1024);
  let buf = new Uint8Array(0), length = 0, end = 0, totalRead = 0;
  let before: number | undefined, interrupted = false, streamError = false;
  let sizeExceeded = false;
  try {
    for (;;) {
      const { done, value } = await waitFor(reader.read(), signal);
      if (done) break;
      if (!value?.length) continue;
      totalRead += value.length;
      if (totalRead > maxTotalRead) {
        interrupted = true;
        streamError = true;
        sizeExceeded = true;
        break;
      }
      const skip = Math.max(0, value.length - limit), part = value.subarray(skip);
      const drop = Math.max(0, length + part.length - limit);
      const size = length - drop + part.length;
      if (skip) before = value[skip - 1];
      else if (drop) before = buf[(end + buf.length - length + drop - 1) % buf.length];
      if (!size) continue;
      if (size > buf.length) {
        const grown = new Uint8Array(Math.min(limit, Math.max(size, buf.length * 2)));
        grown.set(buf.subarray(drop, length));
        buf = grown;
        end = length - drop;
      }
      const split = Math.min(part.length, buf.length - end);
      buf.set(part.subarray(0, split), end);
      buf.set(part.subarray(split));
      end = (end + part.length) % buf.length;
      length = size;
    }
  } catch {
    interrupted = true;
    streamError = true;
  } finally {
    await waitFor(reader.cancel(), signal).catch(ignore);
    reader.releaseLock();
  }
  const start = (end + buf.length - length) % (buf.length || 1);
  let tail = buf.subarray(start, start + length);
  if (tail.length < length) {
    const whole = new Uint8Array(length);
    whole.set(tail);
    whole.set(buf.subarray(0, length - tail.length), tail.length);
    tail = whole;
  }
  let first = 0;
  if (before !== undefined) while (first < tail.length && (tail[first]! & 0xc0) === 0x80) first++;
  const text = new TextDecoder().decode(tail.subarray(first));
  const cut = before !== undefined && before !== 10 ? text.indexOf("\n") + 1 : 0;
  return { text: text.slice(cut), truncated: before !== undefined || interrupted, streamError, sizeExceeded };
}

export function readResponseTailTextDetailed(response: Response, maxBytes = LOG_CAP) {
  return timed(undefined, async signal => {
    const tail = await readTail(response, maxBytes, signal);
    if (tail.sizeExceeded) {
      return {
        text: "⚠️ 日志流超过 16 MiB 安全读取上限，未获取完整末尾日志。",
        truncated: true,
        streamError: true,
        sizeExceeded: true,
      };
    }
    return { text: tail.text, truncated: tail.truncated, ...(tail.streamError ? { streamError: true } : {}) };
  });
}
export function readResponseTailText(response: Response, maxBytes = LOG_CAP) {
  return readResponseTailTextDetailed(response, maxBytes);
}

type RegexValidation = { ok: true; regex: RegExp } | { ok: false; reason: string };
type RegexAtom = "plain" | "wildcard" | "complex";
const wildClasses = new Set(["\\s\\S", "\\S\\s", "\\w\\W", "\\W\\w", "\\d\\D", "\\D\\d", "^"]);
const reject = (reason: string): RegexValidation => ({ ok: false, reason });

export function validateExtractRegex(pattern: unknown): RegexValidation {
  if (pattern === undefined) return { ok: true, regex: /(?:)/i };
  if (typeof pattern !== "string") return reject("Expected a string");
  if (pattern.length > 256) return reject("Pattern exceeds 256 characters");
  const src = pattern.trim();
  if (!src) return { ok: true, regex: /(?:)/i };
  let regex: RegExp;
  try { regex = new RegExp(src, "i"); }
  catch { return reject("Invalid regex syntax"); }

  const groups: { complex: boolean; wide: boolean }[] = [];
  let atom: RegexAtom | undefined, caret = false, variables = 0, wildcards = 0;
  for (let i = 0; i < src.length;) {
    const ch = src[i++]!, anchored = caret, parent = groups.length - 1;
    caret = ch === "^";
    if (ch === "\\") {
      const rest = src.slice(i);
      if (/^(?:[1-9]|k<)/.test(rest)) return reject("Backreferences are forbidden");
      i += /^(?:u[\da-fA-F]{4}|x[\da-fA-F]{2}|c[A-Za-z])/.exec(rest)?.[0].length ?? 1;
      atom = "plain";
      continue;
    }
    if (ch === "[") {
      const start = i;
      while (i < src.length && src[i] !== "]") i += src[i] === "\\" ? 2 : 1;
      atom = !anchored && wildClasses.has(src.slice(start, i)) ? "wildcard" : "plain";
      if (parent >= 0 && atom === "wildcard") groups[parent]!.wide = true;
      i++;
      continue;
    }
    if (ch === "(") {
      if (/^\?<?[=!]/.test(src.slice(i))) return reject("Lookarounds are forbidden");
      groups.push({ complex: false, wide: false });
      if (src.startsWith("?:", i)) i += 2;
      else if (src.startsWith("?<", i)) i = src.indexOf(">", i + 2) + 1;
    } else if (ch === ")") {
      const { complex, wide } = groups.pop()!;
      if (parent > 0) {
        const outer = groups[parent - 1]!;
        outer.complex ||= complex;
        outer.wide ||= wide;
      }
      atom = complex ? "complex" : wide ? "wildcard" : "plain";
      continue;
    } else if (ch === "|") {
      if (parent >= 0) groups[parent]!.complex = true;
    } else if (ch !== "^" && ch !== "$") {
      const q = atom && /^(?:[*+?]|\{(\d+)(?:,(\d*))?\})\??/.exec(src.slice(i - 1));
      if (!q) {
        atom = ch === "." && !anchored ? "wildcard" : "plain";
        if (parent >= 0 && atom === "wildcard") groups[parent]!.wide = true;
        continue;
      }
      const [, low, high] = q;
      const min = low ? Number(low) : Number(ch === "+");
      const max = low ? high === undefined ? min : high === "" ? Infinity : Number(high) : ch === "?" ? 1 : Infinity;
      if (low && (min > 128 || (high !== "" && max > 128) || max < min)) return reject("Repetition bounds exceed the allowed range");
      i += q[0].length - 1;
      if (atom === "complex" && max > 1) return reject("Cannot repeat a group containing repetition or alternation");
      if (parent >= 0) groups[parent]!.complex = true;
      if (max > min) {
        if (++variables > 3) return reject("Too many variable repetitions");
        if (max > 1 && atom === "wildcard" && src[i] !== "$" && ++wildcards > 1) return reject("Too many unanchored wildcard repetitions");
      }
    }
    atom = undefined;
  }
  return { ok: true, regex };
}

const runnerNoise = [
  "[command]", "##[command]", "Current runner version:", "Prepare all required actions",
  "Getting action download info", "Download action repository ", "Temporarily overriding HOME=",
  "Adding repository directory to the temporary git global config",
  "Deleting the contents of '/home/runner/work/", "(Use `node --trace-deprecation",
  "Node.js 20 actions are deprecated", "Collecting ", "Downloading ", "Installing collected packages:",
  "Successfully installed ", "Requirement already satisfied:", "开始推送到:", "使用代理：",
  "Response status: OK", 'Response content: {"ok":true', "未配置 TG_BOT_TOKEN 或 TG_CHAT_ID，跳过通知",
];
const digestNoise = [
  "应用目录：", "运行环境：", "运行结束", "FlowStart ", "FlowCompleted ",
  "Cookie完整，不需要Set Cookie", "BiliBiliToolPro 开始运行",
];

interface CleanLogOptions { maxLines?: number; forDigest?: boolean; extractRegex?: string; maxRegexInspectChars?: number }
export interface CleanLogResult { text: string; regexRejected?: boolean; truncated?: boolean }

function cleanLogLines(raw: string, digest: boolean) {
  const lines: string[] = [];
  let count = 0, inGroup = false;
  for (let start = 0; start < raw.length;) {
    const nl = raw.indexOf("\n", start), end = nl < 0 ? raw.length : nl;
    let line = raw.slice(start, Math.min(end, start + 4096)).replace(/^\uFEFF/, "")
      .replace(/^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*)+/, "")
      .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").trimEnd();
    start = end + 1;
    const group = line.startsWith("##[group]");
    if (group || line.startsWith("##[endgroup]")) { inGroup = group; continue; }
    if (line === "Post job cleanup." || line === "Cleaning up orphan processes") break;
    if (inGroup && !line.startsWith("##[error]")) continue;
    line = line.replace(/^\[\d{2}:\d{2}:\d{2}\s+(?:INF|INFO|DBG|WRN)\]\s*/, "");
    const s = line.trim(), starts = (prefix: string) => s.startsWith(prefix);
    if (!s || /^[0-9a-f]{40}$/i.test(s) || /^[━█▏▎▍▌▋▊▉\s0-9./]+(?:MB|kB|B)(?!\w)/.test(s) ||
        runnerNoise.some(starts) || digest && (/^[=\-*_#]{3}.*[=\-*_#]{3}$/s.test(s) ||
        s.includes("开源 by https://github.com/") || digestNoise.some(starts))) continue;
    lines[count++ % 1000] = line.replace(/^##\[error\]\s*/, "❌ ");
  }
  const split = count % 1000;
  return count > 1000 && split ? lines.slice(split).concat(lines.slice(0, split)) : lines;
}

export function extractCleanActionLogDetailed(rawLog: string, options: CleanLogOptions | number = {}, extractRegex?: string): CleanLogResult {
  const opts = typeof options === "number" ? { maxLines: options, extractRegex } : options;
  const max = Math.max(0, Math.floor(opts.maxLines ?? 20));
  const lines = cleanLogLines(rawLog, Boolean(opts.forDigest));
  const tail = (items: string[]) => max > 0 ? items.slice(-max).join("\n") : "";
  const pattern = opts.extractRegex;
  if (pattern === undefined) return { text: tail(lines) };
  const check = validateExtractRegex(pattern);
  if (!check.ok) {
    const text = tail(lines);
    const reason = typeof pattern === "string" ? "不符合安全正则规则" : "配置值必须为字符串";
    return { text: `⚠️ extractRegex 已跳过（${reason}），以下为末尾日志：` + (text && "\n" + text), regexRejected: true };
  }
  if (!pattern.trim()) return { text: tail(lines) };
  const matches: string[] = [];
  const selected = () => tail(matches.length ? matches : lines);
  let left = floorOr(opts.maxRegexInspectChars ?? SCAN_CAP, SCAN_CAP);
  for (const line of lines) {
    const view = line.slice(0, 512);
    left -= view.length;
    if (left < 0) {
      const text = selected();
      return { text: (text && text + "\n") + "…(日志扫描已达预算上限，保留已命中行)", truncated: true };
    }
    if (check.regex.test(view)) matches.push(line);
  }
  return { text: selected() };
}

export function extractCleanActionLog(rawLog: string, options: CleanLogOptions | number = 20, extractRegex?: string) {
  return extractCleanActionLogDetailed(rawLog, options, extractRegex).text;
}

export type DispatchOutcome = "accepted" | "indeterminate" | "dispatch_failed";
type DispatchResult = { outcome: DispatchOutcome; status?: number; error?: string; startedAtMs: number };
const detail = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

export async function dispatchWorkflowDetailed(params: DispatchRequest): Promise<DispatchResult> {
  const startedAtMs = Date.now();
  const fail = (e: unknown, outcome: DispatchOutcome) => ({ outcome, error: message(e), startedAtMs });
  let url: string;
  try { url = `${workflowUrl(params)}/dispatches`; }
  catch (e) { return fail(e, "dispatch_failed"); }
  return withApi<DispatchResult>(params, async api => {
    const { ref, inputs } = params;
    const r = await api.send(url, {
      method: "POST", body: JSON.stringify({ ref, inputs: inputs && Object.keys(inputs).length ? inputs : undefined }),
    });
    const status = r.status;
    if ([200, 201, 204].includes(status)) {
      await api.cancel(r);
      return { outcome: "accepted", status, startedAtMs };
    }
    const { text } = await readTail(r, 4096, api.signal).catch(() => ({ text: "" }));
    const why = detail(text, 280);
    const outcome = [400, 401, 403, 404, 422].includes(status) ? "dispatch_failed" : "indeterminate";
    return { outcome, status, error: `HTTP ${status}${why ? `: ${why}` : ""}`, startedAtMs };
  }).catch(e => fail(e, failure(e).budgetExhausted ? "dispatch_failed" : "indeterminate"));
}

export async function dispatchWorkflow(params: DispatchRequest): Promise<{ ok: boolean; status: number; errorDetail?: string }> {
  const { outcome, status = 0, error } = await dispatchWorkflowDetailed(params);
  return outcome === "accepted" ? { ok: true, status } : { ok: false, status, errorDetail: error };
}

export const DISPATCH_CLOCK_SKEW_MS = 2_000;

export function workflowRunMatchesRef(run: ExtendedRun, ref: string, strictUnknown = false) {
  if (!run.head_branch) return !strictUnknown && !ref.startsWith("refs/tags/");
  return run.head_branch === ref || run.head_branch === ref.replace(/^refs\/(?:heads|tags)\//, "");
}

type RunsRequest = WorkflowRequest & { ref?: string; strictUnknown?: boolean };
type RunsList = { ok: boolean; runs: ExtendedRun[]; pageTruncated: boolean; error?: string };
type RunsPage = RunsList & { status?: number; budgetExhausted?: boolean };

function readRunsPage(params: RunsRequest, perPage: number, dispatchOnly = false): Promise<RunsPage> {
  return withApi(params, async api => {
    const { ref } = params;
    const branch = ref && !ref.startsWith("refs/tags/") ? `&branch=${encodeURIComponent(ref.replace(/^refs\/heads\//, ""))}` : "";
    const event = dispatchOnly ? "&event=workflow_dispatch" : "";
    const url = `${workflowUrl(params)}/runs?per_page=${perPage}${event}${branch}`;
    const runs = (await api.json<{ workflow_runs?: ExtendedRun[] }>(url))?.workflow_runs;
    if (!Array.isArray(runs)) throw new Error("Invalid GitHub workflow runs response");
    return { ok: true, runs, pageTruncated: runs.length >= 100 };
  }).catch(e => ({ ok: false, runs: [], pageTruncated: false, error: message(e), ...failure(e) }));
}

export function listWorkflowRunsDetailed(params: RunsRequest, dispatchOnly = false) {
  return readRunsPage(params, 100, dispatchOnly);
}
export async function listWorkflowRuns(params: RunsRequest): Promise<RunsList> {
  const { ok, runs, pageTruncated, error } = await listWorkflowRunsDetailed(params);
  return { ok, runs, pageTruncated, ...(error === undefined ? {} : { error }) };
}

export type RunLookupResult = { kind: "found"; run: GitHubWorkflowRun } | { kind: "none" } | { kind: "error"; status: number };

export async function findMatchingWorkflowRun(params: WorkflowRequest & {
  ref: string; dispatchedAtIso: string; excludeRunIds?: ReadonlySet<number>;
}): Promise<RunLookupResult> {
  const start = Date.parse(params.dispatchedAtIso);
  if (!Number.isFinite(start)) return { kind: "error", status: 0 };
  const page = await listWorkflowRunsDetailed(params, true);
  if (!page.ok) return { kind: "error", status: page.status ?? 0 };
  const [hit] = page.runs.flatMap(run => {
    const t = Date.parse(run.created_at);
    return Number.isFinite(t) && t >= start - DISPATCH_CLOCK_SKEW_MS && run.event === "workflow_dispatch" &&
      workflowRunMatchesRef(run, params.ref) && !params.excludeRunIds?.has(run.id) ? [{ run, t }] : [];
  }).sort((a, b) => a.t - b.t || a.run.id - b.run.id);
  return hit ? { kind: "found", run: hit.run } : { kind: "none" };
}

type RunResult = { run: ExtendedRun | null; budgetExhausted?: boolean };

export async function getLatestWorkflowRunDetailed(params: RunsRequest): Promise<RunResult & { pageTruncated?: boolean }> {
  const { ref } = params;
  const { runs, budgetExhausted, pageTruncated } = await readRunsPage(params, ref === undefined ? 1 : 100);
  return { run: runs.find(r => ref === undefined || workflowRunMatchesRef(r, ref, params.strictUnknown)) ?? null, budgetExhausted, pageTruncated };
}

export async function getLatestWorkflowRun(params: RunsRequest) {
  return (await getLatestWorkflowRunDetailed(params)).run;
}
export async function getWorkflowRunDetailed(params: RunRequest): Promise<RunResult> {
  return withApi(params, async api => {
    const run = await api.json<ExtendedRun>(runUrl(params));
    return { run: run && run.id === params.runId ? run : null };
  }).catch(e => ({ run: null, budgetExhausted: failure(e).budgetExhausted }));
}
export async function getWorkflowRun(params: RunRequest) {
  return (await getWorkflowRunDetailed(params)).run;
}
export async function rerunFailedJobs(params: RunRequest) {
  return withApi(params, async api => await api.status(`${runUrl(params)}/rerun-failed-jobs`, "POST") === 201).catch(() => false);
}

type LogRequest = RunRequest & { maxLines: number; forDigest?: boolean; extractRegex?: string; expectedAttempt?: number };
export type LogFetchState = "fetched" | "regexRejected" | "unavailable" | "deferred" | "error";
export type RunLogResult = CleanLogResult & { logFetchState: LogFetchState; attemptMismatch?: boolean };

export async function fetchRunLogTailDetailed(params: LogRequest): Promise<RunLogResult> {
  return withApi<RunLogResult>(params, async api => {
    const data = await api.json<{ jobs?: GitHubWorkflowJob[] }>(`${runUrl(params)}/jobs?per_page=10`);
    const jobs = data.jobs ?? [];
    if (params.expectedAttempt !== undefined) {
      for (const job of jobs) {
        const observedAttempt = (job as GitHubWorkflowJob & { run_attempt?: unknown }).run_attempt;
        if (typeof observedAttempt === "number" && Number.isInteger(observedAttempt) && observedAttempt !== params.expectedAttempt) {
          return { text: "", logFetchState: "deferred", attemptMismatch: true };
        }
      }
    }
    const job = jobs.find(j => j.conclusion === "failure" || j.conclusion === "timed_out") ?? jobs[jobs.length - 1];
    if (!job) return { text: "", logFetchState: "unavailable" };
    const url = `${actionsUrl(params.repo)}/jobs/${encodeURIComponent(String(job.id))}/logs`;
    const r = await api.send(url, { signedLog: true });
    await api.check(r);
    const tail = await readTail(r, LOG_CAP, api.signal);
    if (tail.sizeExceeded) {
      return {
        text: "⚠️ 日志流超过 16 MiB 安全读取上限，未获取完整末尾日志。",
        truncated: true,
        logFetchState: "error",
      };
    }
    const cleaned = extractCleanActionLogDetailed(tail.text, params);
    return {
      ...cleaned,
      truncated: cleaned.truncated || tail.truncated || undefined,
      logFetchState: tail.streamError || api.signal.aborted
        ? "error"
        : cleaned.regexRejected ? "regexRejected" : "fetched",
    };
  }).catch((e): RunLogResult => {
    const { status, budgetExhausted } = failure(e);
    return { text: "", logFetchState: budgetExhausted ? "deferred" : status === 404 || status === 410 ? "unavailable" : "error" };
  });
}
export async function fetchRunLogTail(params: LogRequest) {
  return (await fetchRunLogTailDetailed(params)).text;
}
export async function enableWorkflow(params: WorkflowRequest) {
  return withApi(params, api => api.enable(params)).then(() => true, () => false);
}

type WorkflowActivationResult = {
  repo: string; workflow: string; previousState: string; reEnabled: boolean; failed: boolean; subrequestsUsed: number;
};

export async function ensureWorkflowActiveDetailed(params: WorkflowRequest & { canEnable?: () => Promise<boolean> }):
  Promise<WorkflowActivationResult & { systemic: boolean; deferred: boolean }> {
  let used = 0;
  const parent = params.budget;
  const budget: SubrequestBudget = {
    deadlineMs: parent?.deadlineMs, remaining: () => parent?.remaining() ?? Infinity, used: () => used,
    tryConsume(n = 1) {
      if (parent && !parent.tryConsume(n)) return false;
      used += n;
      return true;
    },
  };
  const req = { ...params, budget };
  let previousState = "network_error", reEnabled = false, failed = false, systemic = false, deferred = false;
  try {
    await withApi(req, async api => {
      const info = await api.json<GitHubWorkflowInfo>(workflowUrl(params));
      if (!info || typeof info.state !== "string") throw new Error("Invalid GitHub workflow response");
      previousState = info.state;
      if (previousState === "disabled_inactivity" && (!params.canEnable || await params.canEnable())) {
        await api.enable(req);
        reEnabled = true;
      }
    });
  } catch (e) {
    const { status, budgetExhausted } = failure(e);
    deferred = budgetExhausted;
    failed = !deferred;
    systemic = failed && (status === 0 || status === 401 || status === 429 || status >= 500);
    if (previousState === "network_error" && status) previousState = `http_${status}`;
  }
  return { repo: params.repo, workflow: params.workflow, previousState, reEnabled, failed, subrequestsUsed: used, systemic, deferred };
}

export async function ensureWorkflowActive(params: WorkflowRequest): Promise<WorkflowActivationResult> {
  const { systemic: _systemic, deferred, ...result } = await ensureWorkflowActiveDetailed(params);
  return { ...result, failed: result.failed || deferred };
}

export async function verifyGitHubPat(pat: string, budget?: SubrequestBudget): Promise<{ ok: boolean; login?: string; error?: string }> {
  return withApi({ pat, budget }, async api => {
    const r = await api.send(`${API}/user`);
    if (r.ok) return { ok: true, login: (await api.read<{ login?: string }>(r)).login || "github-user" };
    await api.cancel(r);
    const probe = await api.send(`${API}/user/repos?per_page=1`);
    if (probe.ok) {
      const repos = await api.read<Array<{ owner?: { login?: string } }>>(probe);
      return { ok: true, login: repos[0]?.owner?.login || "fine-grained-pat" };
    }
    const { text } = await readTail(probe, 4096, api.signal);
    return { ok: false, error: `HTTP ${probe.status} ${detail(text, 120)}`.trim() };
  }).catch(e => ({ ok: false, error: message(e) }));
}

export async function listWorkflows(params: RepoRequest) {
  return withApi(params, api => api.workflows(params.repo)).catch(() => []);
}

export interface DiscoverWorkflowsResult {
  candidates: DiscoveredWorkflowCandidate[]; page: number; perPage: number;
  scannedRepos: number; hasMore: boolean; nextPage: number | null;
}

const WORKFLOW_DIR = ".github/workflows/";

export async function discoverUserWorkflows(params: GitHubRequest & {
  managedKeys: Set<string>; page?: number; perPage?: number; maxRepos?: number;
}): Promise<DiscoverWorkflowsResult> {
  const page = floorOr(params.page ?? 1, 1, 1);
  const perPage = Math.min(18, floorOr(params.perPage ?? params.maxRepos ?? 12, 12, 1));
  const effectiveBudget = params.budget ?? createBudget(38);
  const url = `${API}/user/repos?per_page=${perPage}&page=${page}&sort=updated&affiliation=owner`;
  type Repo = { full_name: string; private: boolean; default_branch?: string };
  return withApi({ pat: params.pat, budget: effectiveBudget }, async api => {
    let reposToScan: Repo[], hasMore: boolean;
    try {
      const r = await api.send(url);
      const link = r.headers.get("Link") ?? "";
      const repos = await api.read<Repo[]>(r);
      if (!Array.isArray(repos)) throw new Error("Invalid repository list");
      reposToScan = repos.slice(0, perPage);
      if (reposToScan.some(repo => typeof repo?.full_name !== "string")) throw new Error("Invalid repository list");
      hasMore = repos.length > perPage || (link ? /<[^>]+>;\s*rel="next"/i.test(link) : repos.length === perPage);
    } catch (e) {
      throw new Error(`GitHub /user/repos request failed: ${message(e)}`);
    }
    const managed = new Set(Array.from(params.managedKeys, key => {
      const i = key.indexOf("#");
      return i < 0 ? key : key.slice(0, i).toLowerCase() + key.slice(i);
    }));
    const seen = new Set<string>(), candidates: DiscoveredWorkflowCandidate[] = [];
    for (const repo of reposToScan) {
      const key = repo.full_name.toLowerCase();
      if (seen.has(key)) continue;
      if (api.signal.aborted || effectiveBudget.remaining() === 0) break;
      seen.add(key);
      const workflows = await api.workflows(repo.full_name).catch(() => []);
      for (const workflow of workflows) {
        if (!workflow.path?.startsWith(WORKFLOW_DIR)) continue;
        const file = workflow.path.slice(WORKFLOW_DIR.length);
        if (!file.endsWith(".yml") && !file.endsWith(".yaml")) continue;
        try { validateWorkflowRef(file); } catch { continue; }
        candidates.push({
          repo: repo.full_name, repoPrivate: repo.private, workflowName: workflow.name || file, workflowFile: file,
          defaultBranch: repo.default_branch || "main", alreadyManaged: managed.has(`${key}#${file}`),
          likelyCi: /^(?:ci|tests?|release|publish|verify|codeql|lint|build|deploy|pages|empty-commit-keepalive)\.ya?ml$/i.test(file),
        });
      }
    }
    return { candidates, page, perPage, scannedRepos: seen.size, hasMore, nextPage: hasMore ? page + 1 : null };
  });
}
