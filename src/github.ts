import { compileSafeExtractRegex, type RegexStepBudget } from "./safe-regex";
import type {
  DiscoveredWorkflowCandidate,
  GitHubWorkflowJob,
  GitHubWorkflowRun,
} from "./types";
import { APP_VERSION } from "./version";

const GITHUB_API_BASE = "https://api.github.com";
const USER_AGENT = `action-cron-hub/${APP_VERSION}`;
const DEFAULT_MAX_LOG_BYTES = 65_536; // 64 KB sliding tail window to protect 128 MB Worker memory limit
export const DEFAULT_MAX_LOG_STREAM_BYTES = 4 * 1024 * 1024;
const MAX_LOG_STREAM_READS = 256;
const LOG_BYOB_READ_BYTES = 32 * 1024;
const DEFAULT_LOG_FETCH_TIMEOUT_MS = 12_000;
const DEFAULT_API_FETCH_TIMEOUT_MS = 10_000;
const EMPTY_BYTES = new Uint8Array(0);
const LOG_STREAM_CAPPED_NOTICE =
  "⚠️ 日志体积超过单次读取上限（已截断，非完整日志末尾）";

const VALID_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const VALID_REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

export function parseRepoSlug(repo: string): { owner: string; name: string } {
  const trimmed = repo.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || trimmed.indexOf("/", slashIdx + 1) !== -1) {
    throw new Error(`Invalid GitHub repo slug "${repo}" (expected "owner/repo")`);
  }
  const owner = trimmed.slice(0, slashIdx);
  const name = trimmed.slice(slashIdx + 1);
  if (
    !VALID_OWNER_RE.test(owner) ||
    !VALID_REPO_NAME_RE.test(name) ||
    name === "." ||
    name === ".." ||
    name.endsWith(".")
  ) {
    throw new Error(`Invalid GitHub repo slug "${repo}" (expected "owner/repo")`);
  }
  return { owner, name };
}

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return true;
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function validateWorkflowRef(workflow: string): string {
  const trimmed = workflow.trim();
  if (
    !trimmed ||
    trimmed.length > 255 ||
    trimmed === "." ||
    trimmed === ".." ||
    hasLoneSurrogate(trimmed) ||
    // eslint-disable-next-line no-control-regex
    /[/\\\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error(`Invalid GitHub workflow reference "${workflow}"`);
  }
  return trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type GitHubWorkflowRunWithAttempt = GitHubWorkflowRun & { run_attempt?: unknown };

export function parseRunAttempt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

export function getRunAttempt(run: GitHubWorkflowRunWithAttempt): number | undefined {
  return parseRunAttempt(run.run_attempt);
}

function isValidWorkflowRun(value: unknown): value is GitHubWorkflowRun {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "number" || !Number.isSafeInteger(value.id) || value.id < 0) {
    return false;
  }
  if (typeof value.status !== "string" || value.status.length === 0) return false;
  if (value.conclusion !== null && typeof value.conclusion !== "string") return false;
  if (typeof value.html_url !== "string") return false;
  if (
    typeof value.created_at !== "string" ||
    !Number.isFinite(Date.parse(value.created_at))
  ) {
    return false;
  }
  if (
    typeof value.updated_at !== "string" ||
    !Number.isFinite(Date.parse(value.updated_at))
  ) {
    return false;
  }
  if (
    value.head_branch !== undefined &&
    value.head_branch !== null &&
    typeof value.head_branch !== "string"
  ) {
    return false;
  }
  if (value.event !== undefined && typeof value.event !== "string") return false;
  if (
    value.run_started_at !== undefined &&
    value.run_started_at !== null &&
    typeof value.run_started_at !== "string"
  ) {
    return false;
  }
  return true;
}

function isValidWorkflowJob(value: unknown): value is GitHubWorkflowJob {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "number" || !Number.isSafeInteger(value.id) || value.id < 0) {
    return false;
  }
  if (
    value.conclusion !== undefined &&
    value.conclusion !== null &&
    typeof value.conclusion !== "string"
  ) {
    return false;
  }
  return true;
}

