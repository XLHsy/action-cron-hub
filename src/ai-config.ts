import { RECOMMENDED_ACTIONS } from "./catalog";
import {
  allocateCollisionSafeJobId,
  areNormalizedJobsEquivalentWithoutId,
  isSameJobTarget,
  loadHubConfig,
  loadHubConfigSnapshot,
  loadHubState,
  MAX_JOB_ID_LENGTH,
  normalizeAndValidateConfig,
  normalizeSingleJob,
  saveHubState,
} from "./config";
import { parseCronExpression, validateTimeZone } from "./cron";
import { parseRepoSlug } from "./github";
import {
  cleanupJobRuntimeState,
  drainPendingJobCleanup,
  persistManagedConfig,
} from "./job-store";
import type { AiConfigAction, AiConfigPlan, AppEnv, HubConfig, JobConfig, JobConfigInput } from "./types";

export const MAX_AI_PROMPT_CHARS = 4096, AI_PLAN_KV_PREFIX = "ai:plan:", AI_DONE_KV_PREFIX = "ai:done:";
export const AI_PLAN_TTL_SECONDS = 30 * 60, AI_DONE_TTL_SECONDS = 24 * 3600;
const MAX_NEW_CRON_CHARS = 256, MAX_LLM_RESPONSE_BYTES = 65_536;
const HIGH_FREQ_NOTICE = "⚠️ 提示：该 Cron 最小间隔小于 5 分钟；Cloudflare Worker 5 分钟心跳每次巡检同一任务最多执行 1 次最新命中。";
export class AiPlanValidationError extends Error { constructor(m: string) { super(m); this.name = "AiPlanValidationError"; } }
export class AiPlanConflictError extends Error { constructor(m: string) { super(m); this.name = "AiPlanConflictError"; } }
type CronClass = { status: "none" } | { status: "valid"; cron: string } | { status: "ambiguous_multiple"; crons: string[] } | { status: "malformed" };
const MONTH_RE = /^(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)$/i, DOW_RE = /^(?:SUN|MON|TUE|WED|THU|FRI|SAT)$/i;
const NUM_ATOM_RE = /^(?:0*[1-9]\d?|0+)$/, CRON_SPLIT_RE = /[\s()（）[\]【】「」『』"'`。，；;]+/;
const CUE_WORD = /^(?:定时|改到|改为|改成|crontab|cron|schedule)[:：=]?$/i;
const CUE_PREFIX = /^(?:(?:定时|改到|改为|改成)[:：=]?|(?:crontab|cron|schedule)[:：=])/i;
const CUE_SEP = /(?:定时|改到|改为|改成|crontab|cron|schedule)[:：=]?$/i;
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const NON_OWNER = /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|sun|mon|tue|wed|thu|fri|sat)$/i;
const TRAIL_PUNCT = ".,;:!?，。；：！？)）]】」』\"'`", CN_CUES = ["定时", "改到", "改为", "改成"] as const;
const JOB_VERBS = {
  pause_job: /暂停|停用|停掉|先停|关闭|(?<![\w/.-])pause(?![\w/-])/i,
  resume_job: /恢复|启用|开启|重开|(?<![\w/.-])resume(?![\w/-])/i,
  remove_job: /删除|移除|取消纳管|(?<![\w/.-])(?:remove|delete)(?![\w/-])/i,
  update_cron: /改到|改为|改成|(?:改|调整|变更|设置|设定|更新)[^，。；]{0,80}(?:时间|定时|调度|cron|schedule)|(?:定时|cron)\s*[:：=]|(?<![\w/.-])(?:reschedule|schedule)(?![\w/-])|\b(?:change|set|update)\b[^，。；\r\n]{0,80}\b(?:cron|time(?!\s*zone\b))\b/i,
};
const ADD_VERB = /添加|加入|加进来|新增|(?<!取消)纳管|接入|创建|配置|(?<![\w/.-])(?:add|create|import|track)(?![\w/-])/i;
const NEGATION = /不要|别|勿|无需|不用|不必|不\s*(?:把|将|改|调整|设置|添加|加入|纳管|启用|恢复|删除|移除|暂停|停用|全部|所有)|\b(?:do not|don['’]t|not|never)\b/i;
const BULK_VERB = /(?:全部|所有)(?:任务|仓库|定时)?|(?<![\w./-])all(?:\s+jobs)?(?![\w./-])/i;
const EXCLUSION = /除了|除外|排除|不含|不包括|(?<![\w./-])(?:except|excluding|other\s+than|but\s+not)(?![\w./-])/gi;
const ADD_TAIL_CUE = /(?:添加|加入|加进来|新增|纳管|接入|创建|配置|(?<![\w/.-])(?:add|create|import|track))[:：=]?$/i;
const MERGE_FIELDS = ["name", "repo", "workflow", "ref", "cron", "timezone", "inputs", "maxRetries", "timeoutMinutes", "keepAlive", "extractRegex", "enabled"] as const;
const genPlanId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 16);
const normCron = (c: string) => c.trim().replace(/\s+/g, " ");

function parseNewCron(value: string) {
  const cron = normCron(value);
  if (cron.length > MAX_NEW_CRON_CHARS) throw new Error("Cron expression is too long");
  return parseCronExpression(cron);
}
const isSpaceCh = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;
const isCronAscii = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 42 || c === 47 || c === 44 || c === 45;
const isAllCronChars = (s: string) => { if (!s) return false; for (let i = 0; i < s.length; i++) if (!isCronAscii(s.charCodeAt(i))) return false; return true; };
function stripTrailingPunct(value: string, punctuation = TRAIL_PUNCT): string {
  let end = value.length;
  while (end > 0 && punctuation.includes(value[end - 1]!)) end -= 1;
  return value.slice(0, end);
}
const stripTrailingCronPunct = (value: string) => stripTrailingPunct(value, ",.?!？！");

function peelChineseTailCue(raw: string): string | null {
  let pos = -1;
  for (const cue of CN_CUES) { const idx = raw.lastIndexOf(cue); if (idx >= 0) pos = Math.max(pos, idx + cue.length); }
  if (pos >= 0 && (raw[pos] === ":" || raw[pos] === "：" || raw[pos] === "=")) pos += 1;
  if (pos < 0 || pos >= raw.length) return null;
  for (let i = pos; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 33 || (code > 126 && raw[i] !== "？" && raw[i] !== "＃")) return null;
  }
  return raw.slice(pos);
}
function isFieldToken(tok: string, alias: "none" | "month" | "dow"): boolean {
  if (!tok) return false;
  for (const part of tok.split(",")) {
    const segs = part.split("/");
    if (!part || segs.length > 2 || !segs[0] || (segs.length === 2 && !/^[0-9A-Za-z]+$/.test(segs[1]!))) return false;
    if (segs[0] === "*") continue;
    const dash = segs[0].split("-");
    if (dash.length > 2 || dash.some((a) => !NUM_ATOM_RE.test(a) && !(alias === "month" && MONTH_RE.test(a)) && !(alias === "dow" && DOW_RE.test(a)))) return false;
  }
  return true;
}
const fitsCronPos = (tok: string, pos: number): boolean =>
  pos <= 2 ? isFieldToken(tok, "none") : pos === 3 ? isFieldToken(tok, "month") : pos === 4 ? isFieldToken(tok, "dow")
    : /^\d+$/.test(tok) || isFieldToken(tok, "none") || (pos === 5 && DOW_RE.test(tok)) || (/[-,/]/.test(tok) && (isFieldToken(tok, "month") || isFieldToken(tok, "dow")));

function isWorkflowToken(raw: string): boolean {
  const clean = stripTrailingPunct(raw);
  const slash = clean.lastIndexOf("/");
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const prefix = slash >= 0 ? clean.slice(0, slash) : "";
  if (prefix && !/^[\w./-]+$/.test(prefix)) return false;
  const low = base.toLowerCase();
  return /^[\w][\w.-]*$/.test(base) && ((low.endsWith(".yml") && base.length > 4) || (low.endsWith(".yaml") && base.length > 5));
}
const isOptionKeyValueToken = (raw: string): boolean =>
  /^(?:ref|branch|tag|tz|timezone|name|retry|retries|maxRetries|timeout|timeoutMinutes|keepAlive|enabled|inputs?|regex|extractRegex)[:=]/i.test(raw);

