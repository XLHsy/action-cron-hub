import { RECOMMENDED_ACTIONS } from "./catalog";
import { DYNAMIC_JOBS_KV_KEY, loadHubConfig, loadHubState, normalizeAndValidateConfig, saveHubState } from "./config";
import { parseCronExpression as parseCron, validateTimeZone } from "./cron";
import type { AiConfigAction, AiConfigPlan, AppEnv, HubConfig, JobConfig } from "./types";

type Expected = { existed: boolean; repo?: string; workflow?: string; ref?: string; cron?: string };
type JobTarget = Pick<JobConfig, "repo" | "workflow" | "ref"> & { cron?: string };
type Action = AiConfigAction & { expected?: Expected };
type Plan = AiConfigPlan & { actions: Action[]; planId?: string };
type Options = Partial<Record<"ref" | "timezone" | "cron" | "id" | "name", string>>;
type Change = [Action, Options?];
type Intent = { changes: Change[]; clarification?: string };

const ZONE = "Asia/Shanghai", MAIN = "main", LIMIT = 256 * 1024;
const json = JSON.stringify, raw = String.raw;
const lower = (s: string) => s.toLowerCase();
const str = (v: unknown): v is string => typeof v === "string";
const opt = (v: unknown): v is string | undefined => v === undefined || str(v);
function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && [null, Object.prototype].includes(Object.getPrototypeOf(v));
}
function invalid(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}
function conflict(id: string): never {
  return invalid(`任务 ${id} 已变更，请重新生成并确认方案。`, 409);
}
function jobId(v: unknown, max = Infinity) {
  if (!str(v) || !/^[\w-]+$/.test(v) || v.length > max)
    invalid(`任务 ID 仅支持字母、数字、连字符和下划线${max < Infinity ? `，最多 ${max} 字节` : ""}。`);
  return v;
}
function repoName(s: string) {
  s = s.trim();
  if (!/^[a-z\d](?:[a-z\d_-]{0,37}[a-z\d])?\/[\w.-]{1,100}$/i.test(s) || s.endsWith("."))
    invalid(`无效的仓库 ${s}，请用 owner/repo 格式。`);
  return s;
}
function filename(s: string) {
  if (/[\x00-\x1f\x7f-\x9f\uD800-\uDFFF]/u.test(s))
    invalid(/[\uD800-\uDFFF]/u.test(s) ? "工作流名称含无效 Unicode 字符。" : "工作流文件名或数字 ID 无效。");
  s = s.trim();
  if (!s || s.length > 255 || /^\.{1,2}$|[/\\]/.test(s)) invalid("工作流文件名或数字 ID 无效。");
  return s;
}

