import defaultJobsConfig from "../jobs.config.json";
import { parseCronExpression, validateTimeZone } from "./cron";
import type { AppEnv, HubConfig, HubPersistedState, JobConfig } from "./types";

export const HUB_STATE_KV_KEY = "hub:state";
export const DYNAMIC_JOBS_KV_KEY = "config:jobs";

export type ConfigValidationOptions = {
  strict?: boolean;
  existingJobs?: readonly JobConfig[];
  allowHistoricalLongIds?: boolean;
};

export class ConfigValidationError extends Error {
  readonly status = 400;
}

function fail(message: string): never {
  throw new ConfigValidationError(message);
}

const REPO = /^[A-Za-z\d](?:[\w-]{0,37}[A-Za-z\d])?\/[\w.-]{1,100}$/;
const BAD_FILE = /^\s*\.{1,2}\s*$|[/\\\x00-\x1f\x7f-\x9f\uD800-\uDFFF]/u;
const WILDCARDS = [".", "[^]", "[\\s\\S]", "[\\S\\s]", "[\\w\\W]", "[\\W\\w]", "[\\d\\D]", "[\\D\\d]"];
const REGEX_TOKEN = /^(?:\\(?:u[\da-f]{4}|x[\da-f]{2}|c[a-z]|[\s\S])|\[(?:\\[\s\S]|[^\]\\])*\]?|\(\?:|\(\?<[^>]*>)/i;

function checkPattern(raw: string) {
  if (raw.length > 256) fail("Invalid or unsafe extractRegex");
  const expr = raw.trim();
  if (!expr) return;
  const reject = () => fail("Invalid or unsafe extractRegex");
  try { new RegExp(expr, "i"); } catch { reject(); }

  type Group = { complex: boolean; wide: boolean };
  const stack: Group[] = [];
  let atom: "plain" | "wild" | { group: Group } | undefined;
  let caret = false, variable = 0, wild = 0;
  for (let i = 0; i < expr.length; i++) {
    const tail = expr.slice(i), ch = tail[0]!;
    const quant = atom ? /^(?:\{(\d+)(?:,(\d*))?\}|[*+?])\??/.exec(tail) : null;
    const token = quant?.[0] ?? REGEX_TOKEN.exec(tail)?.[0] ?? ch;
    i += token.length - 1;
    const parent = stack[stack.length - 1];
    if (quant) {
      const [, lo, hi] = quant;
      const min = lo ? Number(lo) : ch === "+" ? 1 : 0;
      const max = ch === "?" ? 1 : lo && hi !== "" ? Number(hi ?? lo) : Infinity;
      if (min > 128 || Number(hi) > 128 || max < min) reject();
      if (max > 1 && typeof atom === "object" && atom.group.complex) reject();
      if (parent) parent.complex = true;
      if (max > min) {
        if (++variable > 3) reject();
        const isWild = atom === "wild" ||
          (typeof atom === "object" && !atom.group.complex && atom.group.wide);
        if (max > 1 && isWild && expr[i + 1] !== "$" && ++wild > 1) reject();
      }
      atom = undefined;
    } else if (/^(?:\\(?:[1-9]|k<)|\(\?<?[=!])/.test(tail)) {
      reject();
    } else if (ch === "(") {
      stack.push({ complex: false, wide: false });
      atom = undefined;
    } else if (ch === ")") {
      const group = stack.pop()!, outer = stack[stack.length - 1];
      if (outer) {
        outer.complex ||= group.complex;
        outer.wide ||= group.wide;
      }
      atom = { group };
    } else if ("|^$".includes(ch)) {
      if (ch === "|" && parent) parent.complex = true;
      atom = undefined;
    } else {
      atom = !caret && WILDCARDS.includes(token) ? "wild" : "plain";
      if (parent && atom === "wild") parent.wide = true;
    }
    caret = ch === "^";
  }
}

export function validateJobId(raw: unknown, maxBytes = Infinity): string {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!/^[\w-]+$/.test(id)) fail("Invalid job id (use letters, digits, hyphens, underscores)");
  if (id.length > maxBytes) fail(`Job id "${id}" exceeds ${maxBytes} UTF-8 bytes`);
  return id;
}

function schedule(tz: string, cron?: string) {
  try {
    if (cron !== undefined) parseCronExpression(cron);
    validateTimeZone(tz);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

export function normalizeAndValidateConfig(
  raw: HubConfig, fallbackTz: string, options: ConfigValidationOptions = {},
): HubConfig {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.jobs))
    fail("Invalid configuration: `jobs` must be an array");
  const strict = options.strict === true;
  function text(key: string, v: unknown, optional = false, legacy = "") {
    if ((optional && v === undefined) || (!strict && v === null)) return legacy;
    return typeof v === "string" ? v.trim() : fail(`Field "${key}" must be a string`);
  }
  function targetField(key: "repo" | "workflow", value: unknown) {
    if (typeof value === "string") return value;
    if (strict) fail(`Field "${key}" must be a string`);
    return "";
  }
  const tz = text("timezone", raw.timezone, true) || fallbackTz || "Asia/Shanghai";
  const title = text("title", raw.title, true) || "📋 GitHub Actions 定时任务战报";
  schedule(tz);
  const byId = strict ? new Map(options.existingJobs?.map(j => [j.id, j])) : undefined;
  const seen = new Set<string>();
  const jobs = raw.jobs.map((j): JobConfig => {
    if (!j || typeof j !== "object" || Array.isArray(j)) fail("Each job must be an object");
    const old = typeof j.id === "string" ? byId?.get(j.id.trim()) : undefined;
    const limit = strict ? (old || options.allowHistoricalLongIds ? 128 : 60) : Infinity;
    const id = validateJobId(j.id, limit);
    if (seen.has(id)) fail(`Duplicate job id "${id}" in configuration`);
    seen.add(id);
    const name = text("name", j.name) || id;
    const repo = targetField("repo", j.repo).trim();
    const rawWorkflowStr = targetField("workflow", j.workflow);
    const validWorkflowChars = !BAD_FILE.test(rawWorkflowStr);
    const workflow = rawWorkflowStr.trim();
    const cron = text("cron", j.cron, false, "0 8 * * *");
    const ref = text("ref", j.ref, true) || "main";
    const timezone = text("timezone", j.timezone, true) || tz;
    const extractRegex = typeof j.extractRegex === "string" ? j.extractRegex : undefined;
    const inputs = strict ? j.inputs : j.inputs ?? undefined;
    const validRepo = REPO.test(repo) && !repo.endsWith(".");
    const validTarget = Boolean(validRepo && workflow && workflow.length <= 255 && validWorkflowChars);
    if (strict && !validTarget) {
      fail(validRepo ? "Workflow must be a valid filename or numeric ID" : "Repository must be a valid owner/repo slug");
    }
    schedule(timezone, cron);

    if (strict) {
      if (inputs !== undefined && (inputs === null || typeof inputs !== "object" || Array.isArray(inputs) ||
        ![null, Object.prototype].includes(Object.getPrototypeOf(inputs)) ||
        Object.values(inputs).some(v => typeof v !== "string"))) {
        fail('Field "inputs" must be an object with string values');
      }
      for (const [key, min, max] of [["maxRetries", 0, 5], ["timeoutMinutes", 1, 360]] as const) {
        const v = j[key];
        if (v === undefined) continue;
        if (!Number.isFinite(v)) fail(`Field "${key}" must be a finite number`);
        if (!Number.isInteger(v) || v < min || v > max) {
          fail(`Field "${key}" must be an integer between ${min} and ${max}`);
        }
      }
      for (const key of ["keepAlive", "enabled"] as const) {
        if (j[key] !== undefined && typeof j[key] !== "boolean") fail(`Field "${key}" must be a boolean`);
      }
      if (j.extractRegex !== undefined) {
        if (extractRegex === undefined) fail('Field "extractRegex" must be a string');
        if (extractRegex !== old?.extractRegex) checkPattern(extractRegex);
      }
    }
    return {
      ...j, id, name, repo, workflow, ref, cron, timezone, inputs, extractRegex,
      maxRetries: j.maxRetries ?? 1, timeoutMinutes: j.timeoutMinutes ?? 75,
      keepAlive: j.keepAlive ?? true,
      enabled: !strict && (!validTarget || j.cron === null) ? false : j.enabled ?? true,
    };
  });
  return { title, timezone: tz, jobs };
}

export async function loadHubConfig(env: AppEnv): Promise<HubConfig> {
  const tz = env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const json = await env.STATE_KV.get(DYNAMIC_JOBS_KV_KEY);
  return normalizeAndValidateConfig(json ? JSON.parse(json) : defaultJobsConfig, tz);
}

function dict<T>(source?: Record<string, T>) {
  const copy: Record<string, T> = Object.create(null);
  for (const [key, value] of Object.entries(source ?? {})) copy[key] = value;
  return copy;
}

function projectState({
  firedMap, pausedJobs, activeBatches, latestRuns, lastKeepAliveAt, keepAliveCursor: cursor, lastMissingPatAlertAt,
}: Partial<HubPersistedState>): HubPersistedState {
  return {
    firedMap: dict(firedMap),
    pausedJobs: Array.isArray(pausedJobs) ? pausedJobs : [],
    activeBatches: Array.isArray(activeBatches) ? activeBatches : [],
    latestRuns: dict(latestRuns), lastKeepAliveAt,
    keepAliveCursor: typeof cursor === "number" && cursor >= 0 ? Math.floor(cursor) : undefined,
    lastMissingPatAlertAt,
  };
}

export async function loadHubState(env: AppEnv): Promise<HubPersistedState> {
  return projectState(await env.STATE_KV.get<Partial<HubPersistedState>>(HUB_STATE_KV_KEY, "json") ?? {});
}

export async function saveHubState(env: AppEnv, state: HubPersistedState, nowMs = Date.now()): Promise<void> {
  const next = projectState(state);
  for (const [id, ms] of Object.entries(next.firedMap)) {
    if (!(nowMs - ms <= 48 * 3600_000)) delete next.firedMap[id];
  }
  await env.STATE_KV.put(HUB_STATE_KV_KEY, JSON.stringify(next));
}