export function classifyExplicitCron(text: string): CronClass {
  if (text.length > MAX_AI_PROMPT_CHARS) return { status: "malformed" };
  const clean = maskOptionSpans(text, scanOptionDataSpans(text));
  const trimmed = clean.trim();
  if (trimmed && !trimmed.includes("\n") && !trimmed.includes("\r")) {
    const solo = stripTrailingPunct(trimmed, "?!？！").split(/[ \t]+/);
    if (solo.length === 5) {
      const matchingFields = solo.filter((token, pos) => fitsCronPos(token, pos)).length;
      if (matchingFields === 5) {
        const joined = solo.join(" ");
        try { parseNewCron(joined); return { status: "valid", cron: joined }; } catch { return { status: "malformed" }; }
      }
      if (matchingFields === 4 && solo.some((token) => /^[\d*]/.test(token))) return { status: "malformed" };
    }
  }
  const valid = new Set<string>(); let bad = false, run: string[] = [], runCue = false, pendingCue = false;
  const flush = () => {
    if (!run.length) return;
    const j = run.join(" "), hasOp = /[*\/,-]|[A-Za-z]/.test(j);
    if (run.length >= 6) { if (hasOp || runCue) bad = true; }
    else if (run.length === 5 && (hasOp || runCue)) { try { parseNewCron(j); valid.add(j); } catch { bad = true; } }
    else if ((run.length === 3 || run.length === 4) && (j.includes("*") || runCue)) bad = true;
    run = []; runCue = false;
  };
  for (const line of clean.split(/\r?\n/)) {
    const tokens = line.split(CRON_SPLIT_RE).filter(Boolean);
    const addCommand = ADD_VERB.test(line) && extractRepoSlugsFromPrompt(line).length > 0;
    const isAddTargetToken = (token: string): boolean =>
      ADD_TAIL_CUE.test(token) ||
      isWorkflowToken(token) ||
      (token.includes("/") && extractRepoSlugsFromPrompt(token).length > 0);
    const followingFits = (index: number, firstPosition: number, count: number): boolean => {
      if (index + count >= tokens.length) return false;
      for (let offset = 0; offset < count; offset++) {
        if (!fitsCronPos(stripTrailingCronPunct(tokens[index + 1 + offset]!), firstPosition + offset)) return false;
      }
      return true;
    };

    for (const [index, raw] of tokens.entries()) {
      if (CUE_WORD.test(raw)) { flush(); pendingCue = true; continue; }
      let rem = raw; const pm = CUE_PREFIX.exec(rem);
      if (pm) { flush(); pendingCue = true; rem = rem.slice(pm[0].length); }
      else if (!isAllCronChars(rem)) { const tail = peelChineseTailCue(rem); if (tail) { flush(); pendingCue = true; rem = tail; } }
      const tok = stripTrailingCronPunct(rem);
      const endPunct = tok.length < rem.length;
      const sentencePunct = /[?!？！]/.test(rem.slice(tok.length));
      const position = run.length;
      const partial = position > 0 && position < 5;
      if (partial && sentencePunct && (position < 4 || !tok)) bad = true;

      if (tok && isAllCronChars(tok) && position > 0 && fitsCronPos(tok, position)) {
        run.push(tok);
      } else {
        const startsRun = fitsCronPos(tok, 0);
        const previous = tokens[index - 1] ?? "";
        const afterAddPosition = addCommand && isAddTargetToken(previous);
        const schedulePos = pendingCue || (afterAddPosition && !isAddTargetToken(rem) && !isOptionKeyValueToken(rem));
        if (schedulePos && !startsRun && Boolean(rem) && !/[\u4e00-\u9fff]/.test(rem) &&
            (followingFits(index, 0, 5) || followingFits(index, 1, 4))) bad = true;
        if (partial) {
          const following = tokens.slice(index + 1, index + 5 - position);
          const fitsRemainder = (runCue || following.some((token) => token.includes("*"))) &&
            followingFits(index, position + 1, 4 - position);
          if ((runCue && position >= 2) || fitsRemainder) bad = true;
        }
        flush();
        if (startsRun) {
          run = [tok];
          runCue = pendingCue || afterAddPosition;
        }
        pendingCue = CUE_SEP.test(raw);
      }
      if (endPunct) flush();
    }
    flush(); pendingCue = false;
  }
  return bad ? { status: "malformed" } : valid.size > 1 ? { status: "ambiguous_multiple", crons: Array.from(valid) }
    : valid.size === 1 ? { status: "valid", cron: Array.from(valid)[0]! } : { status: "none" };
}

function isSubFiveMinCron(cron: string): boolean {
  const p = parseCronExpression(cron), mins = Array.from(p.minutes).sort((a, b) => a - b);
  if (mins.length < 2) return false;
  for (let i = 1; i < mins.length; i++) if (mins[i]! - mins[i - 1]! < 5) return true;
  if (60 - mins[mins.length - 1]! + mins[0]! >= 5) return false;
  if (Array.from(p.hours).some((h) => h < 23 && p.hours.has(h + 1))) return true;
  if (!p.hours.has(23) || !p.hours.has(0)) return false;

  const matchesDay = (month: number, day: number, weekday: number) => {
    if (!p.months.has(month)) return false;
    const dom = p.daysOfMonth.has(day), dow = p.daysOfWeek.has(weekday);
    if (p.domWildcard) return p.dowWildcard || dow;
    if (p.dowWildcard) return dom;
    return dom || dow;
  };

  // This span includes every combination of leap-year status and January 1 weekday.
  for (let year = 2000; year < 2028; year++) {
    for (const month of p.months) {
      const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
      for (let day = 1; day <= daysInMonth; day++) {
        const weekday = (firstWeekday + day - 1) % 7;
        const monthEnds = day === daysInMonth;
        if (matchesDay(month, day, weekday) &&
            matchesDay(monthEnds ? month % 12 + 1 : month, monthEnds ? 1 : day + 1, (weekday + 1) % 7)) return true;
      }
    }
  }
  return false;
}
const withHighFreqNotice = (actions: AiConfigAction[], advice?: string) =>
  actions.some((a) => isSubFiveMinCron(a.type === "update_cron" ? a.newCron : a.type === "upsert_job" ? a.job.cron : "0 0 * * *"))
    ? (advice ? `${HIGH_FREQ_NOTICE}\n${advice}` : HIGH_FREQ_NOTICE) : advice;