function isSafeLogRedirectUrl(rawLocation: string): URL | null {
  try {
    const parsed = new URL(rawLocation.trim());
    if (parsed.protocol !== "https:") return null;
    if (parsed.port && parsed.port !== "443") return null;
    if (parsed.username || parsed.password) return null;

    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (
      !host ||
      !host.includes(".") ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.includes(":") ||
      host.startsWith("[") ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
      /\.\d+$/.test(host)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function trimIncompleteUtf8Edges(
  bytes: Uint8Array,
  trimHead: boolean,
  trimTail: boolean,
): Uint8Array {
  let start = 0;
  let end = bytes.byteLength;

  if (trimHead) {
    // Drop leading UTF-8 continuation bytes (10xxxxxx), at most 3 bytes
    let skipped = 0;
    while (start < end && skipped < 3 && (bytes[start]! & 0xc0) === 0x80) {
      start += 1;
      skipped += 1;
    }
  }

  if (trimTail && end > start) {
    // Walk back past trailing continuation bytes (at most 3) to inspect the last lead byte
    let leadIdx = end - 1;
    let contCount = 0;
    while (leadIdx > start && contCount < 3 && (bytes[leadIdx]! & 0xc0) === 0x80) {
      leadIdx -= 1;
      contCount += 1;
    }
    const lead = bytes[leadIdx]!;
    if ((lead & 0xc0) === 0x80) {
      // Orphan continuation bytes at the end
      end = leadIdx;
    } else if (lead >= 0x80) {
      let expectedLen = 0;
      if (lead >= 0xc2 && lead <= 0xdf) expectedLen = 2;
      else if (lead >= 0xe0 && lead <= 0xef) expectedLen = 3;
      else if (lead >= 0xf0 && lead <= 0xf4) expectedLen = 4;

      const available = end - leadIdx;
      if (expectedLen === 0 || available < expectedLen) {
        end = leadIdx;
      }
    }
  }

  return start === 0 && end === bytes.byteLength ? bytes : bytes.subarray(start, end);
}

function buildGitHubHeaders(pat: string): HeadersInit {
  return {
    Authorization: `Bearer ${pat}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": USER_AGENT,
  };
}

export interface ResponseTailTextResult {
  text: string;
  truncated: boolean;
}

export interface DetailedResponseTailTextResult extends ResponseTailTextResult {
  streamCapped: boolean;
}

/**
 * Retains a tail of up to `maxBytes` from the first `maxTotalBytes` accepted bytes.
 * Each reader call counts toward the read limit, including empty chunks and EOF.
 * BYOB bounds each read and uses a one-byte EOF probe at the byte limit. A default
 * reader can deliver a whole upstream chunk, including on the EOF probe. Only
 * bytes within the remaining allowance are accepted into the tail.
 */
export async function readResponseTailTextDetailed(
  response: Response,
  maxBytes = DEFAULT_MAX_LOG_BYTES,
  maxTotalBytes = DEFAULT_MAX_LOG_STREAM_BYTES,
  signal?: AbortSignal,
): Promise<DetailedResponseTailTextResult> {
  if (!response.body) {
    return { text: "", truncated: false, streamCapped: false };
  }

  const requestedMaxBytes = Number.isFinite(maxBytes)
    ? Math.max(1, Math.floor(maxBytes))
    : DEFAULT_MAX_LOG_BYTES;
  const safeMaxTotalBytes = Number.isFinite(maxTotalBytes)
    ? Math.max(1, Math.floor(maxTotalBytes))
    : Math.max(requestedMaxBytes, DEFAULT_MAX_LOG_STREAM_BYTES);
  const safeMaxBytes = Math.min(requestedMaxBytes, safeMaxTotalBytes);

  let totalRead = 0;
  let reader: ReadableStreamBYOBReader | ReadableStreamDefaultReader<Uint8Array>;
  let readChunk: () => Promise<ReadableStreamReadResult<Uint8Array>>;
  let usesDefaultReader = false;
  try {
    const byobReader = response.body.getReader({ mode: "byob" });
    reader = byobReader;
    readChunk = () => {
      const size = Math.min(LOG_BYOB_READ_BYTES, Math.max(1, safeMaxTotalBytes - totalRead));
      // Each read owns a fresh buffer, so retained views survive later reads.
      return byobReader.read(new Uint8Array(new ArrayBuffer(size)));
    };
  } catch {
    const defaultReader = response.body.getReader();
    reader = defaultReader;
    usesDefaultReader = true;
    readChunk = () => defaultReader.read();
  }

  let chunks: Uint8Array[] = [];
  let headIdx = 0;
  let headOffset = 0;
  let bufferedBytes = 0;
  let readCount = 0;
  let streamCapped = false;

  const triggerCancel = (): void => {
    try {
      void reader.cancel().catch(() => {});
    } catch {
      // Ignore synchronous cancellation failures
    }
  };

  let activeReject: ((err: Error) => void) | null = null;
  const onAbort = (): void => {
    const reject = activeReject;
    activeReject = null;
    triggerCancel();
    if (reject) {
      reject(new Error("Log stream aborted"));
    }
  };

  const readNextChunk = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (!signal) {
      return readChunk();
    }
    if (signal.aborted) {
      return Promise.reject(new Error("Log stream aborted"));
    }
    return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
      let settled = false;
      const onResolve = (res: ReadableStreamReadResult<Uint8Array>): void => {
        if (settled) return;
        settled = true;
        activeReject = null;
        resolve(res);
      };
      const onReject = (err: unknown): void => {
        if (settled) return;
        settled = true;
        activeReject = null;
        reject(err);
      };
      activeReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      readChunk().then(onResolve, onReject);
    });
  };

  if (signal) {
    if (signal.aborted) {
      triggerCancel();
      try {
        reader.releaseLock();
      } catch {
        // Ignore if reader lock cannot be released while cancel is pending
      }
      throw new Error("Log stream aborted");
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    while (true) {
      if (signal?.aborted) {
        throw new Error("Log stream aborted");
      }
      if (readCount >= MAX_LOG_STREAM_READS) {
        streamCapped = true;
        triggerCancel();
        break;
      }
      readCount += 1;
      const { done, value } = await readNextChunk();
      if (signal?.aborted) {
        throw new Error("Log stream aborted");
      }
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remainingAllowance = safeMaxTotalBytes - totalRead;
      let piece: Uint8Array;
      if (value.byteLength > remainingAllowance) {
        piece = remainingAllowance > 0 ? value.subarray(0, remainingAllowance) : EMPTY_BYTES;
        totalRead = safeMaxTotalBytes;
        streamCapped = true;
      } else {
        piece = value;
        totalRead += value.byteLength;
      }

      if (piece.byteLength > 0) {
        if (piece.byteLength > safeMaxBytes) {
          piece = piece.subarray(piece.byteLength - safeMaxBytes);
        }
        if (usesDefaultReader || piece.buffer.byteLength > 2 * piece.byteLength) {
          piece = piece.slice();
        }
        if (piece.byteLength === safeMaxBytes) {
          chunks = [piece];
          headIdx = 0;
          headOffset = 0;
          bufferedBytes = safeMaxBytes;
        } else {
          chunks.push(piece);
          bufferedBytes += piece.byteLength;

          let excess = bufferedBytes - safeMaxBytes;
          while (excess > 0 && headIdx < chunks.length) {
            const headChunk = chunks[headIdx]!;
            const available = headChunk.byteLength - headOffset;
            if (available <= excess) {
              excess -= available;
              bufferedBytes -= available;
              chunks[headIdx] = EMPTY_BYTES;
              headIdx += 1;
              headOffset = 0;
            } else {
              headOffset += excess;
              bufferedBytes -= excess;
              excess = 0;
            }
          }

          if (headIdx > 64 && headIdx * 2 >= chunks.length) {
            chunks = chunks.slice(headIdx);
            headIdx = 0;
          }
        }
      }

      if (streamCapped) {
        triggerCancel();
        break;
      }
    }
  } catch (err) {
    triggerCancel();
    throw err;
  } finally {
    activeReject = null;
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore if reader lock cannot be released while cancel or read is pending
    }
  }

  const combined = new Uint8Array(bufferedBytes);
  let writeOffset = 0;
  for (let i = headIdx; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const slice = i === headIdx && headOffset > 0 ? chunk.subarray(headOffset) : chunk;
    if (slice.byteLength === 0) continue;
    combined.set(slice, writeOffset);
    writeOffset += slice.byteLength;
  }

  const headTrimmed = totalRead > safeMaxBytes;
  const cleanBytes = trimIncompleteUtf8Edges(combined, headTrimmed, streamCapped);
  let decoded = new TextDecoder("utf-8").decode(cleanBytes);

  if (headTrimmed) {
    const firstNewline = decoded.indexOf("\n");
    if (firstNewline >= 0) {
      decoded = decoded.slice(firstNewline + 1);
    }
  }

  if (streamCapped) {
    const lastNewline = decoded.lastIndexOf("\n");
    if (lastNewline >= 0) {
      decoded = decoded.slice(0, lastNewline);
    }
  }

  return {
    text: decoded,
    truncated: headTrimmed || streamCapped,
    streamCapped,
  };
}

export async function readResponseTailText(
  response: Response,
  maxBytes = DEFAULT_MAX_LOG_BYTES,
  maxTotalBytes = DEFAULT_MAX_LOG_STREAM_BYTES,
  signal?: AbortSignal,
): Promise<ResponseTailTextResult> {
  const { text, truncated } = await readResponseTailTextDetailed(
    response,
    maxBytes,
    maxTotalBytes,
    signal,
  );
  return { text, truncated };
}

async function readBoundedError(
  response: Response,
  maxChars = 280,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const { text } = await readResponseTailTextDetailed(response, 4096, 16_384, signal);
    return text.replace(/\s+/g, " ").trim().slice(0, maxChars);
  } catch {
    return "";
  }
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

function isDividerChar(code: number): boolean {
  // '=', '-', '*', '_', '#'
  return code === 61 || code === 45 || code === 42 || code === 95 || code === 35;
}

function isBannerDividerLine(trimmed: string): boolean {
  const len = trimmed.length;
  if (len < 6) return false;
  if (
    !isDividerChar(trimmed.charCodeAt(0)) ||
    !isDividerChar(trimmed.charCodeAt(1)) ||
    !isDividerChar(trimmed.charCodeAt(2)) ||
    !isDividerChar(trimmed.charCodeAt(len - 3)) ||
    !isDividerChar(trimmed.charCodeAt(len - 2)) ||
    !isDividerChar(trimmed.charCodeAt(len - 1))
  ) {
    return false;
  }
  // Preserve JS `.` semantics: reject embedded line terminators (`\r`, `\n`, `\u2028`, `\u2029`)
  for (let i = 3; i < len - 3; i++) {
    const ch = trimmed.charCodeAt(i);
    if (ch === 0x0a || ch === 0x0d || ch === 0x2028 || ch === 0x2029) {
      return false;
    }
  }
  return true;
}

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
    if (isBannerDividerLine(trimmed)) return true;
    if (trimmed.includes("开源 by https://github.com/")) return true;
    for (const bp of DIGEST_BOILERPLATE_PREFIXES) {
      if (trimmed.startsWith(bp)) return true;
    }
  }
  return false;
}

interface ExtractCleanActionLogOptions {
  maxLines: number;
  forDigest?: boolean;
  extractRegex?: string;
  budget?: RegexStepBudget;
}

/**
 * Cleans raw GitHub Actions job logs:
 * - Strips leading UTC timestamps (even when nested), ANSI codes, and Serilog `[HH:MM:SS INF]` tags
 * - Skips verbose `##[group] ... ##[endgroup]`, checkout git noise, pip bars, and push webhook receipts
 * - Stops before `Post job cleanup.` teardown noise
 */
export function extractCleanActionLog(
  rawLog: string,
  options: ExtractCleanActionLogOptions = { maxLines: 20 },
): string {
  return extractCleanActionLogDetailed(rawLog, options).log;
}

function extractCleanActionLogDetailed(
  rawLog: string,
  options: ExtractCleanActionLogOptions,
): { log: string; regexBudgetExhausted: boolean } {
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
  let regexBudgetExhausted = false;
  if (options.extractRegex) {
    const compiled = compileSafeExtractRegex(options.extractRegex, options.budget);
    if (compiled.ok) {
      const { matched, budgetExceeded } = compiled.regex.filterLines(cleaned);
      regexBudgetExhausted = budgetExceeded;
      if (!budgetExceeded && matched.length > 0) {
        filtered = matched;
      }
    } else {
      regexBudgetExhausted = compiled.budgetExceeded === true;
    }
  }

  const maxLines = Number.isFinite(options.maxLines) ? Math.max(1, Math.floor(options.maxLines)) : 20;
  return { log: filtered.slice(-maxLines).join("\n"), regexBudgetExhausted };
}

interface DispatchWorkflowParams {
  pat: string;
  repo: string;
  workflow: string;
  ref: string;
  inputs?: Record<string, string>;
  timeoutMs?: number;
}

type DispatchWorkflowResponse =
  | { ok: true; status: number }
  | { ok: false; status: number; errorDetail: string };

function isAmbiguousGatewayStatus(status: number): boolean {
  return status === 502 || status === 504;
}

async function requestWorkflowDispatch(
  params: DispatchWorkflowParams,
): Promise<DispatchWorkflowResponse>;
async function requestWorkflowDispatch(
  params: DispatchWorkflowParams,
  detailed: true,
): Promise<DispatchWorkflowResponse | "indeterminate">;
async function requestWorkflowDispatch(
  params: DispatchWorkflowParams,
  detailed = false,
): Promise<DispatchWorkflowResponse | "indeterminate"> {
  const { owner, name } = parseRepoSlug(params.repo);
  const workflow = validateWorkflowRef(params.workflow);
  const url = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;

  const payload: { ref: string; inputs?: Record<string, string> } = {
    ref: params.ref,
  };
  if (params.inputs && Object.keys(params.inputs).length > 0) {
    payload.inputs = params.inputs;
  }

  const timeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? Math.floor(params.timeoutMs)
      : DEFAULT_API_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("Dispatch request timeout"));
  }, timeoutMs);

  try {
    const init: RequestInit = {
      method: "POST",
      headers: {
        ...buildGitHubHeaders(params.pat),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: controller.signal,
    };
    let resp: Response;
    try {
      resp = await fetch(url, init);
    } catch (err) {
      if (detailed) return "indeterminate";
      throw err;
    }

    if (resp.status === 204 || (detailed && resp.ok)) {
      void resp.body?.cancel().catch(() => {});
      return { ok: true, status: resp.status };
    }
    if (detailed && isAmbiguousGatewayStatus(resp.status)) {
      void resp.body?.cancel().catch(() => {});
      return "indeterminate";
    }

    const errorDetail = await readBoundedError(resp, 280, controller.signal);
    return {
      ok: false,
      status: resp.status,
      errorDetail: `HTTP ${resp.status}${errorDetail ? `: ${errorDetail}` : ""}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function dispatchWorkflow(
  params: DispatchWorkflowParams,
): Promise<{ ok: boolean; status: number; errorDetail?: string }> {
  return requestWorkflowDispatch(params);
}

export async function dispatchWorkflowDetailed(
  params: DispatchWorkflowParams,
): Promise<"accepted" | "indeterminate" | { outcome: "rejected"; error: string }> {
  try {
    const result = await requestWorkflowDispatch(params, true);
    if (result === "indeterminate") return result;
    if (result.ok) return "accepted";
    return { outcome: "rejected", error: result.errorDetail };
  } catch (err) {
    return { outcome: "rejected", error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Lower-bound clock-skew tolerance for matching `created_at` against `dispatchedAt`.
 * GitHub `created_at` has 1-second precision and comes from a different clock than the
 * Worker, so a run created by our dispatch may appear to be up to ~1s earlier than the
 * Worker timestamp. Kept small to limit adoption of pre-existing runs.
 */
export const DISPATCH_CLOCK_SKEW_MS = 2_000;

/**
 * Result of looking up the run created by our `workflow_dispatch`:
 * - `found`: heuristic match for our dispatch (oldest non-excluded same-ref
 *            `workflow_dispatch` run with `created_at >= dispatchedAt - DISPATCH_CLOCK_SKEW_MS`).
 * - `none`:  GitHub answered successfully and there is no qualifying run yet.
 * - `error`: the lookup itself failed (3xx / 4xx / 5xx / rate limit / network) — callers
 *            must NOT treat this as "missing", otherwise they would re-dispatch and double-run.
 */
export type RunLookupResult =
  | { kind: "found"; run: GitHubWorkflowRun }
  | { kind: "none" }
  | { kind: "error"; status: number };

/**
 * Finds the workflow run created by our `workflow_dispatch`.
 *
 * Heuristic boundary: GitHub's `POST /dispatches` returns HTTP 204 without a run ID, so
 * attribution correlates on `event=workflow_dispatch`, `head_branch`, the lower-bound
 * tolerance `created_at >= dispatchedAt - DISPATCH_CLOCK_SKEW_MS` (2s), and `excludeRunIds`
 * (in-flight items plus known settled runs). An unrecorded external manual trigger on the
 * exact same `repo#workflow#ref` — whether created inside the 2-second lower-bound window
 * or created later while our hub-dispatched run is still invisible — remains inherently
 * indistinguishable from our dispatch.
 */
export async function findMatchingWorkflowRun(params: {
  pat: string;
  repo: string;
  workflow: string;
  ref: string;
  dispatchedAtIso: string;
  /** Run IDs already claimed by tracked items or recent settled runs (never match them again). */
  excludeRunIds?: ReadonlySet<number>;
}): Promise<RunLookupResult> {
  let owner: string;
  let name: string;
  let encodedWorkflow: string;
  try {
    ({ owner, name } = parseRepoSlug(params.repo));
    encodedWorkflow = encodeURIComponent(validateWorkflowRef(params.workflow));
  } catch {
    return { kind: "error", status: 0 };
  }

  const dispatchedMs = Date.parse(params.dispatchedAtIso);
  if (!Number.isFinite(dispatchedMs)) {
    return { kind: "error", status: 0 };
  }
  const sinceMs = Math.max(0, dispatchedMs - DISPATCH_CLOCK_SKEW_MS);
  const sinceIso = new Date(sinceMs).toISOString().replace(/\.\d{3}Z$/, "Z");

  const url =
    `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/workflows/${encodedWorkflow}/runs` +
    `?per_page=20&event=workflow_dispatch&created=${encodeURIComponent(`>=${sinceIso}`)}`;

  let resp: Response;
  try {
    resp = await fetch(url, {
      headers: buildGitHubHeaders(params.pat),
      redirect: "manual",
      signal: AbortSignal.timeout(DEFAULT_API_FETCH_TIMEOUT_MS),
    });
  } catch {
    return { kind: "error", status: 0 };
  }

  if (!resp.ok) {
    void resp.body?.cancel().catch(() => {});
    return { kind: "error", status: resp.status };
  }

  let data: unknown;
  try {
    data = await resp.json();
  } catch {
    return { kind: "error", status: resp.status };
  }

  if (!isRecord(data) || !Array.isArray(data.workflow_runs)) {
    return { kind: "error", status: resp.status };
  }

  const validRuns: GitHubWorkflowRun[] = [];
  for (const entry of data.workflow_runs) {
    if (
      !isValidWorkflowRun(entry) ||
      typeof entry.event !== "string" ||
      entry.event.trim().length === 0
    ) {
      return { kind: "error", status: resp.status };
    }
    validRuns.push(entry);
  }

  const candidates = validRuns.filter(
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
  branch?: string;
}): Promise<GitHubWorkflowRun | null> {
  let owner: string;
  let name: string;
  let encodedWorkflow: string;
  let branchQuery: string;
  try {
    ({ owner, name } = parseRepoSlug(params.repo));
    encodedWorkflow = encodeURIComponent(validateWorkflowRef(params.workflow));
    branchQuery = params.branch === undefined ? "" : `branch=${encodeURIComponent(params.branch)}&`;
  } catch {
    return null;
  }
  const url = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/workflows/${encodedWorkflow}/runs?${branchQuery}per_page=1`;

  let resp: Response;
  try {
    resp = await fetch(url, {
      headers: buildGitHubHeaders(params.pat),
      redirect: "manual",
      signal: AbortSignal.timeout(DEFAULT_API_FETCH_TIMEOUT_MS),
    });
  } catch {
    return null;
  }

  if (!resp.ok) {
    void resp.body?.cancel().catch(() => {});
    return null;
  }

  try {
    const data: unknown = await resp.json();
    if (!isRecord(data) || !Array.isArray(data.workflow_runs)) {
      return null;
    }
    const first = data.workflow_runs[0];
    return isValidWorkflowRun(first) ? first : null;
  } catch {
    return null;
  }
}

export async function getWorkflowRun(params: {
  pat: string;
  repo: string;
  runId: number;
}): Promise<GitHubWorkflowRun | null> {
  let owner: string;
  let name: string;
  try {
    ({ owner, name } = parseRepoSlug(params.repo));
  } catch {
    return null;
  }
  const url = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/runs/${params.runId}`;

  let resp: Response;
  try {
    resp = await fetch(url, {
      headers: buildGitHubHeaders(params.pat),
      redirect: "manual",
      signal: AbortSignal.timeout(DEFAULT_API_FETCH_TIMEOUT_MS),
    });
  } catch {
    return null;
  }

  if (!resp.ok) {
    void resp.body?.cancel().catch(() => {});
    return null;
  }

  try {
    const run: unknown = await resp.json();
    return isValidWorkflowRun(run) ? run : null;
  } catch {
    return null;
  }
}

interface RerunFailedJobsParams {
  pat: string;
  repo: string;
  runId: number;
}

export async function rerunFailedJobsDetailed(
  params: RerunFailedJobsParams,
): Promise<"accepted" | "indeterminate" | "rejected"> {
  let owner: string;
  let name: string;
  try {
    ({ owner, name } = parseRepoSlug(params.repo));
  } catch {
    return "rejected";
  }
  const url = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/runs/${params.runId}/rerun-failed-jobs`;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("Rerun request timeout"));
  }, DEFAULT_API_FETCH_TIMEOUT_MS);

  let resp: Response;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: buildGitHubHeaders(params.pat),
      redirect: "manual",
      signal: controller.signal,
    });
  } catch {
    return "indeterminate";
  } finally {
    clearTimeout(timer);
  }

  void resp.body?.cancel().catch(() => {});
  if (isAmbiguousGatewayStatus(resp.status)) return "indeterminate";
  return resp.ok ? "accepted" : "rejected";
}

export async function rerunFailedJobs(params: RerunFailedJobsParams): Promise<boolean> {
  return (await rerunFailedJobsDetailed(params)) === "accepted";
}

export interface FetchRunLogTailParams {
  pat: string;
  repo: string;
  runId: number;
  runAttempt?: number;
  maxLines: number;
  forDigest?: boolean;
  extractRegex?: string;
  budget?: RegexStepBudget;
  maxTotalBytes?: number;
  timeoutMs?: number;
  /** Optional callback invoked immediately before each outbound `fetch` hop (at most 3). */
  onSubrequest?: () => void;
}

export interface FetchRunLogTailResult {
  log: string;
  streamCapped: boolean;
  failed: boolean;
  regexBudgetExhausted: boolean;
}

export async function fetchRunLogTailDetailed(
  params: FetchRunLogTailParams,
): Promise<FetchRunLogTailResult> {
  const failedResult: FetchRunLogTailResult = {
    log: "",
    streamCapped: false,
    failed: true,
    regexBudgetExhausted: false,
  };
  let owner: string;
  let name: string;
  try {
    ({ owner, name } = parseRepoSlug(params.repo));
  } catch {
    return failedResult;
  }

  const timeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? Math.floor(params.timeoutMs)
      : DEFAULT_LOG_FETCH_TIMEOUT_MS;

  const runAttempt = parseRunAttempt(params.runAttempt);
  if (params.runAttempt !== undefined && runAttempt === undefined) {
    return failedResult;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("Log fetch timeout"));
  }, timeoutMs);

  try {
    const attemptPath = runAttempt === undefined ? "" : `/attempts/${runAttempt}`;
    const jobsUrl =
      `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/runs/${params.runId}${attemptPath}/jobs?per_page=10`;
    params.onSubrequest?.();
    const jobsResp = await fetch(jobsUrl, {
      headers: buildGitHubHeaders(params.pat),
      redirect: "manual",
      signal: controller.signal,
    });
    if (!jobsResp.ok) {
      void jobsResp.body?.cancel().catch(() => {});
      return failedResult;
    }

    const jobsData: unknown = await jobsResp.json();
    if (!isRecord(jobsData) || !Array.isArray(jobsData.jobs)) {
      return failedResult;
    }

    const jobs: GitHubWorkflowJob[] = [];
    for (const entry of jobsData.jobs) {
      if (!isValidWorkflowJob(entry)) {
        return failedResult;
      }
      jobs.push(entry);
    }

    const targetJob =
      jobs.find((j) => j.conclusion === "failure" || j.conclusion === "timed_out") ??
      jobs[jobs.length - 1];
    if (!targetJob) {
      return { ...failedResult, failed: false };
    }

    const logEndpoint = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/jobs/${targetJob.id}/logs`;
    params.onSubrequest?.();
    const redirectResp = await fetch(logEndpoint, {
      headers: buildGitHubHeaders(params.pat),
      redirect: "manual",
      signal: controller.signal,
    });

    let finalResp: Response;
    if (redirectResp.status >= 300 && redirectResp.status < 400) {
      const rawLocation = redirectResp.headers.get("Location");
      void redirectResp.body?.cancel().catch(() => {});
      if (!rawLocation) {
        return failedResult;
      }
      const safeTarget = isSafeLogRedirectUrl(rawLocation);
      if (!safeTarget) {
        return failedResult;
      }
      params.onSubrequest?.();
      finalResp = await fetch(safeTarget.toString(), {
        headers: { "User-Agent": USER_AGENT },
        redirect: "manual",
        signal: controller.signal,
      });
    } else {
      finalResp = redirectResp;
    }

    if (!finalResp.ok) {
      void finalResp.body?.cancel().catch(() => {});
      return failedResult;
    }

    const { text, streamCapped } = await readResponseTailTextDetailed(
      finalResp,
      DEFAULT_MAX_LOG_BYTES,
      params.maxTotalBytes ?? DEFAULT_MAX_LOG_STREAM_BYTES,
      controller.signal,
    );
    const cleaned = extractCleanActionLogDetailed(text, {
      maxLines: params.maxLines,
      forDigest: params.forDigest,
      extractRegex: params.extractRegex,
      budget: params.budget,
    });
    return { ...cleaned, streamCapped, failed: false };
  } catch {
    return failedResult;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchRunLogTail(params: FetchRunLogTailParams): Promise<string> {
  const res = await fetchRunLogTailDetailed(params);
  if (res.failed) return "";
  if (res.streamCapped) {
    return res.log ? `${res.log}\n${LOG_STREAM_CAPPED_NOTICE}` : LOG_STREAM_CAPPED_NOTICE;
  }
  return res.log;
}

interface WorkflowKeepAliveParams {
  pat: string;
  repo: string;
  workflow: string;
}

interface WorkflowKeepAliveResult {
  repo: string;
  workflow: string;
  previousState: string;
  reEnabled: boolean;
  failed: boolean;
  subrequestsUsed: number;
}

export async function inspectWorkflowForKeepAlive(
  params: WorkflowKeepAliveParams,
): Promise<WorkflowKeepAliveResult & { enable?: () => Promise<boolean> }> {
  let owner: string;
  let name: string;
  let encodedWorkflow: string;
  try {
    ({ owner, name } = parseRepoSlug(params.repo));
    encodedWorkflow = encodeURIComponent(validateWorkflowRef(params.workflow));
  } catch {
    return {
      repo: params.repo,
      workflow: params.workflow,
      previousState: "invalid_target",
      reEnabled: false,
      failed: true,
      subrequestsUsed: 0,
    };
  }
  const baseUrl = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/workflows/${encodedWorkflow}`;

  let infoResp: Response;
  try {
    infoResp = await fetch(baseUrl, {
      headers: buildGitHubHeaders(params.pat),
      redirect: "manual",
      signal: AbortSignal.timeout(DEFAULT_API_FETCH_TIMEOUT_MS),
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
    void infoResp.body?.cancel().catch(() => {});
    return {
      repo: params.repo,
      workflow: params.workflow,
      previousState: `http_${infoResp.status}`,
      reEnabled: false,
      failed: true,
      subrequestsUsed: 1,
    };
  }

  let info: unknown;
  try {
    info = await infoResp.json();
  } catch {
    return {
      repo: params.repo,
      workflow: params.workflow,
      previousState: "invalid_json",
      reEnabled: false,
      failed: true,
      subrequestsUsed: 1,
    };
  }
  if (!isRecord(info) || typeof info.state !== "string") {
    return {
      repo: params.repo,
      workflow: params.workflow,
      previousState: "invalid_json",
      reEnabled: false,
      failed: true,
      subrequestsUsed: 1,
    };
  }
  const workflowState = info.state;
  if (workflowState !== "disabled_inactivity") {
    return {
      repo: params.repo,
      workflow: params.workflow,
      previousState: workflowState,
      reEnabled: false,
      failed: false,
      subrequestsUsed: 1,
    };
  }

  return {
    repo: params.repo,
    workflow: params.workflow,
    previousState: workflowState,
    reEnabled: false,
    failed: false,
    subrequestsUsed: 1,
    async enable() {
      try {
        const response = await fetch(`${baseUrl}/enable`, {
          method: "PUT",
          headers: buildGitHubHeaders(params.pat),
          redirect: "manual",
          signal: AbortSignal.timeout(DEFAULT_API_FETCH_TIMEOUT_MS),
        });
        void response.body?.cancel().catch(() => {});
        return response.status === 204;
      } catch {
        return false;
      }
    },
  };
}

export async function ensureWorkflowActive(
  params: WorkflowKeepAliveParams,
): Promise<WorkflowKeepAliveResult> {
  const { enable, ...inspection } = await inspectWorkflowForKeepAlive(params);
  if (!enable) return inspection;
  const reEnabled = await enable();
  return { ...inspection, reEnabled, failed: !reEnabled, subrequestsUsed: 2 };
}

export async function verifyGitHubPat(
  pat: string,
): Promise<{ ok: boolean; login?: string; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("GitHub PAT verification timeout"));
  }, DEFAULT_API_FETCH_TIMEOUT_MS);

  try {
    const init = { headers: buildGitHubHeaders(pat), signal: controller.signal };
    const resp = await fetch(`${GITHUB_API_BASE}/user`, init);
    if (resp.ok) {
      const user = (await resp.json()) as { login?: string };
      return { ok: true, login: user.login || "github-user" };
    }
    void resp.body?.cancel().catch(() => {});

    // Fine-grained PATs without Account profile read can still use /user/repos.
    const repoProbe = await fetch(`${GITHUB_API_BASE}/user/repos?per_page=1`, init);
    if (repoProbe.ok) {
      const repos = (await repoProbe.json()) as Array<{ owner?: { login?: string } }>;
      return { ok: true, login: repos[0]?.owner?.login || "fine-grained-pat" };
    }
    const detail = await readBoundedError(repoProbe, 120, controller.signal);
    return { ok: false, error: `HTTP ${repoProbe.status} ${detail}`.trim() };
  } finally {
    clearTimeout(timer);
  }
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
  const rawPage = params.page ?? 1;
  const page = Number.isFinite(rawPage) ? Math.max(1, Math.floor(rawPage)) : 1;
  const rawPerPage = params.perPage ?? params.maxRepos ?? 12;
  const perPage = Number.isFinite(rawPerPage)
    ? Math.min(Math.max(Math.floor(rawPerPage), 1), 18)
    : 12;

  const emptyResult: DiscoverWorkflowsResult = {
    candidates: [],
    page,
    perPage,
    scannedRepos: 0,
    hasMore: false,
    nextPage: null,
  };

  const reposUrl = `${GITHUB_API_BASE}/user/repos?per_page=${perPage}&page=${page}&sort=updated&affiliation=owner`;
  let reposResp: Response;
  try {
    reposResp = await fetch(reposUrl, {
      headers: buildGitHubHeaders(params.pat),
      signal: AbortSignal.timeout(DEFAULT_API_FETCH_TIMEOUT_MS),
    });
  } catch {
    return emptyResult;
  }
  if (!reposResp.ok) {
    void reposResp.body?.cancel().catch(() => {});
    return emptyResult;
  }

  const linkHeader = reposResp.headers.get("Link") ?? "";
  const hasLinkHeader = linkHeader.length > 0;
  const hasLinkNext = /<[^>]+>;\s*rel="next"/i.test(linkHeader);

  let repos: unknown;
  try {
    repos = await reposResp.json();
  } catch {
    return emptyResult;
  }
  if (!Array.isArray(repos)) {
    return emptyResult;
  }

  const hasMore = hasLinkHeader ? hasLinkNext : repos.length >= perPage;

  const candidates: DiscoveredWorkflowCandidate[] = [];
  for (const r of repos) {
    if (!isRecord(r) || typeof r.full_name !== "string") {
      continue;
    }
    const fullName = r.full_name;
    const repoPrivate = typeof r.private === "boolean" ? r.private : false;
    const defaultBranch =
      typeof r.default_branch === "string" && r.default_branch.trim()
        ? r.default_branch
        : "main";

    let owner: string;
    let name: string;
    try {
      ({ owner, name } = parseRepoSlug(fullName));
    } catch {
      continue;
    }

    const wfUrl = `${GITHUB_API_BASE}/repos/${owner}/${name}/actions/workflows?per_page=10`;
    let wfResp: Response;
    try {
      wfResp = await fetch(wfUrl, {
        headers: buildGitHubHeaders(params.pat),
        signal: AbortSignal.timeout(DEFAULT_API_FETCH_TIMEOUT_MS),
      });
    } catch {
      continue;
    }
    if (!wfResp.ok) {
      void wfResp.body?.cancel().catch(() => {});
      continue;
    }
    let wfData: unknown;
    try {
      wfData = await wfResp.json();
    } catch {
      continue;
    }
    if (!isRecord(wfData) || !Array.isArray(wfData.workflows)) {
      continue;
    }
    for (const wf of wfData.workflows) {
      if (!isRecord(wf) || typeof wf.path !== "string") continue;
      if (!wf.path.startsWith(".github/workflows/")) continue;
      const wfFile = wf.path.replace(".github/workflows/", "");
      if (!wfFile.endsWith(".yml") && !wfFile.endsWith(".yaml")) continue;

      const key = `${fullName}#${wfFile}`;
      const lowerKey = `${fullName.toLowerCase()}#${wfFile}`;
      const likelyCi =
        /^(?:ci|test|tests|release|publish|verify|codeql|lint|build|deploy|pages|empty-commit-keepalive)\.ya?ml$/i.test(
          wfFile,
        );
      const workflowName =
        typeof wf.name === "string" && wf.name.trim() ? wf.name : wfFile;
      candidates.push({
        repo: fullName,
        repoPrivate,
        workflowName,
        workflowFile: wfFile,
        defaultBranch,
        alreadyManaged: params.managedKeys.has(key) || params.managedKeys.has(lowerKey),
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