function safeRegex(v: unknown): v is string | undefined {
  if (!str(v)) return v === undefined;
  if (v.length > 256) return false;
  const s = v.trim();
  if (!s) return true;
  try { new RegExp(s, "i"); } catch { return false; }
  const tokens = s.match(/\\(?:u[\da-fA-F]{4}|x[\da-fA-F]{2}|c[A-Za-z]|[^])|\[(?:\\[^]|[^\]\\])*\]|\(\?(?:<?[=!]|:|<[^>]*>)|\{\d+(?:,\d*)?\}|[^]/g) ?? [];
  const groups: { complex: boolean; wide: boolean }[] = [];
  function mark() { if (groups.length) groups[groups.length - 1]!.complex = true; }
  let last = "", variable = 0, wide = 0;
  for (let i = 0; i < tokens.length; i++) {
    const p = tokens[i]!;
    if (/^\\[1-9]|^\(\?<?[=!]/.test(p) || p === "\\k" && tokens[i + 1] === "<") return false;
    if (p[0] === "(") groups.push({ complex: false, wide: false });
    else if (p === ")") {
      const g = groups.pop();
      if (g?.complex) {
        mark();
        last = "group";
      } else if (g?.wide) {
        if (groups.length) groups[groups.length - 1]!.wide = true;
        last = "wide";
      } else last = "atom";
      continue;
    } else if (p === "|") mark();
    else if (p !== "^" && p !== "$") {
      const b = /^\{(\d+)(?:,(\d*))?\}$/.exec(p);
      if (!last || !b && !"*+?".includes(p)) {
        const any = p === "." || p === "[^]" || /^\[\\([dsw])\\\1\]$/i.test(p) && p[2] !== p[4];
        last = any && tokens[i - 1] !== "^" ? "wide" : "atom";
        if (last === "wide" && groups.length) groups[groups.length - 1]!.wide = true;
        continue;
      }
      const min = b ? Number(b[1]) : Number(p === "+");
      const max = b ? b[2] === undefined ? min : Number(b[2] || Infinity) : p === "?" ? 1 : Infinity;
      if (min > 128 || b?.[2] && max > 128 || max < min || last === "group" && max > 1) return false;
      if (tokens[i + 1] === "?") i++;
      mark();
      if (max > min && (++variable > 3 || max > 1 && last === "wide" && tokens[i + 1] !== "$" && ++wide > 1)) return false;
    }
    last = "";
  }
  return true;
}
function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>) {
  return a.size === b.size && [...a].every(v => b.has(v));
}
const MAX_MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
export function isSubFiveMinCron(expr: string): boolean {
  const c = parseCron(expr), mins = [...c.minutes].sort((a, b) => a - b);
  const withinHour = mins.some((m, i) => i > 0 && m - mins[i - 1]! < 5);
  if (!withinHour && 60 + mins[0]! - mins[mins.length - 1]! >= 5) return false;
  if (withinHour || [...c.hours].some(h => c.hours.has(h + 1))) {
    if (c.domWildcard || !c.dowWildcard) return true;
    const firstDay = Math.min(...c.daysOfMonth);
    return [...c.months].some(m => firstDay <= MAX_MONTH_DAYS[m - 1]!);
  }
  if (!c.hours.has(23) || !c.hours.has(0)) return false;

  function dayHits(m: number, d: number, dow: number) {
    if (!c.months.has(m)) return false;
    if (c.domWildcard) return c.dowWildcard || c.daysOfWeek.has(dow);
    return c.daysOfMonth.has(d) || !c.dowWildcard && c.daysOfWeek.has(dow);
  }
  function adjacent(m1: number, d1: number, m2: number, d2: number) {
    for (let dow = 0; dow < 7; dow++) {
      if (dayHits(m1, d1, dow) && dayHits(m2, d2, (dow + 1) % 7)) return true;
    }
    return false;
  }

  // Each date in either year layout can fall on any weekday. Selected months
  // share their interior day pairs, while each month end has its own successor.
  let longest = 1;
  for (const leap of [false, true]) {
    for (const m of c.months) {
      const last = m === 2 && !leap ? 28 : MAX_MONTH_DAYS[m - 1]!;
      for (let d = longest; d < last; d++) {
        if (adjacent(m, d, m, d + 1)) return true;
      }
      longest = Math.max(longest, last);
      const next = m % 12 + 1;
      if (c.months.has(next) && adjacent(m, last, next, 1)) return true;
    }
  }
  return false;
}
function sameCron(a: string, b: string) {
  const l = parseCron(a), r = parseCron(b);
  return l.domWildcard === r.domWildcard && l.dowWildcard === r.dowWildcard &&
    (["minutes", "hours", "daysOfMonth", "months", "daysOfWeek"] as const).every(k => sameSet(l[k], r[k]));
}
function readTime(v: unknown, zone = false) {
  const kind = zone ? "IANA 时区" : "五字段 Cron";
  if (!str(v) || !v.trim()) invalid(`请提供有效的${kind}。`);
  const s = v.trim();
  let frequent = false;
  try {
    if (zone) validateTimeZone(s);
    else frequent = isSubFiveMinCron(s);
  } catch { invalid(`${kind} 无效：${s}。`); }
  if (frequent) invalid("相邻两次调度必须至少间隔 5 分钟。");
  return s;
}
function readJob(v: unknown, edit: boolean, zone: string, existing?: JobConfig, overlayExtras = false): JobConfig {
  if (!record(v) || !str(v.name) || !str(v.repo) || !str(v.workflow) || !str(v.cron))
    invalid("任务需要 id、name、repo、workflow 和 cron。");
  const id = jobId(v.id, edit ? 128 : 60);
  const field = (key: keyof JobConfig, fallback?: unknown): unknown => {
    const value = Object.prototype.hasOwnProperty.call(v, key)
      ? v[key]
      : (edit ? existing?.[key] : undefined);
    return value === undefined ? fallback : value;
  };
  const ref = field("ref", ""), rawInputs = field("inputs"), extractRegex = field("extractRegex");
  const keepAlive = field("keepAlive", true), enabled = field("enabled", true), timezone = field("timezone");
  if (!str(ref)) invalid("分支或标签必须是字符串。");
  if (rawInputs !== undefined && (!record(rawInputs) || !Object.values(rawInputs).every(str))) invalid("inputs 必须是字符串字典。");
  const inputs = rawInputs as JobConfig["inputs"];
  const unchangedRegex = edit && existing && typeof extractRegex === "string" && extractRegex === existing.extractRegex;
  if (!unchangedRegex && !safeRegex(extractRegex)) invalid("extractRegex 不符合安全限制。");
  if (typeof keepAlive !== "boolean" || typeof enabled !== "boolean") invalid("keepAlive 和 enabled 必须是布尔值。");
  if (timezone !== undefined && !str(timezone)) invalid("时区必须是字符串。");
  function integer(k: "maxRetries" | "timeoutMinutes", min: number, max: number, fallback: number) {
    const n = field(k);
    if (n === undefined) return fallback;
    if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) invalid(`${k} 必须是 ${min} 到 ${max} 的整数。`);
    return n;
  }
  const extras: Record<string, unknown> = Object.create(null);
  if (overlayExtras) {
    const reserved = new Set([
      "__proto__", "constructor", "prototype",
      "id", "name", "repo", "workflow", "ref", "cron", "timezone", "inputs",
      "extractRegex", "maxRetries", "timeoutMinutes", "keepAlive", "enabled"
    ]);
    for (const key of Object.keys(v)) {
      if (!reserved.has(key)) extras[key] = v[key];
    }
  }
  return {
    ...(edit ? existing : undefined),
    ...extras,
    id, name: v.name.trim() || id, repo: repoName(v.repo), workflow: filename(v.workflow),
    ref: ref.trim() || MAIN, cron: readTime(v.cron), timezone: timezone === undefined ? zone : readTime(timezone, true),
    ...(inputs !== undefined ? { inputs } : {}),
    ...(extractRegex !== undefined ? { extractRegex } : {}),
    maxRetries: integer("maxRetries", 0, 5, 1),
    timeoutMinutes: integer("timeoutMinutes", 1, 360, 75), keepAlive, enabled
  };
}
function jobJson(job: JobConfig) {
  return json(job, (_, v: unknown) => record(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
    : v);
}
function snapshot(j?: JobConfig): Expected {
  return j ? { existed: true, repo: lower(j.repo), workflow: j.workflow, ref: j.ref || MAIN, cron: j.cron } : { existed: false };
}
function targetKey(j: JobTarget) {
  return json([lower(j.repo), j.workflow, j.ref || MAIN]);
}
function sameJob(j: JobTarget, e: Omit<Expected, "existed">, cron = false) {
  return lower(j.repo) === e.repo?.toLowerCase() && j.workflow === e.workflow &&
    (j.ref || MAIN) === (e.ref || MAIN) && (!cron || j.cron === e.cron);
}

const atom = raw`(?:\*|\d+|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|SUN|MON|TUE|WED|THU|FRI|SAT)`;
const part = raw`${atom}(?:-${atom})?(?:/\d+)?`, field = `${part}(?:,${part})*`, nextField = raw`(?:[ \t]+${field})`;
const EXPR = new RegExp(raw`(?<![\w.*/,-])${field}${nextField}{4,}(?![\w.*/-]|,${atom})`, "gi");
const DAY = /工作日|每?周一[到至-]周五|周末|周六(?:和|、|及)?周[日天]|每周[一二三四五六日天]/;
const CLOCK = /(?:每[天晚早日])?\s*(?:[早晚]上|[上中下]午|傍晚|夜[里间]|凌晨)?\s*(?:(\d{1,2})\s*[:：]\s*(\d{1,2})|(\d{1,2})\s*[点时](?:\s*(半|一刻|三刻|(\d{1,2})\s*分?))?)(?:\s*(am|pm)\b)?/i;
const INTERVAL = /每\s*(\d{1,2})\s*(分钟|个?小时)|\bevery\s+(\d{1,2})\s+(minutes?|hours?)\b/i;
function schedule(text: string): [string, string?] {
  let cron: string | undefined;
  text = text.replace(EXPR, s => {
    if (cron) invalid("同一操作中出现了多个 Cron 表达式。");
    parseCron(cron = s.trim());
    return " ";
  });
  if (cron) return [text, cron];
  const t = INTERVAL.exec(text);
  if (t) {
    const n = Number(t[1] ?? t[3]), mins = /分钟|minute/i.test(t[2] ?? t[4]!);
    if (n < 1 || n > (mins ? 59 : 23)) invalid("调度间隔超出范围。");
    return [text.replace(INTERVAL, " "), mins ? `*/${n} * * * *` : `0 */${n} * * *`];
  }
  const c = CLOCK.exec(text);
  if (!c) return [text];
  let h = Number(c[1] ?? c[3]);
  const m = Number(c[2] ?? c[5] ?? 15 * ["", "一刻", "半", "三刻"].indexOf(c[4] || ""));
  if (h > 23 || m > 59) invalid("调度时间超出范围。");
  if (h < 12 && /下午|晚上|每晚|傍晚|夜[里间]|\bpm\b/i.test(c[0])) h += 12;
  else if (h === 12 && /凌晨|\bam\b/i.test(c[0])) h = 0;
  const d = DAY.exec(text)?.[0] || "";
  const dow = /工作日|周一[到至-]/.test(d) ? "1-5" : d.startsWith("每周") ? "日一二三四五六天".indexOf(d.slice(-1)) % 7 : d ? "0,6" : "*";
  return [text.replace(CLOCK, " ").replace(DAY, " "), `${m} ${h} * * ${dow}`];
}
export function parseNaturalTimeToCron(text: string): string | null {
  try { return schedule(text)[1] ?? null; } catch { return null; }
}

const word = (s: string) => raw`(?<![\w.-])(?:${s})(?![\w.-])`;
const verbs = [
  ["pause_job", "pause|disable|stop", "暂停|停[用掉]|关闭|先停"],
  ["resume_job", "resume|enable|start", "恢复|启用|开启|重开"],
  ["remove_job", "remove|delete|drop", "删除|移除|取消纳管"],
  ["add", "add|create", "新增|添加|加进来"],
  ["update", "update|change", "修改|调整|改[为成到]"],
] as const;
const patterns = verbs.map(([, en, zh]) => `${word(en)}|${zh}`);
const VERB = new RegExp(`(${patterns.join(")|(")})`, "i");
const BREAK = new RegExp(raw`[;\n；。！？]+|(?:\b(?:and|then)\b|并且|然后|并|再|和|及|[,，])\s*(?=(?:${patterns.join("|")})\s*\S)`, "i");
const FILL = new RegExp(word("please|from|of|in|for|at|on|every|to|with|then|a new job|a job"), "gi");
const quoted = raw`"[^"\r\n]*"|'[^'\r\n]*'|“[^”\r\n]*”|‘[^’\r\n]*’|「[^」\r\n]*」`;
const value = raw`[^\s,，。!?！？;；"'“‘「]+`, eq = raw`[ \t]*=[ \t]*`, MARK = /\uE000(\d+)\uE001/g;
const OPTION = new RegExp(raw`(?<![\w./-])(?:(cron)${eq}(${quoted}|${field}${nextField}*(?![\w.*/-])|${value})?|(ref|branch|tz|timezone|id|name)${eq}(${quoted}|${value})?)|(${quoted})`, "gi");
function lex(prompt: string) {
  const tokens: [keyof Options | undefined, string][] = [];
  const text = prompt.replace(/[\uE000\uE001]/g, " ").replace(OPTION, (_, c, cv, k, v, q) => {
    const key = (c ?? k)?.toLowerCase(), s: string = cv ?? v ?? q ?? "";
    tokens.push([key === "branch" ? "ref" : key === "tz" ? "timezone" : key, /^["'“‘「]/.test(s) ? s.slice(1, -1) : s]);
    return ` \uE000${tokens.length - 1}\uE001 `;
  });
  function read(s: string, o?: Options | "literal") {
    return s.replace(MARK, (mark, i) => {
      const [k, token] = tokens[+i]!;
      if (o === "literal") return token;
      const v = token.trim();
      if (!o) return v;
      if (!k) return mark;
      if (!v || o[k] !== undefined && o[k] !== v) invalid(`请为 ${k} 提供一个明确的值。`);
      o[k] = v;
      return " ";
    });
  }
  return { text, read };
}
function scope(text: string, read: ReturnType<typeof lex>["read"], jobs: JobConfig[], add = false) {
  const repos: string[] = [], names: string[] = [];
  let workflow: string | undefined, all = false;
  function file(s: string) {
    s = filename(s);
    if (workflow && workflow !== s) invalid("请指定一个工作流。");
    workflow = s;
    return " ";
  }
  const keep = new Set<string>();
  if (!add) {
    for (const { id, name } of jobs) keep.add(lower(id)).add(lower(name));
    for (const match of text.matchAll(/(?<![\w./-])(\S+)\s+(?:from|in|of|under|inside|on|at)\s+[\w.-]+\/[\w.-]+/gi)) {
      const target = lower(match[1]!);
      if (!/^(?:all|everything|jobs?|tasks?|please)$/.test(target)) keep.add(target);
    }
    text = text.replace(/(?<![\w./\\-])(?:from|in|of|under|inside|on|at)(?=\s+[\w.-]+(?:\/[\w.-]+)+(?![\w./\\-]))/gi, " ");
  }
  text = text.replace(/(?<![\w./\\-])[\w.-]+(?:\/[\w.-]+)+(?![\w./\\-])/g, s => {
    const repo = repoName(s);
    if (!repos.some(r => lower(r) === lower(repo))) repos.push(repo);
    return " ";
  }).replace(/(?<![\w./\\-])[\w.-]+\.ya?ml(?![\w./\\-])/gi, file).replace(MARK, mark => {
    const s = read(mark, "literal");
    return add || repos.length && /\.ya?ml$/i.test(s.trim()) ? file(s) : mark;
  }).replace(FILL, w => !add && (keep.has(lower(w)) || /^a\s+(?:new\s+)?job$/i.test(w)) ? w : " ")
    .replace(/^(?:\s*(?:请|帮我|把|将))+/, " ")
    .replace(/改[为成到]|每[天日]|定时(?:调度)?|[之以]外/g, (w, pos: number, src: string) =>
      !add && w[0] === "每" && jobs.some(({ name }) => {
        const i = src.lastIndexOf(name, pos);
        return i >= 0 && i + name.length >= pos + w.length;
      }) ? w : " ")
    .replace(/(?:^|\s)的(?=\s|$)|的\s*$/g, " ").replace(/(?:^|[\s,，])跑(?=[\s,，]|$)|跑\s*$/g, " ");
  for (const piece of text.split(/[,，、&+]|(?<![\w.-])and(?![\w.-])|以及|和|及/i)) {
    const s = piece.trim().replace(/^[\s:：]+|[\s:：?!.]+$/g, "");
    if (/^(?:all(?:\s+(?:the\s+)?(?:jobs?|tasks?|repos(?:itories)?))?|(?:全部|所有)的?(?:任务|仓库)?)$/i.test(s)) all = true;
    else if (s) names.push(read(s.replace(/^(?:job|task)\s+/i, "")));
  }
  if (add && !workflow && names.length === 1 && /^\d+$/.test(names[0]!)) workflow = filename(names.pop()!);
  return { repos, names, workflow, all };
}
function resolve({ repos, names, workflow, all }: ReturnType<typeof scope>, o: Options, jobs: JobConfig[], prefix = false) {
  for (const n of [o.id, o.name]) if (n !== undefined) names.push(n);
  if (all && names.length) invalid("请选择全部任务或列出目标任务。");
  const wanted = repos.map(lower);
  const list = jobs.filter(j => (!wanted.length || wanted.includes(lower(j.repo))) && (!workflow || j.workflow === workflow));
  if (wanted.some(r => !list.some(j => lower(j.repo) === r))) return [];
  if (!names.length) return all || workflow || repos.length ? list : [];
  const ids = new Set<string>();
  for (const n of names) {
    const s = lower(n);
    let hits = list.filter(j => lower(j.id) === s);
    if (!hits.length) hits = list.filter(j => lower(j.name) === s);
    if (!hits.length && prefix && /^\p{Script=Han}{2,}$/u.test(n)) hits = list.filter(j => j.name.startsWith(n));
    if (hits.length !== 1) invalid(`无法唯一识别任务「${n}」，请提供任务 ID。`);
    ids.add(hits[0]!.id);
  }
  return list.filter(j => ids.has(j.id));
}
function allocate(base: string, used: Set<string>) {
  let id = base;
  for (let n = 2; used.has(id); n++) {
    const suffix = `-${n}`;
    id = base.slice(0, 60 - suffix.length) + suffix;
  }
  used.add(id);
  return id;
}
const toggle = (t: unknown) => t === "pause_job" || t === "resume_job";
const actionId = (a: Action) => a.type === "upsert_job" ? a.job.id : a.jobId;
const idsOf = (jobs: JobConfig[]) => jobs.map(j => j.id);
function parseIntent(prompt: string, { jobs, timezone: defaultZone }: HubConfig): Intent {
  const { text, read } = lex(prompt), zone = defaultZone || ZONE;
  const changes: Change[] = [], used = new Set(idsOf(jobs));
  try {
    for (const clause of text.split(BREAK)) {
      if (!clause.trim()) continue;
      const [inc = "", ...except] = clause.replace(/^\s*除了\s*(.+?)[,，]\s*(.+)$/, "$2 排除 $1").split(/\bexcept\b|除了|排除/i);
      const o: Options = {};
      const [body, time] = schedule(read(inc, o).replace(/(?:名字[叫是]|名称[为是]|名为|叫)\s*([^\s,，。！？]+)/, (_, n) => {
        o.name ??= read(n);
        return " ";
      }));
      if (o.cron && time && !sameCron(o.cron, time)) invalid("同一操作中指定了不同的调度时间。");
      const { id, name, ref, timezone } = o, cron = o.cron ?? time;
      const hit = VERB.exec(body), explicit = hit && verbs[hit.slice(1).findIndex(Boolean)]![0];
      const target = scope(body.replace(VERB, " "), read, jobs, explicit === "add");
      const { repos, names, workflow, all } = target;
      const verb = explicit ?? (repos.length ? "add" : cron ? "update" : undefined);
      if (!verb) {
        if (Object.keys(o).length || except.length) invalid("请明确操作及目标。");
        continue;
      }
      if (verb === "add") {
        if (!repos.length || except.length || all || names.length > 1 || names.length && id !== undefined)
          invalid("请指定新增任务的仓库、工作流和可选 ID。");
        const requested = id ?? names[0];
        if (requested !== undefined) jobId(requested, 60);
        for (const repo of repos) {
          const label = repo.split("/")[1]!, slug = lower(label).replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
          const job = readJob({ id: allocate(requested ?? (slug || "custom-job"), used), name: name ?? label,
            repo, workflow: workflow ?? "daily.yml", ref, timezone, cron: cron ?? "30 8 * * *" }, false, zone);
          changes.push([{ type: "upsert_job", job, expected: snapshot() }, { ...o, id: requested }]);
        }
        continue;
      }
      const targets = resolve(target, o, jobs, verb !== "remove_job");
      if (!targets.length) invalid("未找到指定任务，请核对 ID 或仓库。");
      const omit = new Set(except.flatMap(s => {
        const ex: Options = {}, target = scope(read(s, ex), read, targets);
        if (ex.ref || ex.cron || ex.timezone) invalid("请用 ID、名称或仓库指定排除项。");
        const found = resolve(target, ex, targets);
        if (!found.length) invalid("未找到要排除的任务。");
        return idsOf(found);
      }));
      if ((verb === "update") !== !!(cron || ref || timezone))
        invalid(verb === "update" ? "请提供调度时间、分支或时区。" : "此操作不支持分支、时区或调度时间。");
      for (const j of targets) {
        if (omit.has(j.id)) continue;
        const key = { jobId: j.id, jobName: j.name, expected: snapshot(j) };
        if (verb !== "update") changes.push([{ type: verb, ...key }]);
        else {
          const job = readJob({ ...j, ref: ref ?? j.ref, timezone: timezone ?? j.timezone, cron: cron ?? j.cron }, true, zone, j);
          changes.push(ref || timezone ? [{ type: "upsert_job", job, expected: key.expected }, { ref, timezone }]
            : [{ type: "update_cron", ...key, oldCron: j.cron, newCron: job.cron }]);
        }
      }
    }
    const edits = new Map<string, Action>(), toggles: [Action, string][] = [];
    for (const [a] of changes) {
      const id = actionId(a);
      if (toggle(a.type)) toggles.push([a, id]);
      else if (edits.has(id)) invalid(`任务 ${id} 有多项配置变更，请分批操作。`);
      else edits.set(id, a);
    }
    for (const [a, id] of toggles) {
      const edit = edits.get(id);
      if (edit?.type === "remove_job") invalid(`任务 ${id} 将被删除，请明确操作。`);
      if (edit?.type === "upsert_job") a.expected = snapshot(edit.job);
      else if (edit?.type === "update_cron") a.expected = { ...edit.expected!, existed: true, cron: edit.newCron };
    }
    return { changes };
  } catch (e) { return { changes: [], clarification: e instanceof Error ? e.message : "请明确任务和时间。" }; }
}

const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const html = (s: string) => s.replace(/[&<>"']/g, c => entities[c]!);
const actionsOf = (changes: Change[]) => changes.map(([a]) => a);
function builtin(prompt: string, { changes, clarification }: Intent): Plan {
  const actions = actionsOf(changes);
  const p: Plan = { engine: "builtin-nlp", actions, createdAtMs: Date.now(),
    summary: clarification ?? `已生成 ${actions.length} 项配置变更，请确认。` };
  if (actions.length || clarification) return p;
  const words = lower(prompt).split(/[\s,，。？?！!]+/).filter(w => w.length >= 2);
  const i = RECOMMENDED_ACTIONS.find(i => words.some(w => lower(`${i.name} ${i.upstreamRepo} ${i.description}`).includes(w)));
  if (i) {
    p.summary = `为你匹配到精选方案：${i.name}`;
    p.adviceHtml = `💡 推荐接入精选项目：<b>${i.icon} ${i.name}</b> (${i.stars})
📦 <a href="${i.repoUrl}">${i.upstreamRepo}</a>
🔑 所需 Secret：<code>${i.secretsNeeded.join(", ")}</code>
🧭 ${i.setupTip}
Fork 后发送「新增 你的用户名/${i.upstreamRepo.split("/")[1]} ${i.suggestedWorkflow} 每天早上8点半」。`;
  } else {
    p.summary = "未能从这句话中识别出具体任务或时间";
    p.adviceHtml = `🤖 <b>你可以这样描述配置变更</b>
• <i>把小米商城改到每天早上 9 点 15</i>
• <i>暂停海底捞和滴滴</i> / <i>恢复海底捞</i>
• <i>新增 user/my-checkin daily.yml，每晚 10 点半跑</i>
• <i>米游社 / 夸克网盘签到怎么弄？</i>`;
  }
  return p;
}
function checkPrompt(s: string) {
  if (s.length > 4096) invalid("请求超过 4096 字符，请拆分操作。");
}
function finalize(p: Plan) {
  if (p.actions.length) {
    p.planId = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, "0")).join("");
    if (new TextEncoder().encode(json({ plan: p })).length > 120 * 1024) invalid("确认方案超过 120 KiB，请拆分操作。");
  }
  return p;
}
export function planWithBuiltinNlp(prompt: string, config: HubConfig): Plan {
  checkPrompt(prompt);
  return finalize(builtin(prompt, parseIntent(prompt, config)));
}

function matchAction(raw: Record<string, unknown>, [a, o = {}]: Change, zone: string): Action | undefined {
  if (raw.type !== a.type) return;
  if (a.type !== "upsert_job") {
    if (raw.jobId !== a.jobId) return;
    if (a.type !== "update_cron") return a;
    const newCron = readTime(raw.newCron);
    return sameCron(a.newCron, newCron) ? { ...a, newCron } : undefined;
  }
  const v = raw.job;
  if (!record(v)) return;
  const job = a.job, edit = !!a.expected?.existed, j = readJob(v, edit, zone, edit ? job : undefined);
  const inputs = job.inputs ?? {}, got = Object.entries(j.inputs ?? {});
  if (!sameJob(j, job) || !sameCron(j.cron, job.cron) || j.timezone !== job.timezone || j.extractRegex !== job.extractRegex ||
    j.enabled !== job.enabled || j.keepAlive !== job.keepAlive || j.maxRetries !== job.maxRetries || j.timeoutMinutes !== job.timeoutMinutes ||
    got.length !== Object.keys(inputs).length || got.some(([k, val]) => inputs[k] !== val) ||
    j.id !== job.id && (edit || o.id !== undefined && j.id !== o.id) || o.name !== undefined && j.name !== job.name ||
    o.timezone !== undefined && !str(v.timezone) || o.ref !== undefined && (!str(v.ref) || v.ref.trim() !== job.ref)) return;
  return edit ? a : { ...a, job: { ...j, id: job.id } };
}
async function readBody(r: Response) {
  const body = r.body;
  if (!body || !r.ok || r.redirected || Number(r.headers.get("Content-Length")) > LIMIT) {
    void body?.cancel().catch(() => undefined);
    return "";
  }
  const reader = body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let size = 0, text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > LIMIT) return "";
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
async function external(prompt: string, config: HubConfig, changes: Change[], env: AppEnv): Promise<Plan | null> {
  const base = (env.AI_BASE_URL || "https://api.deepseek.com/v1").replace(/\/+$/, ""), zone = config.timezone || ZONE;
  const model = env.AI_MODEL || (base.includes("deepseek") ? "deepseek-chat" : base.includes("generativelanguage.googleapis.com") ? "gemini-2.5-flash" : "gpt-4o-mini");
  const proposed = changes.map(([a]) => {
    if (a.type === "upsert_job") {
      const { id, name, repo, workflow, ref, cron, timezone } = a.job;
      return { type: a.type, job: { id, name, repo, workflow, ref, cron, timezone } };
    }
    const { type, jobId, jobName } = a;
    return a.type === "update_cron" ? { type, jobId, jobName, oldCron: a.oldCron, newCron: a.newCron } : { type, jobId, jobName };
  });
  const system = `Plan GitHub Actions scheduler changes. Return JSON with summary, optional plain-text advice, and actions.
Match exactly the proposed actions, ref, timezone and cron. Keep actions for each job in order. Include the listed job fields for upserts, jobId for other actions and newCron for cron updates. Use [] for advice.
Timezone: ${zone}.
Existing jobs: ${json(config.jobs.map(({ id, name, repo, workflow, cron }) => ({ id, name, repo, workflow, cron })))}
Proposed actions: ${json(proposed)}`;
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12_000);
  let text: string;
  try {
    text = await readBody(await fetch(`${base}/chat/completions`, {
      method: "POST", redirect: "manual", signal: controller.signal,
      headers: { Authorization: `Bearer ${env.AI_API_KEY}`, "Content-Type": "application/json" },
      body: json({ model, temperature: 0.1, messages: [{ role: "system", content: system }, { role: "user", content: prompt }] }),
    }));
  } finally { clearTimeout(timer); }
  if (!text) return null;
  const choices = JSON.parse(text)?.choices, content = Array.isArray(choices) && choices[0]?.message?.content;
  if (!str(content)) return null;
  const p: unknown = JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  if (!record(p) || !Array.isArray(p.actions) || p.actions.length !== changes.length) return null;
  const remaining = [...changes], actions: Action[] = [];
  for (const raw of p.actions) {
    if (!record(raw)) return null;
    const seen = new Set<string>();
    let match: Action | undefined;
    const i = remaining.findIndex(entry => {
      const id = actionId(entry[0]);
      if (seen.has(id)) return false;
      seen.add(id);
      try { match = matchAction(raw, entry, zone); } catch { return false; }
      return match !== undefined;
    });
    if (!match || i < 0) return null;
    remaining.splice(i, 1);
    actions.push(match);
  }
  const advice = str(p.advice) && p.advice.trim();
  return { engine: "llm", actions, createdAtMs: Date.now(), summary: str(p.summary) && p.summary.trim() || "AI 已生成配置变更方案",
    adviceHtml: advice ? html(advice) : undefined };
}
export async function planAiConfigChange(prompt: string, env: AppEnv): Promise<Plan> {
  checkPrompt(prompt);
  const config = await loadHubConfig(env), intent = parseIntent(prompt, config);
  const llm = env.AI_API_KEY && !intent.clarification ? await external(prompt, config, intent.changes, env).catch(() => null) : null;
  return finalize(llm ?? builtin(prompt, intent));
}
export const planConfigFromNaturalLanguage = planAiConfigChange;

function expected(v: unknown): Expected | undefined {
  if (v === undefined) return;
  if (!record(v) || typeof v.existed !== "boolean" || ![v.repo, v.workflow, v.ref, v.cron].every(opt) ||
    v.existed && !(v.repo && v.workflow)) invalid("无效的任务预期状态。");
  return v as Expected;
}
function missing(id: string, e?: Expected): never {
  return e ? conflict(id) : invalid(`找不到任务 ${id}。`);
}
export async function applyAiConfigPlan(env: AppEnv, plan: Plan): Promise<{ appliedCount: number; config: HubConfig }> {
  if (!Array.isArray(plan?.actions)) invalid("方案必须包含 actions 数组。");
  const current = await loadHubConfig(env), actions: readonly unknown[] = plan.actions;
  if (!actions.length) return { appliedCount: 0, config: current };
  const fallback = env.DEFAULT_TIMEZONE || ZONE, zone = current.timezone || fallback;
  const jobs = new Map(current.jobs.map(j => [j.id, j])), cleanup = new Set<string>();
  const replayCreates = new Set<string>();
  const toggles: [string, boolean, Expected?][] = [];
  let hasRemove = false;
  for (const a of actions) {
    if (!record(a)) invalid("无效的方案操作。");
    const e = expected(a.expected), t = a.type;
    if (t === "upsert_job") {
      if (!record(a.job)) invalid("新增或更新操作需要任务配置。");
      const id = jobId(a.job.id), old = jobs.get(id), edit = e?.existed ?? !!old;
      const job = readJob(a.job, edit, zone, edit ? old : undefined, edit);
      const replaySet = replayCreates;
      if (old && !edit) {
        let stored: JobConfig;
        try { stored = readJob(old, true, zone); } catch { conflict(id); }
        if (jobJson(stored) !== jobJson(job)) conflict(id);
        replaySet.add(id);
        continue;
      }
      if (e?.existed && old && json(old) === json(job)) {
        if (!sameJob(job, e)) replaySet.add(id);
        continue;
      }
      if (e?.existed && (!old || !sameJob(old, e, true))) conflict(id);
      jobs.set(id, job);
      const prior = e?.existed ? e : old;
      if (!old || prior && !sameJob(job, prior)) cleanup.add(id);
      continue;
    }
    if (!toggle(t) && t !== "remove_job" && t !== "update_cron") invalid("未知的方案操作。");
    const id = jobId(a.jobId), old = jobs.get(id);
    if (e?.existed === false || !opt(a.jobName) || t === "update_cron" && !opt(a.oldCron)) invalid(`任务 ${id} 的操作字段无效。`);
    if (toggle(t)) toggles.push([id, t === "pause_job", e]);
    else if (t === "remove_job") {
      hasRemove = true;
      if (old && e && !sameJob(old, e, e.cron !== undefined)) conflict(id);
      jobs.delete(id);
      cleanup.add(id);
    } else {
      const cron = readTime(a.newCron);
      if (!old) missing(id, e);
      const job = readJob({ ...old, cron }, true, zone, old);
      if (e && !sameJob(old, e, old.cron !== cron)) conflict(id);
      jobs.set(id, job);
    }
  }
  for (const [id, , e] of toggles) {
    const j = jobs.get(id);
    if (!j || e && !sameJob(j, e, e.cron !== undefined)) missing(id, e);
  }
  const list = [...jobs.values()], changed = json(list) !== json(current.jobs);
  let config = current;
  if (changed) {
    try { config = normalizeAndValidateConfig({ ...current, jobs: list }, fallback); }
    catch (e) { invalid(e instanceof Error ? e.message : "配置验证失败。"); }
  }
  // Publish removals before clearing state so paused jobs keep their pauses until deletion.
  const preClean = changed && cleanup.size > 0 && !hasRemove;
  const state = cleanup.size || replayCreates.size || toggles.length ? await loadHubState(env) : undefined;
  let dirty = false;
  if (state) {
    const replaySet = replayCreates;
    const before = new Set(state.pausedJobs), paused = new Set(before);
    for (const id of cleanup) {
      replaySet.delete(id);
      paused.delete(id);
      for (const map of [state.latestRuns, state.firedMap]) {
        if (Object.prototype.hasOwnProperty.call(map, id)) {
          delete map[id];
          dirty = true;
        }
      }
    }
    for (const id of replaySet) {
      const target = jobs.get(id)!, tKey = targetKey(target);
      if (hasRemove) {
        paused.delete(id);
        if (Object.prototype.hasOwnProperty.call(state.firedMap, id)) {
          delete state.firedMap[id];
          dirty = true;
        }
      }
      const run = state.latestRuns[id];
      const staleRun = !!run && ("targetKey" in run ? run.targetKey !== tKey : hasRemove);
      if (staleRun) {
        delete state.latestRuns[id];
        dirty = true;
      }
    }
    if (cleanup.size || replaySet.size) state.activeBatches = state.activeBatches.flatMap(b => {
      const items = b.items.filter(item => {
        const id = item.jobId;
        if (cleanup.has(id)) return false;
        if (!replaySet.has(id)) return true;
        return sameJob(item, jobs.get(id)!);
      });
      if (items.length === b.items.length) return [b];
      dirty = true;
      const { batchId, source, label, createdAt } = b;
      return items.length ? [{ batchId, source, label, createdAt, items }] : [];
    });
    for (const [id, pause] of toggles) {
      if (pause) paused.add(id);
      else paused.delete(id);
    }
    dirty ||= !sameSet(before, paused);
    state.pausedJobs = [...paused];
  }
  if (state && dirty && preClean) await saveHubState(env, state);
  if (changed) await env.STATE_KV.put(DYNAMIC_JOBS_KV_KEY, json(config, null, 2));
  if (state && dirty && !preClean) await saveHubState(env, state);
  return { appliedCount: actions.length, config };
}

export function formatAiPlanHtml(plan: AiConfigPlan): string {
  const code = (s: string) => `<code>${html(s)}</code>`, lines = [`<b>${html(plan.summary)}</b>`];
  for (const a of plan.actions) {
    if (a.type === "upsert_job") {
      const j = a.job, op = (a as Action).expected?.existed ? "更新" : "新增";
      const details = [j.repo, j.workflow, j.ref || MAIN].map(html);
      details.push(code(j.cron));
      if (j.timezone) details.push(html(j.timezone));
      lines.push(`• ${op} ${html(j.name)} ${code(j.id)} · ${details.join(" · ")}`);
    } else {
      const label = { pause_job: "暂停", resume_job: "恢复", remove_job: "移除", update_cron: "修改调度" }[a.type];
      const time = a.type === "update_cron" ? ` · ${code(a.oldCron)} → ${code(a.newCron)}` : "";
      lines.push(`• ${label} ${html(a.jobName)} ${code(a.jobId)}${time}`);
    }
  }
  if (plan.adviceHtml) lines.push(plan.adviceHtml);
  return lines.join("\n");
}