const isValidGitHubSlugFormat = (o: string, r: string) => Boolean(o && r && OWNER_RE.test(o) && !o.endsWith("-") && !o.includes("--") && REPO_RE.test(r) && r !== "." && r !== "..");
export function isPlausibleGitHubRepoSlug(slug: string): boolean {
  const [o, r, extra] = slug.trim().split("/");
  return Boolean(o && r && extra === undefined && isValidGitHubSlugFormat(o, r) && !/^\d+$/.test(o) && !(NON_OWNER.test(o) && /^\d+$/.test(r)));
}
function extractRepoSlugsFromPrompt(prompt: string): string[] {
  const seen = new Map<string, string>();
  const add = (slug: string, bare: boolean) => { const [o, r, extra] = slug.split("/"); if (o && r && extra === undefined && (bare ? isPlausibleGitHubRepoSlug(slug) : isValidGitHubSlugFormat(o, r)) && !seen.has(slug.toLowerCase())) seen.set(slug.toLowerCase(), slug); };
  let rest = "";
  for (let i = 0; i < prompt.length; ) {
    const head = prompt.slice(i, i + 8).toLowerCase();
    if (head.startsWith("http://") || head === "https://") {
      let end = i; while (end < prompt.length && !/[\s()[\]"'`<>\u0080-\uffff]/.test(prompt[end]!)) end += 1;
      try { const u = new URL(stripTrailingPunct(prompt.slice(i, end))), h = u.hostname.toLowerCase(), segs = u.pathname.split("/").filter(Boolean); if ((h === "github.com" || h === "www.github.com") && segs.length >= 2) add(`${segs[0]}/${segs[1]!.replace(/\.git$/i, "")}`, false); } catch { /* ignore */ }
      rest += " "; i = end;
    } else { rest += prompt[i]!; i += 1; }
  }
  for (const [raw] of rest.matchAll(/[A-Za-z0-9._/%+~-]+/g)) {
    if (raw.includes("/")) add(stripTrailingPunct(raw).replace(/\.git$/i, ""), true);
  }
  return Array.from(seen.values());
}
function extractWorkflowFilesFromPrompt(prompt: string): string[] {
  const seen = new Set<string>(), isWf = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 46 || c === 45 || c === 95;
  for (let i = 0; i < prompt.length; ) {
    if (!isWf(prompt.charCodeAt(i))) { i += 1; continue; }
    let s = i; while (i < prompt.length && isWf(prompt.charCodeAt(i))) i += 1;
    let e = i; while (s < e && prompt[s] === ".") s += 1; while (e > s && prompt[e - 1] === ".") e -= 1;
    const tok = prompt.slice(s, e), low = tok.toLowerCase();
    if ((low.endsWith(".yml") && tok.length > 4) || (low.endsWith(".yaml") && tok.length > 5)) seen.add(tok);
  }
  return Array.from(seen);
}
interface ClauseSlice {
  raw: string;
  control: string;
  offset: number;
}
function splitClausesLinear(rawText: string, controlText: string): ClauseSlice[] {
  const out: ClauseSlice[] = []; let start = 0, objectDepth = 0, quoted = false;
  const push = (end: number) => {
    let s = start, e = end;
    while (s < e && /\s/.test(rawText[s]!)) s += 1;
    while (e > s && /\s/.test(rawText[e - 1]!)) e -= 1;
    if (s < e) out.push({ raw: rawText.slice(s, e), control: controlText.slice(s, e), offset: s });
  };
  for (let i = 0; i < controlText.length; ) {
    const ch = controlText[i]!;
    if (objectDepth || ch === "{") {
      if (quoted && ch === "\\") { i += 2; continue; }
      if (ch === '"') quoted = !quoted;
      else if (!quoted && ch === "{") objectDepth++;
      else if (!quoted && ch === "}") objectDepth--;
      i++;
      continue;
    }
    if ("\r\n;；，。".includes(ch) || ch === "并") { push(i); i += controlText.startsWith("并且", i) ? 2 : 1; start = i; continue; }
    if (controlText.startsWith("同时", i)) { push(i); i += 2; start = i; continue; }
    if (ch === "," && (i + 1 >= controlText.length || !/[A-Za-z0-9*]/.test(controlText[i + 1]!))) { push(i); i += 1; start = i; continue; }
    if (i > 0 && isSpaceCh(controlText.charCodeAt(i - 1)) && controlText.slice(i, i + 3).toLowerCase() === "and" && i + 3 < controlText.length && isSpaceCh(controlText.charCodeAt(i + 3))) { push(i); i += 3; start = i; continue; }
    i += 1;
  }
  push(controlText.length); return out;
}
async function readBoundedText(resp: Response, maxBytes: number): Promise<string | null> {
  const lenHeader = Number(resp.headers.get("content-length") || "");
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) { await resp.body?.cancel(); return null; }
  if (!resp.body) { const t = await resp.text(); return new TextEncoder().encode(t).byteLength <= maxBytes ? t : null; }
  const reader = resp.body.getReader(), chunks: Uint8Array[] = []; let total = 0;
  try {
    while (true) { const { done, value } = await reader.read(); if (done) break; if (value && (total += value.byteLength) > maxBytes) { await reader.cancel(); return null; } if (value) chunks.push(value); }
  } finally { reader.releaseLock(); }
  const merged = new Uint8Array(total); let off = 0;
  for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(merged);
}
type UpsertAction = Extract<AiConfigAction, { type: "upsert_job" }>;
const UPSERT_OPTION_FIELDS = ["ref", "timezone", "inputs", "maxRetries", "timeoutMinutes", "keepAlive", "extractRegex", "enabled"] as const;

function previousJobFields(job: JobConfigInput) {
  const required = ["id", "repo", "workflow", "cron", "name"] as const;
  return [...required, ...UPSERT_OPTION_FIELDS.filter((field) => job[field] !== undefined)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateUpsertExpected(action: UpsertAction): void {
  const expected: unknown = action.expected;
  if (expected === undefined) return;
  if (!isRecord(expected)) throw new Error("Invalid upsert_job expected");
  if (expected.mode === "insert" && Object.keys(expected).length === 1) return;
  if (expected.mode !== "update" || Object.keys(expected).length !== 3 ||
      typeof expected.jobId !== "string" || expected.jobId !== action.job.id.trim() ||
      !isRecord(expected.previous)) throw new Error("Invalid upsert_job expected");

  const previous = expected.previous;
  const fields = previousJobFields(action.job);
  if (Object.keys(previous).some((key) => !fields.some((field) => field === key)) ||
      previous.id !== expected.jobId || typeof previous.repo !== "string" ||
      typeof previous.workflow !== "string" || typeof previous.cron !== "string" ||
      typeof previous.name !== "string") throw new Error("Invalid upsert_job previous");
  parseRepoSlug(previous.repo);
  parseCronExpression(normCron(previous.cron));
  for (const field of UPSERT_OPTION_FIELDS) {
    const value = previous[field];
    if (!Object.prototype.hasOwnProperty.call(previous, field)) continue;
    const valid = field === "inputs" ? isRecord(value) && Object.values(value).every((entry) => typeof entry === "string")
      : field === "enabled" || field === "keepAlive" ? typeof value === "boolean"
      : field === "maxRetries" || field === "timeoutMinutes" ? typeof value === "number" && Number.isFinite(value)
      : typeof value === "string";
    if (!valid) throw new Error(`Invalid upsert_job previous ${field}`);
  }
}

function validateActionsSet(actions: AiConfigAction[], defaultTz: string, requireOldCron = false): void {
  const byId = new Map<string, Set<string>>(), cronsById = new Map<string, string>(), upsertKeys = new Set<string>();
  for (const a of actions) {
    if (!a || typeof a !== "object" || Array.isArray(a)) throw new AiPlanValidationError("Invalid action item");
    try {
      if (a.type === "upsert_job") {
        const j = a.job;
        if (!j || typeof j !== "object" || Array.isArray(j) || typeof j.id !== "string" || typeof j.repo !== "string" || typeof j.workflow !== "string" || typeof j.cron !== "string" || !/^[\w-]+$/.test(j.id.trim())) throw new Error("Invalid upsert_job");
        const [o, r, extra] = j.repo.trim().split("/");
        if (!o || !r || extra !== undefined || !isValidGitHubSlugFormat(o, r) || /^\d+$/.test(o)) throw new Error("Invalid repo slug");
        parseNewCron(j.cron);
        normalizeSingleJob({ ...j, id: j.id.trim().slice(0, MAX_JOB_ID_LENGTH) }, defaultTz, true);
        validateUpsertExpected(a);
      } else if (a.type === "update_cron") {
        if (typeof a.jobId !== "string" || !a.jobId.trim() || typeof a.newCron !== "string") throw new Error("Invalid update_cron");
        if (requireOldCron) {
          const oldCron = typeof a.oldCron === "string" ? normCron(a.oldCron) : "";
          if (!oldCron) throw new Error("Missing valid oldCron");
          parseCronExpression(oldCron);
        } else if (a.oldCron !== undefined && typeof a.oldCron !== "string") throw new Error("Invalid oldCron");
        parseNewCron(a.newCron);
      } else if (a.type === "pause_job" || a.type === "resume_job" || a.type === "remove_job") { if (typeof a.jobId !== "string" || !a.jobId.trim()) throw new Error("Invalid jobId"); }
      else throw new Error("Unknown action type");
    } catch (e) { throw new AiPlanValidationError(e instanceof Error ? e.message : String(e)); }
    const id = a.type === "upsert_job" ? a.job.id.trim() : a.jobId.trim(), kinds = byId.get(id) ?? new Set<string>();
    if ((a.type === "remove_job" && kinds.size > 0) || (a.type !== "remove_job" && kinds.has("remove_job")) || (a.type === "pause_job" && kinds.has("resume_job")) || (a.type === "resume_job" && kinds.has("pause_job")) || (a.type === "upsert_job" && kinds.has("update_cron")) || (a.type === "update_cron" && kinds.has("upsert_job"))) throw new AiPlanValidationError(`Contradictory actions for "${id}"`);
    if (a.type === "upsert_job") { const k = `${id}#${a.job.repo.trim().toLowerCase()}#${a.job.workflow.trim()}`; if (upsertKeys.has(k)) throw new AiPlanValidationError(`Duplicate upsert for "${id}"`); upsertKeys.add(k); }
    if (a.type === "update_cron") { const nc = normCron(a.newCron), prev = cronsById.get(id); if (prev && prev !== nc) throw new AiPlanValidationError(`Conflicting crons for "${id}"`); cronsById.set(id, nc); }
    kinds.add(a.type); byId.set(id, kinds);
  }
}
function planUpsert(job: JobConfigInput, config: HubConfig): UpsertAction {
  const canonical = ownRepositoryNames(job, config.jobs);
  if (!canonical.length) return { type: "upsert_job", job, expected: { mode: "insert" } };
  const existing = canonical.length === 1 ? canonical[0] : canonical.find((current) => current.id === job.id);
  if (!existing) throw new AiPlanConflictError("匹配到多个同名工作流，请指定任务 ID");
  const previous = Object.fromEntries(previousJobFields(job)
    .filter((field) => existing[field] !== undefined)
    .map((field) => [field, existing[field]]));
  return {
    type: "upsert_job",
    job: { ...job, id: existing.id },
    expected: { mode: "update", jobId: existing.id, previous },
  };
}

export const buildDeterministicUpsertPlan = (job: JobConfig, summary: string, config: HubConfig): AiConfigPlan => {
  const actions = [planUpsert(job, config)];
  validateActionsSet(actions, config.timezone || "Asia/Shanghai");
  return { planId: genPlanId(), engine: "builtin-nlp", summary, actions, adviceHtml: withHighFreqNotice(actions), createdAtMs: Date.now() };
};

const CN_WEEKDAY_MAP: Record<string, string> = {
  一: "1",
  二: "2",
  三: "3",
  四: "4",
  五: "5",
  六: "6",
  日: "0",
  天: "0",
};

/**
 * Extracts a 5-field cron expression from natural Chinese/English phrasing.
 * Examples:
 * - "每天早上8点半" -> "30 8 * * *"
 * - "每周一到周五晚上9点15" -> "15 21 * * 1-5"
 * - "每30分钟" -> "*\/30 * * * *"
 */
export function parseNaturalTimeToCron(text: string, precomputed?: CronClass): string | null {
  if (text.length > MAX_AI_PROMPT_CHARS) return null;
  const cls = precomputed ?? classifyExplicitCron(text);
  if (cls.status === "valid") return cls.cron;
  if (cls.status !== "none") return null;

  const everyMin = /每\s*(\d{1,2})\s*分钟/.exec(text);
  if (everyMin?.[1]) {
    const step = Number(everyMin[1]);
    if (step >= 1 && step <= 59) return `*/${step} * * * *`;
  }

  const everyHour = /每\s*(\d{1,2})\s*(?:个)?小时/.exec(text);
  if (everyHour?.[1]) {
    const step = Number(everyHour[1]);
    if (step >= 1 && step <= 23) return `0 */${step} * * *`;
  }

  let dow = "*";
  if (/工作日|周一[到至-]周五/.test(text)) {
    dow = "1-5";
  } else if (/周末|周六(?:和|、|及)?周[日天]/.test(text)) {
    dow = "0,6";
  } else {
    const singleDow = /每周([一二三四五六日天])/.exec(text);
    if (singleDow?.[1] && CN_WEEKDAY_MAP[singleDow[1]]) {
      dow = CN_WEEKDAY_MAP[singleDow[1]]!;
    }
  }

  const isPm = /(?:下午|晚上|每晚|傍晚|夜里|夜间|\bpm\b)/i.test(text);
  const isMidnight = /凌晨/.test(text);

  let hour: number | null = null;
  let minute = 0;

  const colonMatch = /(\d{1,2})\s*[:：]\s*(\d{1,2})/.exec(text);
  if (colonMatch?.[1] && colonMatch[2]) {
    hour = Number(colonMatch[1]);
    minute = Number(colonMatch[2]);
  } else {
    const cnTime = /(\d{1,2})\s*[点时](?:\s*(半|一刻|三刻|(\d{1,2})\s*分?))?/.exec(text);
    if (cnTime?.[1]) {
      hour = Number(cnTime[1]);
      if (cnTime[2] === "半") minute = 30;
      else if (cnTime[2] === "一刻") minute = 15;
      else if (cnTime[2] === "三刻") minute = 45;
      else if (cnTime[3]) minute = Number(cnTime[3]);
    }
  }

  if (hour === null || hour > 23 || minute > 59) {
    return null;
  }

  if (isPm && hour < 12) {
    hour += 12;
  } else if (isMidnight && hour === 12) {
    hour = 0;
  }

  const candidate = `${minute} ${hour} * * ${dow}`;
  parseCronExpression(candidate);
  return candidate;
}

function mentionsJobText(lower: string, value: string): boolean {
  const needle = value.toLowerCase();
  if (!needle) return false;
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    const before = lower[at - 1] ?? "", after = lower[end] ?? "";
    const left = !/[\w.-]/.test(needle[0]!) || !/[\w./-]/.test(before);
    const right = !/[\w.-]/.test(needle[needle.length - 1]!) ||
      (!/[\w/-]/.test(after) && (after !== "." || !/[\w./-]/.test(lower[end + 1] ?? "")));
    if (left && right) return true;
  }
  return false;
}

function matchExistingJobs(text: string, jobs: JobConfig[], repos: string[], workflows: string[], allowBulk = true): JobConfig[] {
  const lower = text.toLowerCase();
  const repoSet = new Set(repos.map((repo) => repo.toLowerCase()));
  const candidates = repoSet.size ? jobs.filter((job) => repoSet.has(job.repo.toLowerCase())) : jobs;
  const named = candidates.filter((job) => mentionsJobText(lower, job.id) || mentionsJobText(lower, job.name));
  if (workflows.length) {
    if (workflows.length !== 1) return [];
    const matches = (named.length ? named : candidates).filter((job) => job.workflow === workflows[0]);
    return matches.length === 1 ? matches : [];
  }
  if (named.length) return named;
  return repoSet.size || (allowBulk && BULK_VERB.test(text)) ? candidates : [];
}

function ownRepositoryNames(job: Pick<JobConfigInput, "repo" | "workflow">, jobs: JobConfig[]): JobConfig[] {
  const repo = job.repo.trim().toLowerCase(), workflow = job.workflow.trim();
  return jobs.filter((current) => current.repo.toLowerCase() === repo && current.workflow === workflow);
}

const OUTER_EXCLUSION_PUNCT = "()（）[]【】「」『』\"'`.,;:!?，。；：！？ \t\r\n";
function stripOuterPunct(value: string): string {
  let s = 0, e = value.length;
  while (s < e && OUTER_EXCLUSION_PUNCT.includes(value[s]!)) s += 1;
  while (e > s && OUTER_EXCLUSION_PUNCT.includes(value[e - 1]!)) e -= 1;
  return value.slice(s, e);
}

function matchSingleExclusionItem(rawItem: string, jobs: JobConfig[]): JobConfig[] {
  const outer = stripOuterPunct(rawItem);
  let trimmed = outer.replace(/^(?:the\s+)?(?:jobs?\s+|任务\s*)/i, "");
  const lowTrimmed = trimmed.toLowerCase();
  if (lowTrimmed.endsWith("任务")) trimmed = trimmed.slice(0, -2);
  else if (lowTrimmed.endsWith(" jobs") || lowTrimmed.endsWith("\tjobs")) trimmed = trimmed.slice(0, -5);
  else if (lowTrimmed.endsWith(" job") || lowTrimmed.endsWith("\tjob")) trimmed = trimmed.slice(0, -4);
  const core = stripOuterPunct(trimmed);
  if (!core) return [];
  const low = core.toLowerCase();
  const byIdentity = jobs.filter((job) => job.id.toLowerCase() === low || job.name.trim().toLowerCase() === low);
  if (byIdentity.length) return byIdentity;

  const repos = extractRepoSlugsFromPrompt(core);
  const workflows = extractWorkflowFilesFromPrompt(core);
  if (repos.length > 1 || workflows.length > 1 || (!repos.length && !workflows.length)) return [];
  const tokens = core.split(/\s+/).map(stripOuterPunct).filter(Boolean);
  const allTargetTokens = tokens.every((tok) =>
    tok === "的" || /^(?:workflow|file|repo)$/i.test(tok) ||
    isWorkflowToken(tok) || (tok.includes("/") && extractRepoSlugsFromPrompt(tok).length === 1),
  );
  return allTargetTokens ? matchExistingJobs(core, jobs, repos, workflows, false) : [];
}

function resolveExclusionTargets(controlText: string, jobs: JobConfig[]): JobConfig[] | null {
  const cleaned = stripOuterPunct(controlText);
  if (!cleaned) return null;
  const whole = matchSingleExclusionItem(cleaned, jobs);
  if (whole.length) return whole;
  const parts = cleaned.split(/[、,]|(?:和|与|及)/).map(stripOuterPunct).filter(Boolean);
  if (parts.length <= 1) return null;
  const resolved: JobConfig[] = [];
  for (const part of parts) {
    const hits = matchSingleExclusionItem(part, jobs);
    if (!hits.length) return null;
    resolved.push(...hits);
  }
  return resolved;
}

function describeClause(text: string, control: string, spans: OptionSpan[], index: number, jobs: JobConfig[]) {
  const repos = extractRepoSlugsFromPrompt(control);
  const workflows = extractWorkflowFilesFromPrompt(control);
  return {
    text, control, spans, index, repos, workflows,
    jobs: matchExistingJobs(control, jobs, repos, workflows),
    negated: NEGATION.test(control),
    cronClass: classifyExplicitCron(control),
    excludedIds: new Set<string>(),
    unresolvedExclusion: false,
  };
}

type PromptClause = ReturnType<typeof describeClause>;
const hasJobOperation = (text: string) => Object.values(JOB_VERBS).some((verb) => verb.test(text));

function describeClauses(prompt: string, jobs: JobConfig[], precomputedSpans?: OptionSpan[]): PromptClause[] {
  const spans = precomputedSpans ?? scanOptionDataSpans(prompt);
  const maskedPrompt = maskOptionSpans(prompt, spans);
  const clauses: PromptClause[] = [];
  let bulk: PromptClause | undefined;
  let pendingExclusions: string[] = [];
  let continuingExclusion = false;

  const exclude = (controlSlice: string) => {
    if (!bulk) { pendingExclusions.push(controlSlice); return; }
    const targets = resolveExclusionTargets(controlSlice, jobs);
    if (!targets || !targets.length) { bulk.unresolvedExclusion = true; return; }
    for (const job of targets) bulk.excludedIds.add(job.id);
  };

  const addClause = (rawSlice: string, controlSlice: string, sliceOffset: number) => {
    let s = 0, e = rawSlice.length;
    while (s < e && /\s/.test(rawSlice[s]!)) s += 1;
    while (e > s && /\s/.test(rawSlice[e - 1]!)) e -= 1;
    if (s >= e) return;
    const text = rawSlice.slice(s, e), control = controlSlice.slice(s, e);
    const absStart = sliceOffset + s, absEnd = sliceOffset + e;
    const localSpans = spans
      .filter((sp) => sp.end > absStart && sp.start < absEnd)
      .map((sp) => ({ kind: sp.kind, start: Math.max(0, sp.start - absStart), end: Math.min(e - s, sp.end - absStart) }));
    const clause = describeClause(text, control, localSpans, clauses.length, jobs);
    clauses.push(clause);
    if (hasJobOperation(control) || ADD_VERB.test(control)) {
      bulk = !clause.negated && hasJobOperation(control) && BULK_VERB.test(control) ? clause : undefined;
      if (bulk) pendingExclusions.forEach(exclude);
      pendingExclusions = [];
    }
  };

  for (const piece of splitClausesLinear(prompt, maskedPrompt)) {
    const markers = Array.from(piece.control.matchAll(EXCLUSION));
    if (!markers.length) {
      if (continuingExclusion) {
        const directTargets = resolveExclusionTargets(piece.control, jobs);
        if (directTargets) {
          exclude(piece.control);
          continue;
        }
        const startsNewOp =
          (hasJobOperation(piece.control) && (mentionsConcreteJob(piece.control, jobs) || BULK_VERB.test(piece.control))) ||
          (ADD_VERB.test(piece.control) && extractRepoSlugsFromPrompt(piece.control).length > 0);
        if (!startsNewOp && parseNaturalTimeToCron(piece.control) === null) {
          exclude(piece.control);
          continue;
        }
      }
      addClause(piece.raw, piece.control, piece.offset);
      continuingExclusion = false;
      continue;
    }

    let start = 0;
    for (const marker of markers) {
      const mIdx = marker.index!;
      const beforeRaw = piece.raw.slice(start, mIdx), beforeControl = piece.control.slice(start, mIdx);
      if (marker[0] === "除外") {
        const quantifier = BULK_VERB.exec(beforeControl);
        if (start === 0 && quantifier && hasJobOperation(beforeControl)) {
          let end = quantifier.index + quantifier[0].length;
          const openParen = beforeControl.search(/[（(]/);
          const verbWindow = openParen >= end ? beforeControl.slice(0, openParen) : beforeControl;
          for (const verb of Object.values(JOB_VERBS)) {
            const match = verb.exec(verbWindow);
            if (match) end = Math.max(end, match.index + match[0].length);
          }
          addClause(beforeRaw.slice(0, end), beforeControl.slice(0, end), piece.offset + start);
          exclude(beforeControl.slice(end));
        } else {
          exclude(beforeControl);
        }
      } else if (start === 0) {
        addClause(beforeRaw, beforeControl, piece.offset + start);
      } else if (beforeControl.trim()) {
        exclude(beforeControl);
      }
      start = mIdx + marker[0].length;
    }
    const tailRaw = piece.raw.slice(start), tailControl = piece.control.slice(start);
    if (markers.at(-1)?.[0] !== "除外") {
      exclude(tailControl);
      continuingExclusion = true;
    } else {
      if (hasJobOperation(tailControl) && BULK_VERB.test(tailControl)) {
        addClause(tailRaw, tailControl, piece.offset + start);
      }
      continuingExclusion = false;
    }
  }
  return clauses;
}

function mentionsConcreteJob(text: string, jobs: JobConfig[]): boolean {
  const lower = text.toLowerCase();
  return jobs.some((job) => mentionsJobText(lower, job.id) || mentionsJobText(lower, job.name)) ||
    extractRepoSlugsFromPrompt(text).length > 0 || extractWorkflowFilesFromPrompt(text).length > 0;
}

function jobIntentClauses(clauses: PromptClause[], operation: keyof typeof JOB_VERBS) {
  const candidates = clauses.filter((clause) => JOB_VERBS[operation].test(clause.control));
  const excluded = new Set(candidates.flatMap((clause) => clause.negated ? clause.jobs.map((job) => job.id) : []));
  return candidates.filter((clause) => !clause.negated).map((clause) => ({
    clause,
    jobs: clause.jobs.filter((job) => !excluded.has(job.id) && !clause.excludedIds.has(job.id)),
  }));
}

function addIntentClauses(clauses: PromptClause[], job: Pick<JobConfigInput, "id" | "repo" | "workflow">, jobs: JobConfig[]): PromptClause[] {
  const candidates = clauses.filter((clause) =>
    ADD_VERB.test(clause.control) &&
    clause.repos.some((repo) => repo.toLowerCase() === job.repo.toLowerCase()),
  );
  if (candidates.some((clause) => clause.negated && (!clause.workflows.length || clause.workflows.includes(job.workflow)))) return [];
  const canonical = ownRepositoryNames(job, jobs);
  return candidates.filter((clause) => !clause.negated &&
    (!clause.workflows.length || (clause.workflows.length === 1 && clause.workflows[0] === job.workflow)) &&
    (canonical.length < 2 || (canonical.some((current) => current.id === job.id) && mentionsJobText(clause.control.toLowerCase(), job.id))),
  );
}

function clauseTime(clauses: PromptClause[], clause: PromptClause): { cron: string | null; explicit: boolean } {
  const cron = parseNaturalTimeToCron(clause.control, clause.cronClass);
  if (cron || clause.cronClass.status !== "none") return { cron, explicit: clause.cronClass.status !== "none" };

  for (const next of clauses.slice(clause.index + 1)) {
    if (next.negated || next.repos.length || next.workflows.length || next.jobs.length ||
        ADD_VERB.test(next.control) || JOB_VERBS.pause_job.test(next.control) ||
        JOB_VERBS.resume_job.test(next.control) || JOB_VERBS.remove_job.test(next.control)) {
      break;
    }
    const nextCls = next.cronClass.status !== "none" ? next.cronClass : classifyExplicitCron(`定时 ${next.control}`);
    const nextCron = parseNaturalTimeToCron(next.control, nextCls);
    if (nextCron || nextCls.status !== "none") return { cron: nextCron, explicit: nextCls.status !== "none" };
    const trimmedControl = next.control.trimStart();
    const isOptionOnly = Object.values(OPTION_LABELS).some((label) => trimmedControl.search(label) === 0) ||
      trimmedControl.search(KEEP_ALIVE_CUE) === 0;
    if (!isOptionOnly) break;
  }
  return { cron: null, explicit: false };
}

export function planWithBuiltinNlp(prompt: string, config: HubConfig, precomputed?: CronClass): AiConfigPlan {
  const nowMs = Date.now();
  const planId = genPlanId(), note = (summary: string, adviceHtml: string): AiConfigPlan => ({ planId, engine: "builtin-nlp", summary, actions: [], adviceHtml, createdAtMs: nowMs });
  if (prompt.length > MAX_AI_PROMPT_CHARS) return note("指令过长（超过 4096 字符），请精简后重试", "⚠️ 单次指令上限为 4096 字符。");
  const cronClass = precomputed ?? classifyExplicitCron(prompt);
  if (cronClass.status === "malformed") return note("检测到无效的 Cron 表达式，请检查 5 段标准格式（分 时 日 月 周）", "⚠️ 例如每天 08:30 应写为 <code>30 8 * * *</code>。");
  if (cronClass.status === "ambiguous_multiple") return note("检测到多个 Cron 表达式，请确认要应用哪一个", `⚠️ 识别到多个定时：${cronClass.crons.map((c) => `<code>${c}</code>`).join("、")}。`);
  const actions: AiConfigAction[] = [];
  const spans = scanOptionDataSpans(prompt);
  const clauses = describeClauses(prompt, config.jobs, spans);
  if (clauses.some((clause) => clause.unresolvedExclusion)) {
    return note("无法识别要排除的任务，请确认任务 ID", "⚠️ 请使用当前纳管任务的完整 ID 指定排除项。");
  }
  const jobsFor = (operation: keyof typeof JOB_VERBS) =>
    jobIntentClauses(clauses, operation).flatMap((entry) => entry.jobs);
  const pauseJobs = jobsFor("pause_job"), resumeJobs = jobsFor("resume_job"), removeJobs = jobsFor("remove_job");
  const schedule = jobIntentClauses(clauses, "update_cron")
    .map(({ clause, jobs }) => ({ jobs, cron: clauseTime(clauses, clause).cron }))
    .filter((entry) => entry.jobs.length && entry.cron);
  const addClauses = clauses.filter((clause) => !clause.negated && ADD_VERB.test(clause.control) && clause.repos.length);
  const scheduleCrons = new Set(schedule.map((entry) => entry.cron));
  const opsCount = [pauseJobs, resumeJobs, removeJobs, schedule, addClauses].filter((entries) => entries.length).length;
  if (opsCount > 1 || scheduleCrons.size > 1 || addClauses.length > 1) return note("检测到多个混合操作意图，请拆分指令或配置外部大模型以支持复合规划", "⚠️ 请将改时、暂停、恢复、删除分开发送。");

  const addClause = addClauses[0];
  if (addClause && addClause.repos.length > 1) return note("检测到多个 GitHub 仓库，请一次仅指定一个仓库", `⚠️ 识别到多个仓库：${addClause.repos.join("、")}。`);
  const hasPause = pauseJobs.length > 0, hasResume = resumeJobs.length > 0, hasRemove = removeJobs.length > 0;
  const targets = hasPause ? pauseJobs : hasResume ? resumeJobs : hasRemove ? removeJobs : schedule.flatMap((entry) => entry.jobs);
  const matchedJobs = Array.from(new Map(targets.map((job) => [job.id, job])).values());
  const cron = addClause ? clauseTime(clauses, addClause).cron : schedule[0]?.cron ?? null;

  if (addClause && addClause.repos.length === 1 && addClause.workflows.length <= 1) {
    const repoSlug = addClause.repos[0]!;
    try {
      const { name: repoBase } = parseRepoSlug(repoSlug);
      const workflow = addClause.workflows[0] || "daily.yml";
      let explicitName: string | undefined;
      for (const tail of optionTails(prompt, /(?:名字叫|名字是|名称为|名称是|名为|叫)/g, spans)) {
        const m = /^[「"“']?([^\s，,。！!"”'」]{2,20})/.exec(tail);
        if (m?.[1]) { explicitName = m[1]; break; }
      }
      const slug = repoBase.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+/, "");
      const cleanId = stripTrailingPunct(slug, "-").slice(0, 24) || "custom-job";

      const canonical = ownRepositoryNames({ repo: repoSlug, workflow }, config.jobs);
      const named = canonical.filter((job) => mentionsJobText(addClause.control.toLowerCase(), job.id));
      if (canonical.length > 1 && named.length !== 1) return note("匹配到多个同名工作流，请指定任务 ID", "⚠️ 请用任务 ID 指明要修改的任务。");
      const existing = canonical.length === 1 ? canonical[0] : named[0];
      const job: JobConfigInput = {
        id: existing?.id ?? cleanId,
        repo: repoSlug,
        workflow,
        cron: cron || existing?.cron || "30 8 * * *",
        ...(explicitName ? { name: explicitName } : existing ? {} : { name: repoBase }),
      };
      if (!addIntentClauses(clauses, job, config.jobs).length) return note("未识别到明确的纳管指令", "⚠️ 请指定要纳管的仓库和工作流。");
      const action = planUpsert(job, config);
      validateActionsSet([action], config.timezone || "Asia/Shanghai");

      actions.push(action);
      return {
        planId,
        engine: "builtin-nlp",
        summary: `新增纳管仓库 ${repoSlug}（${workflow}），定时 ${job.cron}`,
        actions,
        adviceHtml: withHighFreqNotice(actions),
        createdAtMs: nowMs,
      };
    } catch {
      // Ignore false-positive slash tokens
    }
  }

  // 2. Pause / Resume / Remove intents
  if (matchedJobs.length > 0 && hasPause && !cron) {
    if (matchedJobs.length > 20) return note("匹配到超过 20 个任务，单次变更上限为 20 项，请分批操作", "⚠️ 为防误操作，单次计划最多包含 20 项变更。");
    for (const j of matchedJobs) {
      actions.push({ type: "pause_job", jobId: j.id, jobName: j.name });
    }
    return {
      planId,
      engine: "builtin-nlp",
      summary: `暂停 ${matchedJobs.map((j) => j.name).join("、")} 的定时调度`,
      actions,
      createdAtMs: nowMs,
    };
  }

  if (matchedJobs.length > 0 && hasResume && !cron) {
    if (matchedJobs.length > 20) return note("匹配到超过 20 个任务，单次变更上限为 20 项，请分批操作", "⚠️ 为防误操作，单次计划最多包含 20 项变更。");
    for (const j of matchedJobs) {
      actions.push({ type: "resume_job", jobId: j.id, jobName: j.name });
    }
    return {
      planId,
      engine: "builtin-nlp",
      summary: `恢复 ${matchedJobs.map((j) => j.name).join("、")} 的定时调度`,
      actions,
      createdAtMs: nowMs,
    };
  }

  if (matchedJobs.length > 0 && hasRemove && !cron) {
    if (matchedJobs.length > 20) return note("匹配到超过 20 个任务，单次变更上限为 20 项，请分批操作", "⚠️ 为防误操作，单次计划最多包含 20 项变更。");
    for (const j of matchedJobs) {
      actions.push({ type: "remove_job", jobId: j.id, jobName: j.name });
    }
    return {
      planId,
      engine: "builtin-nlp",
      summary: `从管家移除任务：${matchedJobs.map((j) => j.name).join("、")}`,
      actions,
      createdAtMs: nowMs,
    };
  }

  // 3. Modify the schedule for the jobs identified in the scheduling clauses.
  if (cron && matchedJobs.length > 0 && !hasPause && !hasResume && !hasRemove) {
    if (matchedJobs.length > 20) return note("匹配到超过 20 个任务，单次变更上限为 20 项，请分批操作", "⚠️ 为防误操作，单次计划最多包含 20 项变更。");
    for (const j of matchedJobs) {
      actions.push({
        type: "update_cron",
        jobId: j.id,
        jobName: j.name,
        oldCron: j.cron,
        newCron: cron,
      });
    }
    return {
      planId,
      engine: "builtin-nlp",
      summary: `将 ${matchedJobs.map((j) => j.name).join("、")} 定时修改为 ${cron}`,
      actions,
      adviceHtml: withHighFreqNotice(actions),
      createdAtMs: nowMs,
    };
  }

  // 4. Check-in platform recommendation Q&A
  const recHit = RECOMMENDED_ACTIONS.find((item) => {
    const kw = (item.name + " " + item.upstreamRepo + " " + item.description).toLowerCase();
    return prompt
      .toLowerCase()
      .split(/[\s,，。？?！!]+/)
      .some((tok) => tok.length >= 2 && kw.includes(tok));
  });

  if (recHit) {
    return {
      planId,
      engine: "builtin-nlp",
      summary: `为你匹配到精选方案：${recHit.name}`,
      actions: [],
      adviceHtml: [
        `💡 推荐接入精选项目：<b>${recHit.icon} ${recHit.name}</b> (${recHit.stars})`,
        `📦 上游仓库：<a href="${recHit.repoUrl}">${recHit.upstreamRepo}</a>`,
        `🔑 所需 Secret：<code>${recHit.secretsNeeded.join(", ")}</code>`,
        `🧭 步骤：${recHit.setupTip}`,
        `Fork 后直接对我说：<code>把 你的用户名/${recHit.upstreamRepo.split("/")[1]} 的 ${recHit.suggestedWorkflow} 加进来每天早上8点半跑</code> 即可自动纳管！`,
      ].join("\n"),
      createdAtMs: nowMs,
    };
  }

  return {
    planId,
    engine: "builtin-nlp",
    summary: "未能从这句话中识别出具体任务或时间",
    actions: [],
    adviceHtml: [
      `🤖 <b>你可以这样直接跟我说自然语言：</b>`,
      `• <i>「把小米商城改到每天早上 9 点 15」</i>`,
      `• <i>「暂停海底捞和滴滴」</i> / <i>「恢复海底捞」</i>`,
      `• <i>「把 user/my-checkin 的 daily.yml 加进来，每晚 10 点半跑，名字叫网盘签到」</i>`,
      `• <i>「我想配一个米游社 / 夸克网盘签到怎么弄？」</i>`,
      `（如需更复杂的多步推理，可在 /setup 中绑定 DeepSeek / Gemini / OpenAI 密钥）`,
    ].join("\n"),
    createdAtMs: nowMs,
  };
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const OPTION_LABELS = {
  name: /名字叫|名字是|名称为|名称是|名为|叫|(?<![\w/.-])name(?![\w/.-])/gi,
  ref: /分支|标签|(?<![\w/.-])(?:ref|branch|tag)(?![\w/.-])/gi,
  timezone: /时区|(?<![\w/.-])(?:timezone|time\s+zone|tz)(?![\w/.-])/gi,
  maxRetries: /重试(?:次数)?|(?<![\w/.-])(?:maxRetries|max\s+retries|retries|retry)(?![\w/.-])/gi,
  timeoutMinutes: /超时(?:分钟数)?|(?<![\w/.-])(?:timeoutMinutes|timeout(?:\s+minutes)?)(?![\w/.-])/gi,
  keepAlive: /保活|(?<![\w/.-])(?:keepAlive|keep\s+alive)(?![\w/.-])/gi,
  enabled: /启用状态|(?<![\w/.-])enabled(?![\w/.-])/gi,
  inputs: /输入参数|工作流参数|(?<![\w/.-])inputs?(?![\w/.-])/gi,
  extractRegex: /提取正则|正则(?:表达式)?|(?<![\w/.-])(?:extractRegex|regex)(?![\w/.-])/gi,
};
const OPTION_ANY_LABEL_SOURCE = Object.values(OPTION_LABELS).map((re) => re.source).join("|");
const OPTION_CONNECTOR_WORD_Y = /(?:[:：=]|设为|设置为|为|是|用|(?<![\w/.-])(?:to|is)(?![\w/.-]))/yi;
const IANA_TZ_TOKEN_Y = /[A-Za-z_][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}/y;
const KEEP_ALIVE_CUE = /(?:暂停|停用|关闭|开启|启用|恢复)\s*(?:自动)?保活|\b(?:disable|enable|pause|resume)\s+(?:keepAlive|keep alive)\b/gi;

function skipOptionConnector(text: string, from: number): number {
  let idx = from;
  while (idx < text.length && /\s/.test(text[idx]!)) idx += 1;
  OPTION_CONNECTOR_WORD_Y.lastIndex = idx;
  if (OPTION_CONNECTOR_WORD_Y.exec(text)) {
    idx = OPTION_CONNECTOR_WORD_Y.lastIndex;
    while (idx < text.length && /\s/.test(text[idx]!)) idx += 1;
  }
  return idx;
}

type OptionSpanKind = "inputs" | "timezone" | "quoted";
interface OptionSpan {
  kind: OptionSpanKind;
  start: number;
  end: number;
}

function isValidTimeZone(value: string): boolean {
  try { validateTimeZone(value); return true; } catch { return false; }
}

function computeBracePairs(text: string): Map<number, number> {
  const pairs = new Map<number, number>(), stack: number[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (!stack.length && ch !== "{") continue;
    if (quoted && ch === "\\") { i += 1; continue; }
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "{") stack.push(i);
    else if (!quoted && ch === "}") {
      const open = stack.pop();
      if (open !== undefined) pairs.set(open, i + 1);
      if (!stack.length) quoted = false;
    }
  }
  return pairs;
}

function scanOptionDataSpans(text: string): OptionSpan[] {
  const braces = computeBracePairs(text);
  const spans: OptionSpan[] = [];
  const deadQuotes = new Set<string>();
  const re = new RegExp(OPTION_ANY_LABEL_SOURCE, "gi");
  for (let match = re.exec(text); match; match = re.exec(text)) {
    const rawLabel = match[0];
    const isInputs = /^(?:输入参数|工作流参数|inputs?)$/i.test(rawLabel);
    const isTz = /^(?:时区|timezone|time\s+zone|tz)$/i.test(rawLabel);
    const valStart = skipOptionConnector(text, match.index + rawLabel.length);
    const first = text[valStart] ?? "";
    if (isInputs && first === "{") {
      const end = braces.get(valStart) ?? text.length;
      spans.push({ kind: "inputs", start: valStart, end });
      re.lastIndex = end;
      continue;
    }
    if (first && '"\'`「“'.includes(first)) {
      const close = first === "「" ? "」" : first === "“" ? "”" : first;
      if (deadQuotes.has(close)) continue;
      let j = valStart + 1;
      while (j < text.length) {
        if ((first === '"' || first === "'") && text[j] === "\\") { j += 2; continue; }
        if (text[j] === close) break;
        j += 1;
      }
      if (j < text.length) {
        spans.push({ kind: isInputs ? "inputs" : isTz ? "timezone" : "quoted", start: valStart, end: j + 1 });
        re.lastIndex = j + 1;
      } else {
        deadQuotes.add(close);
      }
      continue;
    }
    if (isTz) {
      IANA_TZ_TOKEN_Y.lastIndex = valStart;
      const tzMatch = IANA_TZ_TOKEN_Y.exec(text);
      if (tzMatch) {
        const end = valStart + tzMatch[0].length;
        const after = text[end] ?? "";
        if (!/[\w/-]/.test(after) && (after !== "." || !/[\w./-]/.test(text[end + 1] ?? "")) && isValidTimeZone(tzMatch[0])) {
          spans.push({ kind: "timezone", start: valStart, end });
          re.lastIndex = end;
        }
      }
    }
  }
  return spans;
}

function maskOptionSpans(text: string, spans: OptionSpan[], filter?: (span: OptionSpan) => boolean): string {
  if (!spans.length) return text;
  let out = "", cursor = 0;
  for (const span of spans) {
    if (filter && !filter(span)) continue;
    if (span.start < cursor) continue;
    out += text.slice(cursor, span.start) + " ".repeat(span.end - span.start);
    cursor = span.end;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function* optionTails(text: string, label: RegExp, spans: OptionSpan[] = []) {
  for (const match of text.matchAll(label)) {
    const idx = match.index!;
    if (spans.some((span) => idx >= span.start && idx < span.end)) continue;
    yield text.slice(idx + match[0].length).trimStart()
      .replace(/^(?:[:：=]|设为|设置为|为|是|用|(?<![\w/.-])(?:to|is)(?![\w/.-]))\s*/i, "");
  }
}

function namesOption(text: string, label: RegExp, value: string, spans: OptionSpan[] = []): boolean {
  for (const tail of optionTails(text, label, spans)) {
    const quote = tail[0] ?? "";
    const close = quote === "「" ? "」" : quote === "“" ? "”" : quote;
    if ('"\'`「“'.includes(quote) && quote) {
      if (tail.startsWith(`${quote}${value}${close}`)) return true;
      if (quote === '"') {
        let j = 1;
        while (j < tail.length) {
          if (tail[j] === "\\") { j += 2; continue; }
          if (tail[j] === '"') break;
          j += 1;
        }
        try { if (j < tail.length && JSON.parse(tail.slice(0, j + 1)) === value) return true; } catch { /* ignore */ }
      }
    } else if (value && tail.startsWith(value) &&
        (!/[\w/-]/.test(tail[value.length] ?? "") &&
          (tail[value.length] !== "." || !/[\w./-]/.test(tail[value.length + 1] ?? "")))) {
      return true;
    }
  }
  return false;
}

function namesInputs(text: string, inputs: Record<string, string>, spans: OptionSpan[] = []): boolean {
  for (const tail of optionTails(text, OPTION_LABELS.inputs, spans)) {
    if (tail[0] !== "{") continue;
    const end = computeBracePairs(tail).get(0);
    if (end === undefined) continue;
    try {
      const named: unknown = JSON.parse(tail.slice(0, end));
      if (isRecord(named) && Object.keys(named).length === Object.keys(inputs).length &&
          Object.entries(inputs).every(([key, value]) => Object.prototype.hasOwnProperty.call(named, key) && named[key] === value)) return true;
    } catch { /* A partial or invalid object cannot ground inputs. */ }
  }
  return false;
}

function upsertOptionsGrounded(action: UpsertAction, clause: PromptClause, clauses: PromptClause[], config: HubConfig): boolean {
  const { job } = action;
  const scopeClauses = [clause];
  for (const next of clauses.slice(clause.index + 1)) {
    if (next.negated || ADD_VERB.test(next.control) || JOB_VERBS.remove_job.test(next.control) ||
        (JOB_VERBS.update_cron.test(next.control) && (next.jobs.length || next.repos.length)) ||
        next.jobs.some((current) => current.id !== job.id)) break;
    const trimmedControl = next.control.trimStart();
    const option = Object.values(OPTION_LABELS).some((label) => trimmedControl.search(label) === 0) ||
      trimmedControl.search(KEEP_ALIVE_CUE) === 0;
    const enabledCue = JOB_VERBS.pause_job.test(next.control) || JOB_VERBS.resume_job.test(next.control) ||
      /(?<![\w./-])(?:enable|disable)(?![\w./-])/i.test(next.control);
    const nextCls = next.cronClass.status !== "none" ? next.cronClass : classifyExplicitCron(`定时 ${next.control}`);
    const hasTime = Boolean(parseNaturalTimeToCron(next.control, nextCls)) && !next.repos.length && !next.workflows.length;
    if (option || hasTime || (enabledCue && next.repos.every((repo) => repo.toLowerCase() === job.repo.toLowerCase()))) {
      scopeClauses.push(next);
    } else {
      break;
    }
  }

  const named = (label: RegExp, value: string) => scopeClauses.some((c) => namesOption(c.text, label, value, c.spans));
  const canonical = ownRepositoryNames(job, config.jobs);
  const existing = canonical.length === 1 ? canonical[0] : canonical.find((current) => current.id === job.id);
  if (job.name !== undefined) {
    const trimmedName = job.name.trim();
    const allowedDefault = !existing && (trimmedName === job.repo || trimmedName === parseRepoSlug(job.repo).name);
    if (!trimmedName || (trimmedName !== existing?.name && !allowedDefault && !named(OPTION_LABELS.name, trimmedName) && !named(OPTION_LABELS.name, job.name))) {
      return false;
    }
  }
  if (job.ref !== undefined && !named(OPTION_LABELS.ref, job.ref)) return false;
  if (job.timezone !== undefined && !named(OPTION_LABELS.timezone, job.timezone) &&
      !scopeClauses.some((c) => mentionsJobText(c.control.toLowerCase(), job.timezone!))) return false;
  if (job.maxRetries !== undefined && !named(OPTION_LABELS.maxRetries, String(job.maxRetries))) return false;
  if (job.timeoutMinutes !== undefined && ![String(job.timeoutMinutes), `${job.timeoutMinutes}m`]
      .some((value) => named(OPTION_LABELS.timeoutMinutes, value))) return false;
  if (job.extractRegex !== undefined && !named(OPTION_LABELS.extractRegex, job.extractRegex)) return false;
  if (job.inputs !== undefined && !scopeClauses.some((c) => namesInputs(c.text, job.inputs!, c.spans))) return false;
  if (job.keepAlive !== undefined && !named(OPTION_LABELS.keepAlive, String(job.keepAlive)) &&
      !scopeClauses.some((c) => Array.from(c.control.matchAll(KEEP_ALIVE_CUE)).some(([cue]) =>
        /^(?:开启|启用|恢复|enable\b|resume\b)/i.test(cue) === job.keepAlive))) return false;
  if (job.enabled !== undefined && !named(OPTION_LABELS.enabled, String(job.enabled)) &&
      !scopeClauses.some((c) => {
        const request = c.control.replace(KEEP_ALIVE_CUE, "");
        return job.enabled
          ? JOB_VERBS.resume_job.test(request) || /(?<![\w./-])enable(?![\w./-])/i.test(request)
          : JOB_VERBS.pause_job.test(request) || /(?<![\w./-])disable(?![\w./-])/i.test(request);
      })) return false;
  return true;
}

async function planWithExternalLlm(
  prompt: string,
  config: HubConfig,
  env: AppEnv,
  cronClass: CronClass,
): Promise<AiConfigPlan | null> {
  if (!env.AI_API_KEY) return null;
  const clauses = describeClauses(prompt, config.jobs);
  if (clauses.some((clause) => clause.unresolvedExclusion)) return null;

  const baseUrl = stripTrailingPunct(env.AI_BASE_URL || "https://api.deepseek.com/v1", "/");
  const defaultModel = baseUrl.includes("deepseek")
    ? "deepseek-chat"
    : baseUrl.includes("generativelanguage.googleapis.com")
      ? "gemini-2.5-flash"
      : "gpt-4o-mini";
  const model = env.AI_MODEL || defaultModel;

  const systemPrompt = [
    "You are the configuration planner for `action-cron-hub` (GitHub Actions scheduler).",
    "Convert the user's natural language request into a strict JSON object (no markdown fences):",
    '{ "summary": "中文一句话总结", "advice": "可选的中文建议说明", "actions": [ ... ] }',
    "Allowed action objects inside `actions`:",
    '1) { "type": "upsert_job", "job": { "id": "slug", "repo": "owner/repo", "workflow": "file.yml", "cron": "30 8 * * *" } }',
    "For upserts, include optional job fields only when the user explicitly requests them.",
    '2) { "type": "update_cron", "jobId": "existing_id", "newCron": "5-field cron" }',
    '3) { "type": "pause_job", "jobId": "existing_id" }',
    '4) { "type": "resume_job", "jobId": "existing_id" }',
    '5) { "type": "remove_job", "jobId": "existing_id" }',
    `Current timezone: ${config.timezone || "Asia/Shanghai"}.`,
    `Existing jobs JSON: ${JSON.stringify(
      config.jobs.map((j) => ({ id: j.id, name: j.name, repo: j.repo, workflow: j.workflow, cron: j.cron })),
    )}`,
  ].join("\n");

  const resp = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.AI_API_KEY}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: prompt },
      ],
    }),
  });

  if (!resp.ok) {
    await resp.body?.cancel();
    return null;
  }

  const bodyText = await readBoundedText(resp, MAX_LLM_RESPONSE_BYTES);
  if (!bodyText) return null;
  const data = JSON.parse(bodyText) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const msgContent = data.choices?.[0]?.message?.content as unknown;
  const rawContent = typeof msgContent === "string" ? msgContent.trim() : "";
  if (!rawContent || rawContent.length > 32_768) return null;
  let jsonText = rawContent;
  if (jsonText.startsWith("```")) { const nl = jsonText.indexOf("\n"), end = jsonText.lastIndexOf("```"); if (nl >= 0 && end > nl) jsonText = jsonText.slice(nl + 1, end).trim(); }

  const parsed = JSON.parse(jsonText) as {
    summary?: string;
    advice?: string;
    actions?: Array<Record<string, unknown>>;
  };
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed.summary !== undefined && typeof parsed.summary !== "string") || (parsed.advice !== undefined && typeof parsed.advice !== "string") || (parsed.actions !== undefined && (!Array.isArray(parsed.actions) || parsed.actions.length > 20))) return null;

  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const validatedActions: AiConfigAction[] = [];
  for (const act of parsed.actions ?? []) {
    if (!act || typeof act !== "object" || Array.isArray(act)) return null;
    const kind = typeof act.type === "string" ? act.type : "";
    if (kind === "upsert_job" && act.job && typeof act.job === "object") {
      if (Array.isArray(act.job)) return null;
      const j = act.job as JobConfigInput;
      if (typeof j.id !== "string" || typeof j.repo !== "string" || typeof j.workflow !== "string" || typeof j.cron !== "string") return null;
      const job: JobConfigInput = { id: j.id.trim(), repo: j.repo.trim(), workflow: j.workflow.trim(), cron: normCron(j.cron) };
      for (const field of MERGE_FIELDS) {
        if (field !== "repo" && field !== "workflow" && field !== "cron" && j[field] !== undefined) {
          Object.assign(job, { [field]: j[field] });
        }
      }
      validatedActions.push({ type: "upsert_job", job });
    } else if (kind === "update_cron") {
      if (typeof act.jobId !== "string" || typeof act.newCron !== "string") return null;
      const target = config.jobs.find((j) => j.id === act.jobId);
      if (!target) return null;
      validatedActions.push({
        type: "update_cron",
        jobId: target.id,
        jobName: target.name,
        oldCron: target.cron,
        newCron: normCron(act.newCron),
      });
    } else if (kind === "pause_job" || kind === "resume_job" || kind === "remove_job") {
      if (typeof act.jobId !== "string") return null;
      const target = config.jobs.find((j) => j.id === act.jobId);
      if (!target) return null;
      if (target) {
        validatedActions.push({
          type: kind,
          jobId: target.id,
          jobName: target.name,
        });
      }
    } else return null;
  }
  validateActionsSet(validatedActions, defaultTz, true);

  const scheduledCrons = new Set<string>();
  const actions: AiConfigAction[] = [];
  for (const action of validatedActions) {
    const scopes = action.type === "upsert_job"
      ? addIntentClauses(clauses, action.job, config.jobs)
      : jobIntentClauses(clauses, action.type)
        .filter(({ jobs }) => jobs.some((job) => job.id === action.jobId))
        .map(({ clause }) => clause);
    if (!scopes.length) return null;

    const cron = action.type === "upsert_job" ? action.job.cron : action.type === "update_cron" ? action.newCron : null;
    if (cron !== null) {
      const times = scopes.map((clause) => ({ clause, ...clauseTime(clauses, clause) }));
      const constrained = times.filter((time) => time.explicit || time.cron !== null);
      const matchingScopes = constrained.length
        ? constrained.filter((time) => time.cron === cron).map((time) => time.clause)
        : cronClass.status === "ambiguous_multiple" ? [] : scopes;
      if (!matchingScopes.length) return null;
      if (action.type === "upsert_job" &&
          !matchingScopes.some((clause) => upsertOptionsGrounded(action, clause, clauses, config))) return null;
      scheduledCrons.add(cron);
    }
    actions.push(action.type === "upsert_job" ? planUpsert(action.job, config) : action);
  }
  if (cronClass.status === "ambiguous_multiple" && cronClass.crons.some((cron) => !scheduledCrons.has(cron))) return null;
  validateActionsSet(actions, defaultTz, true);

  const rawAdvice = parsed.advice?.trim().slice(0, 1200) || undefined;
  const safeAdvice = rawAdvice ? escapeHtmlText(rawAdvice) : undefined;

  return {
    planId: genPlanId(),
    engine: "llm",
    summary: parsed.summary?.trim().slice(0, 300) || "AI 已生成配置变更方案",
    actions,
    adviceHtml: withHighFreqNotice(actions, safeAdvice),
    createdAtMs: Date.now(),
  };
}

export async function planConfigFromNaturalLanguage(
  prompt: string,
  env: AppEnv,
): Promise<AiConfigPlan> {
  const config = await loadHubConfig(env);
  if (prompt.length > MAX_AI_PROMPT_CHARS) return planWithBuiltinNlp(prompt, config);
  const cronClass = classifyExplicitCron(prompt);
  if (cronClass.status === "malformed") return planWithBuiltinNlp(prompt, config, cronClass);
  if (env.AI_API_KEY) {
    try {
      const llmPlan = await planWithExternalLlm(prompt, config, env, cronClass);
      if (llmPlan) return llmPlan;
    } catch {
      // Gracefully fall back to built-in NLP parser on LLM network/format error
    }
  }
  return planWithBuiltinNlp(prompt, config, cronClass);
}

async function fingerprintConfigWrite(plan: AiConfigPlan, config: HubConfig): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([plan.planId, plan.createdAtMs, plan.actions, config]));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function matchesUpsertPrevious(current: JobConfig, action: UpsertAction, previous: Partial<JobConfig>): boolean {
  return previousJobFields(action.job).every((field) => {
    if (field !== "inputs") return current[field] === previous[field];
    const actual = current.inputs, before = previous.inputs;
    if (!actual || !before) return actual === before;
    return Object.keys(actual).length === Object.keys(before).length &&
      Object.entries(before).every(([key, value]) => Object.prototype.hasOwnProperty.call(actual, key) && actual[key] === value);
  });
}

function fingerprintManagedAiConfig(plan: AiConfigPlan, config: HubConfig) {
  const snapshot = { ...config };
  delete snapshot.pendingCleanupJobIds;
  return fingerprintConfigWrite(plan, snapshot);
}

export async function applyAiConfigPlan(
  env: AppEnv,
  plan: AiConfigPlan,
): Promise<{ appliedCount: number; alreadyApplied: boolean; config: HubConfig }> {
  if (!plan || typeof plan !== "object" || Array.isArray(plan) ||
      typeof plan.planId !== "string" || plan.planId.trim() !== plan.planId || !/^[A-Za-z0-9_-]{8,64}$/.test(plan.planId) ||
      !Number.isFinite(plan.createdAtMs) ||
      !Array.isArray(plan.actions) || plan.actions.length === 0 || plan.actions.length > 20) {
    throw new AiPlanValidationError("Invalid AI plan");
  }
  const fallbackTz = env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  validateActionsSet(plan.actions, fallbackTz, true);
  const receiptKey = `${AI_DONE_KV_PREFIX}${plan.planId}`;
  const done = await env.STATE_KV.get<{ status?: string }>(receiptKey, "json");
  if (done?.status === "applied") return { appliedCount: 0, alreadyApplied: true, config: await loadHubConfig(env) };
  if (done?.status === "cancelled" || done?.status === "rejected") throw new AiPlanConflictError("该变更方案已被取消或已失效");

  const nowMs = Date.now();
  if (nowMs - plan.createdAtMs > AI_PLAN_TTL_SECONDS * 1000) throw new AiPlanConflictError("该变更方案已超过 30 分钟有效期，请重新发送指令");
  if (plan.createdAtMs - nowMs > 5 * 60_000) throw new AiPlanConflictError("该变更方案的创建时间无效，请重新发送指令");
  const { config: currentConfig, aiApplyFingerprint } = await loadHubConfigSnapshot(env);
  const state = await loadHubState(env);
  const defaultTz = currentConfig.timezone || fallbackTz;
  const pausedSet = new Set(state.pausedJobs);
  let jobs = [...currentConfig.jobs];
  let appliedCount = 0;

  const reservedIds = new Set(jobs.map((j) => j.id)), resolvedIds = new Map<AiConfigAction, string>(), finalKinds = new Map<string, Set<string>>(), finalCanon = new Set<string>();
  plan = { ...plan, actions: plan.actions.map((a) => (a.type === "upsert_job" ? a : { ...a, jobId: a.jobId.trim() })) };
  const hasBoundUpsert = plan.actions.some((a) => a.type === "upsert_job" && a.expected !== undefined);
  const recoveringConfigWrite = hasBoundUpsert && typeof aiApplyFingerprint === "string" &&
    (aiApplyFingerprint === await fingerprintManagedAiConfig(plan, currentConfig) ||
      (currentConfig.pendingCleanupJobIds !== undefined &&
        aiApplyFingerprint === await fingerprintConfigWrite(plan, currentConfig)));
  for (const act of plan.actions) {
    let finalId = act.type === "upsert_job" ? "" : act.jobId;
    if (act.type === "upsert_job") {
      const repoLow = act.job.repo.trim().toLowerCase(), wf = act.job.workflow.trim(), key = `${repoLow}#${wf}`;
      if (finalCanon.has(key)) throw new AiPlanValidationError(`Duplicate upsert for "${key}"`);
      finalCanon.add(key);
      const canonical = ownRepositoryNames(act.job, jobs);
      const expected = act.expected;
      const canonHit = expected?.mode === "update"
        ? canonical.find((job) => job.id === expected.jobId)
        : canonical.length === 1 ? canonical[0] : canonical.find((job) => job.id === act.job.id.trim());
      if (expected?.mode === "insert" && canonical.length && !recoveringConfigWrite) {
        throw new AiPlanConflictError(`工作流 "${key}" 已被纳管，请重新预览`);
      }
      if (expected?.mode === "update" && (!canonHit ||
          (!recoveringConfigWrite && !matchesUpsertPrevious(canonHit, act, expected.previous)))) {
        throw new AiPlanConflictError(`任务 "${expected.jobId}" 已被修改或移除，请重新预览`);
      }
      if (canonical.length > 1 && !canonHit) throw new AiPlanConflictError(`工作流 "${key}" 匹配多个任务，请指定任务 ID`);
      if (canonHit) finalId = canonHit.id;
      else {
        finalId = allocateCollisionSafeJobId(act.job.id.trim(), reservedIds, MAX_JOB_ID_LENGTH);
        reservedIds.add(finalId);
      }
      resolvedIds.set(act, finalId);
    }
    const kinds = finalKinds.get(finalId) ?? new Set<string>();
    if ((act.type === "upsert_job" && (kinds.has("upsert_job") || kinds.has("update_cron") || kinds.has("remove_job"))) || (act.type === "update_cron" && kinds.has("upsert_job")) || (act.type === "remove_job" && kinds.size > 0) || (act.type !== "remove_job" && kinds.has("remove_job"))) throw new AiPlanValidationError(`Conflicting actions targeting resolved job "${finalId}"`);
    kinds.add(act.type); finalKinds.set(finalId, kinds);
  }

  for (const act of plan.actions) {
    if (act.type === "upsert_job") {
      const finalId = resolvedIds.get(act)!, idx = jobs.findIndex((j) => j.id === finalId);
      if (idx >= 0) {
        const cur = jobs[idx]!, merged: JobConfig = { ...cur };
        for (const k of MERGE_FIELDS) { const v = act.job[k]; if (v !== undefined && (k !== "name" || (typeof v === "string" && v.trim()))) (merged as unknown as Record<string, unknown>)[k] = v; }
        merged.id = finalId;
        if (areNormalizedJobsEquivalentWithoutId(cur, merged, defaultTz)) continue;
        jobs[idx] = merged;
      } else jobs.push(normalizeSingleJob({ ...act.job, id: finalId }, defaultTz, true));
      appliedCount += 1;
    } else if (act.type === "update_cron") {
      const idx = jobs.findIndex((j) => j.id === act.jobId);
      if (idx < 0 || !jobs[idx]) throw new AiPlanConflictError(`任务 "${act.jobId}" 不存在或已被删除`);
      if (idx >= 0 && jobs[idx]) {
        const curCron = normCron(jobs[idx]!.cron);
        if (curCron === normCron(act.newCron)) continue;
        if (curCron !== normCron(act.oldCron)) throw new AiPlanConflictError(`任务 "${act.jobId}" 的定时已被修改`);
        jobs[idx] = { ...jobs[idx]!, cron: act.newCron };
        appliedCount += 1;
      }
    } else if (act.type === "pause_job" || act.type === "resume_job") {
      if (!jobs.some((j) => j.id === act.jobId)) throw new AiPlanConflictError(`任务 "${act.jobId}" 不存在或已被删除`);
    } else if (act.type === "remove_job") {
      if (!jobs.some((j) => j.id === act.jobId) && !pausedSet.has(act.jobId)) continue;
      jobs = jobs.filter((j) => j.id !== act.jobId);
      pausedSet.delete(act.jobId);
      appliedCount += 1;
    }
  }

  const nextConfig = normalizeAndValidateConfig(
    { ...currentConfig, jobs },
    env.DEFAULT_TIMEZONE || "Asia/Shanghai",
  );
  const configChanged = JSON.stringify(nextConfig) !== JSON.stringify(currentConfig);
  const cleanupIds = new Set<string>();
  for (const act of plan.actions) {
    if (act.type === "remove_job") {
      cleanupIds.add(act.jobId);
    } else if (act.type === "upsert_job" && recoveringConfigWrite) {
      const finalId = resolvedIds.get(act);
      const finalJob = finalId ? nextConfig.jobs.find((j) => j.id === finalId) : undefined;
      if (finalId && finalJob && finalJob.generation === undefined &&
          act.expected?.mode === "update" && act.expected.previous) {
        const prevTarget = {
          repo: act.expected.previous.repo ?? finalJob.repo,
          workflow: act.expected.previous.workflow ?? finalJob.workflow,
          ref: act.expected.previous.ref ?? finalJob.ref,
        };
        if (!isSameJobTarget(prevTarget, finalJob)) {
          cleanupIds.add(finalId);
        }
      }
    }
  }
  let config = currentConfig;
  let cleanupAppliedCount = 0;
  if (configChanged) {
    config = await persistManagedConfig(env, currentConfig, nextConfig, {
      cleanupJobIds: cleanupIds,
      nowMs,
      ...(hasBoundUpsert ? { fingerprint: (value: HubConfig) => fingerprintManagedAiConfig(plan, value) } : {}),
    });
  } else {
    if (currentConfig.pendingCleanupJobIds?.length) {
      const drained = await drainPendingJobCleanup(env, nowMs);
      for (const id of currentConfig.pendingCleanupJobIds) {
        if (cleanupIds.delete(id) && drained) cleanupAppliedCount += 1;
      }
      config = await loadHubConfig(env);
    }
    if (cleanupIds.size > 0) {
      const result = await cleanupJobRuntimeState(env, cleanupIds, nowMs);
      if (result.journalChanged || result.keepAliveChanged || result.stateChanged) {
        cleanupAppliedCount += cleanupIds.size;
      }
    }
  }

  let pausedChanged = false;
  const pauseActions = plan.actions.filter((act) => act.type === "pause_job" || act.type === "resume_job");
  if (pauseActions.length > 0) {
    const latestState = await loadHubState(env);
    const nextPaused = new Set(latestState.pausedJobs);
    for (const act of pauseActions) {
      if (act.type === "pause_job" && !nextPaused.has(act.jobId)) {
        nextPaused.add(act.jobId);
      } else if (act.type === "resume_job" && nextPaused.delete(act.jobId)) {
        // The pause was removed.
      } else {
        continue;
      }
      pausedChanged = true;
      appliedCount += 1;
    }
    if (pausedChanged) {
      latestState.pausedJobs = Array.from(nextPaused);
      await saveHubState(env, latestState, nowMs);
    }
  }
  await env.STATE_KV.put(receiptKey, JSON.stringify({ status: "applied", atMs: Date.now() }), { expirationTtl: AI_DONE_TTL_SECONDS });

  if (!configChanged && !pausedChanged && cleanupAppliedCount === 0 && appliedCount === 0) {
    return { appliedCount: 0, alreadyApplied: true, config };
  }
  const effectiveApplied = appliedCount > 0 ? appliedCount : cleanupAppliedCount;
  return { appliedCount: effectiveApplied, alreadyApplied: false, config };
}
