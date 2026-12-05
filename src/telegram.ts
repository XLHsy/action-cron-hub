import { AI_DONE_KV_PREFIX, AI_DONE_TTL_SECONDS, AI_PLAN_KV_PREFIX, AI_PLAN_TTL_SECONDS, AiPlanConflictError, AiPlanValidationError, applyAiConfigPlan, buildDeterministicUpsertPlan, parseNaturalTimeToCron, planConfigFromNaturalLanguage } from "./ai-config";
import { CATALOG_CATEGORIES, RECOMMENDED_ACTIONS } from "./catalog";
import {
  DYNAMIC_JOBS_KV_KEY,
  loadHubConfig,
  loadHubState,
  normalizeAndValidateConfig,
  saveHubState,
  utf8ByteLength,
} from "./config";
import { formatLocalDateTime, parseCronExpression, validateTimeZone } from "./cron";
import {
  isSensitiveSecretInput,
  readJsonBody,
  sanitizeHttpsUrl,
  verifySecretToken,
} from "./crypto";
import {
  discoverUserWorkflows,
  fetchRunLogTail,
  getLatestWorkflowRun,
  getRunAttempt,
  verifyGitHubPat,
} from "./github";
import {
  buildJobFromCandidate,
  normalizeWorkflowTargetKey,
  removeManagedJob,
  replaceHubConfig,
  upsertManagedJobs,
} from "./job-store";
import {
  generateLiveDigestHtml,
  MAX_SUBREQUESTS_PER_INVOCATION,
  runKeepAliveSweep,
  syncActiveBatchesNow,
  triggerManualBatch,
} from "./scheduler";
import {
  applyPendingLegacyMigration,
  deleteBootstrapSetupTokenBestEffort,
  encryptSecretValue,
  loadDynamicSettings,
  loadDynamicSettingsRaw,
  loadWizardSession,
  resolveEffectiveEnv,
  saveDynamicSettings,
  saveWizardSession,
} from "./settings";
import type {
  ActiveBatch,
  AiConfigPlan,
  AppEnv,
  HubConfig,
  JobConfig,
  JobRunTracker,
  TelegramCallbackQuery,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
  TelegramUpdate as BaseTelegramUpdate,
  WizardSessionState,
} from "./types";

type TelegramUpdate = BaseTelegramUpdate & {
  message?: {
    caption?: string;
    entities?: Array<{ type?: string; url?: string }>;
    caption_entities?: Array<{ type?: string; url?: string }>;
  };
};

const TELEGRAM_MAX_CHUNK_CHARS = 3800;
const TELEGRAM_MAX_CALLBACK_DATA_BYTES = 64;

function isValidCallbackData(callbackData: string): boolean {
  const bytes = utf8ByteLength(callbackData);
  return bytes > 0 && bytes <= TELEGRAM_MAX_CALLBACK_DATA_BYTES;
}

function buildSafeCallbackButton(
  text: string,
  callbackData: string,
): TelegramInlineKeyboardButton | null {
  if (!isValidCallbackData(callbackData)) {
    return null;
  }
  return { text, callback_data: callbackData };
}

function sanitizeInlineKeyboardMarkup(
  markup: TelegramInlineKeyboardMarkup | undefined,
): TelegramInlineKeyboardMarkup | undefined {
  if (!markup) {
    return undefined;
  }
  const rows: TelegramInlineKeyboardButton[][] = [];
  for (const row of markup.inline_keyboard) {
    const safeRow = row.filter(
      (btn) => btn.callback_data === undefined || isValidCallbackData(btn.callback_data),
    );
    if (safeRow.length > 0) {
      rows.push(safeRow);
    }
  }
  return rows.length > 0 ? { inline_keyboard: rows } : undefined;
}

/**
 * Clears any pending wizard input step and temporary step-scoped fields when the user
 * navigates away via a button or slash command, while preserving `scanCandidates` and
 * leaving independent `ai:plan:*` / `ai:done:*` confirmation keys untouched.
 */
async function clearWizardInputStepIfActive(
  env: AppEnv,
  options?: { preserveSelectedCandidate?: boolean },
): Promise<void> {
  const session = await loadWizardSession(env);
  const clearCandidate = !options?.preserveSelectedCandidate;
  const hasTemporaryState =
    session.step !== undefined ||
    session.expiresAtMs !== undefined ||
    session.aiProviderPreset !== undefined ||
    (clearCandidate && session.selectedCandidate !== undefined);
  if (!hasTemporaryState) {
    return;
  }
  const nextSession: WizardSessionState = {
    ...session,
    step: undefined,
    expiresAtMs: undefined,
    aiProviderPreset: undefined,
    ...(clearCandidate ? { selectedCandidate: undefined } : {}),
  };
  await saveWizardSession(env, nextSession);
}

const TELEGRAM_MANUAL_TRIGGER_SUBREQUEST_LIMIT = MAX_SUBREQUESTS_PER_INVOCATION - 4;
const MAX_ACK_JOB_NAMES = 8;
const MAX_ACK_JOB_NAME_CHARS = 28;
const MAX_ACK_UNATTEMPTED_IDS = 8;

function truncateDisplayText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function formatBoundedJobNamesHtml(targets: readonly JobConfig[]): string {
  const shown = targets
    .slice(0, MAX_ACK_JOB_NAMES)
    .map((t) => escapeHtml(truncateDisplayText(t.name, MAX_ACK_JOB_NAME_CHARS)));
  const extra = targets.length - shown.length;
  return extra > 0 ? `${shown.join("、")} 等共 ${targets.length} 项` : shown.join("、");
}

function formatUnattemptedNoticeHtml(unattemptedIds: readonly string[]): string {
  if (unattemptedIds.length === 0) return "";
  const preview = unattemptedIds
    .slice(0, MAX_ACK_UNATTEMPTED_IDS)
    .map((id) => `<code>${escapeHtml(truncateDisplayText(id, 32))}</code>`)
    .join("、");
  const extra = unattemptedIds.length - Math.min(unattemptedIds.length, MAX_ACK_UNATTEMPTED_IDS);
  const idList = extra > 0 ? `${preview} 等共 ${unattemptedIds.length} 项` : preview;
  return `⚠️ 以下 <b>${unattemptedIds.length}</b> 个任务因超过单次请求子请求上限<b>未被触发</b>（不会自动延后执行，请手动重试）：${idList}`;
}

const AI_PROVIDER_PRESETS: Record<string, { name: string; baseUrl: string; model: string }> = {
  deepseek: {
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  },
  gemini: {
    name: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
  },
  openai: {
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  },
  siliconflow: {
    name: "SiliconFlow (硅基流动)",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-V3",
  },
};

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function buildSafePreBlock(rawText: string, maxEscapedChars = 2800): string {
  let sliceLen = Math.min(rawText.length, maxEscapedChars);
  let escaped = escapeHtml(rawText.slice(-sliceLen));
  while (escaped.length > maxEscapedChars && sliceLen > 200) {
    sliceLen = Math.floor(sliceLen * 0.75);
    escaped = escapeHtml(rawText.slice(-sliceLen));
  }
  return `<pre>${escaped}</pre>`;
}

export function formatDurationSeconds(seconds?: number): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return "-";
  }
  const rounded = Math.round(seconds);
  if (rounded < 60) {
    return `${rounded}s`;
  }
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return secs > 0 ? `${mins}m ${String(secs).padStart(2, "0")}s` : `${mins}m`;
}

export function splitHtmlSafely(html: string, maxLen = TELEGRAM_MAX_CHUNK_CHARS): string[] {
  if (html.length <= maxLen) {
    return [html];
  }

  const blocks = html.split(/(?=\n• |\n\n)/);
  const chunks: string[] = [];
  let current = "";

  for (const block of blocks) {
    if (current.length + block.length <= maxLen) {
      current += block;
    } else {
      if (current.trim()) {
        chunks.push(current.trim());
      }
      current = block.trimStart();
    }
  }
  if (current.trim()) {
    chunks.push(current.trim());
  }
  return chunks.length > 0 ? chunks : [html.slice(0, maxLen)];
}

export async function sendTelegramHtml(
  env: AppEnv,
  html: string,
  targetChatId?: string,
  replyMarkup?: TelegramInlineKeyboardMarkup,
): Promise<boolean> {
  const botToken = env.TG_BOT_TOKEN;
  const chatId = targetChatId || env.TG_CHAT_ID;
  if (!botToken || !chatId) {
    return false;
  }

  const endpoint = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const safeReplyMarkup = sanitizeInlineKeyboardMarkup(replyMarkup);
  const chunks = splitHtmlSafely(html);
  let allOk = true;

  for (let idx = 0; idx < chunks.length; idx++) {
    const chunk = chunks[idx]!;
    const isLast = idx === chunks.length - 1;
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text: chunk,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    };
    if (isLast && safeReplyMarkup) {
      payload.reply_markup = safeReplyMarkup;
    }

    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!resp.ok) {
      await resp.body?.cancel();
      const fallbackPayload: Record<string, unknown> = {
        chat_id: chatId,
        text: chunk.replace(/<[^>]+>/g, ""),
        disable_web_page_preview: true,
      };
      if (isLast && safeReplyMarkup) {
        fallbackPayload.reply_markup = safeReplyMarkup;
      }
      const fallbackResp = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fallbackPayload),
      });
      allOk = allOk && fallbackResp.ok;
      await fallbackResp.body?.cancel();
    } else {
      await resp.body?.cancel();
    }
  }

  return allOk;
}

async function deleteTelegramMessage(
  env: AppEnv,
  chatId: string,
  messageId: number,
): Promise<boolean> {
  if (!env.TG_BOT_TOKEN) return false;
  try {
    const resp = await fetch(
      `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/deleteMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
      },
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return false;
    }
    try {
      const data = (await resp.json()) as { ok?: unknown; result?: unknown };
      return data.ok === true && data.result === true;
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

function buildSecretInterceptedHtml(deleted: boolean): string {
  const headline = deleted
    ? "🛡️ <b>检测到疑似密钥消息，已自动删除并拦截！</b>"
    : "🛡️ <b>检测到疑似密钥消息并已拦截，但机器人未能自动撤回该消息！</b>\n⚠️ 请<b>立即手动删除刚才那条消息</b>，如已发至群聊建议尽快吊销并重建该密钥。";
  return [
    headline,
    "",
    deleted
      ? "当前配置向导会话已过期或未处于绑定步骤，为防止密钥被发送到 AI 模型，已自动销毁原消息。"
      : "为防止密钥被发送到 AI 模型，本次请求已被拦截，不会转发给任何外部大模型。",
    "如需绑定或更新 GitHub PAT / AI 密钥，请在私聊中点击下方进入配置向导：",
  ].join("\n");
}

async function editOrSendTelegramPanel(params: {
  env: AppEnv;
  chatId: string;
  messageId?: number;
  html: string;
  replyMarkup?: TelegramInlineKeyboardMarkup;
}): Promise<void> {
  const botToken = params.env.TG_BOT_TOKEN;
  if (!botToken) return;
  const safeReplyMarkup = sanitizeInlineKeyboardMarkup(params.replyMarkup);

  if (params.messageId && params.html.length <= TELEGRAM_MAX_CHUNK_CHARS) {
    const editResp = await fetch(
      `https://api.telegram.org/bot${botToken}/editMessageText`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: params.chatId,
          message_id: params.messageId,
          text: params.html,
          parse_mode: "HTML",
          disable_web_page_preview: true,
          reply_markup: safeReplyMarkup,
        }),
      },
    );

    if (editResp.ok) {
      await editResp.body?.cancel();
      return;
    }

    const errText = await editResp.text();
    if (errText.includes("message is not modified")) {
      return;
    }
  }

  await sendTelegramHtml(params.env, params.html, params.chatId, safeReplyMarkup);
}

async function answerCallbackToast(
  env: AppEnv,
  callbackQueryId: string,
  text?: string,
  showAlert = false,
): Promise<void> {
  if (!env.TG_BOT_TOKEN) return;
  const resp = await fetch(
    `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/answerCallbackQuery`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text,
        show_alert: showAlert,
      }),
    },
  );
  await resp.body?.cancel();
}

function chunkButtons(
  buttons: TelegramInlineKeyboardButton[],
  columns = 2,
): TelegramInlineKeyboardButton[][] {
  const rows: TelegramInlineKeyboardButton[][] = [];
  for (let i = 0; i < buttons.length; i += columns) {
    rows.push(buttons.slice(i, i + columns));
  }
  return rows;
}

function buildWebConsoleRow(
  workerOrigin: string | undefined,
  triggerSecret: string | undefined,
  chatType?: string,
): TelegramInlineKeyboardButton[][] {
  const safeOrigin = sanitizeHttpsUrl(workerOrigin);
  if (!safeOrigin) {
    return [];
  }
  const base = safeOrigin.replace(/\/+$/, "");
  // Never leak `#key=...` into group/supergroup/channel inline buttons.
  const url =
    chatType === "private" && triggerSecret
      ? `${base}/#key=${encodeURIComponent(triggerSecret)}`
      : `${base}/`;
  return [[{ text: "🌐 打开可视化控制台 & 推荐签到广场", url }]];
}

function buildHomeKeyboard(
  workerOrigin?: string,
  triggerSecret?: string,
  chatType?: string,
): TelegramInlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "🔄 刷新同步", callback_data: "panel:sync" },
        { text: "📊 今日战报汇总", callback_data: "panel:digest" },
      ],
      [
        { text: "📜 查看任务日志", callback_data: "menu:logs" },
        { text: "⚡ 手动触发任务", callback_data: "menu:run" },
      ],
      [
        { text: "⏸️ 暂停 / 恢复", callback_data: "menu:toggle" },
        { text: "🧭 配置向导 / 扫库", callback_data: "wiz:home" },
      ],
      [
        { text: "🌟 推荐签到库", callback_data: "rec:cat:all" },
        { text: "🤖 AI 一句话配置", callback_data: "wiz:ai_intro" },
      ],
      ...buildWebConsoleRow(workerOrigin, triggerSecret, chatType),
    ],
  };
}

async function renderSetupWizardHome(
  env: AppEnv,
): Promise<{ html: string; markup: TelegramInlineKeyboardMarkup }> {
  const [config, dyn] = await Promise.all([loadHubConfig(env), loadDynamicSettings(env)]);
  const hasPat = Boolean(env.GITHUB_PAT);
  const patStatus = hasPat
    ? `✅ 已连接${dyn.githubLogin ? ` (@${escapeHtml(dyn.githubLogin)})` : ""}`
    : "❌ 未绑定（点击下方按钮一步绑定）";
  const tz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const expiry = env.PAT_EXPIRES_AT?.trim() || "未设置";
  const aiStatus = env.AI_API_KEY
    ? `✅ 大模型增强 (${escapeHtml(env.AI_MODEL || "LLM")})`
    : "⚡ 内置零配置自然语言引擎（可绑 Key 增强）";

  const html = [
    `🧭 <b>Telegram 一站式配置与接入向导</b>`,
    `无需敲命令行或改代码，在这里即可完成全部初始化与日常配置：`,
    "",
    `• 🔑 <b>GitHub PAT</b>：${patStatus}`,
    `• 🌍 <b>默认时区</b>：<code>${escapeHtml(tz)}</code>`,
    `• ⏰ <b>PAT 到期预警</b>：<code>${escapeHtml(expiry)}</code>`,
    `• 🤖 <b>AI 配置模式</b>：${aiStatus}`,
    `• 📦 <b>当前纳管任务</b>：<b>${config.jobs.length}</b> 项`,
    "",
    `👇 <i>推荐新手按「1.绑定 PAT → 2.自动扫描仓库一键勾选」两步完成配置：</i>`,
  ].join("\n");

  return {
    html,
    markup: {
      inline_keyboard: [
        [
          { text: "1️⃣ 绑定/更换 GitHub PAT", callback_data: "wiz:set_pat" },
          { text: "2️⃣ 自动扫描仓库纳管", callback_data: "wiz:scan" },
        ],
        [
          { text: "🤖 配置 AI 大模型 Key", callback_data: "wiz:ai_menu" },
          { text: "🌍 切换默认时区", callback_data: "wiz:tz_menu" },
        ],
        [
          { text: "⏰ 设置 PAT 到期提醒", callback_data: "wiz:set_expiry" },
          { text: "🛡️ 60天保活巡检", callback_data: "act:keepalive" },
        ],
        [
          { text: "📤 导出 JSON 备份", callback_data: "wiz:export" },
          { text: "📥 粘贴 JSON 导入", callback_data: "wiz:import" },
        ],
        [{ text: "⬅️ 返回控制中心", callback_data: "panel:home" }],
      ],
    },
  };
}

async function saveTelegramAiPlan(env: AppEnv, chatId: string, plan: AiConfigPlan): Promise<void> {
  if (!plan.planId || plan.actions.length === 0) return;
  await env.STATE_KV.put(`${AI_PLAN_KV_PREFIX}${plan.planId}`, JSON.stringify({ ...plan, chatId }), { expirationTtl: AI_PLAN_TTL_SECONDS });
}

function escapeAiCardText(value: string, limit: number): string {
  let output = "", consumed = 0;
  for (const character of value) {
    const escaped = escapeHtml(character);
    consumed += character.length;
    if (output.length + escaped.length + (consumed < value.length ? 1 : 0) > limit) return `${output}…`;
    output += escaped;
  }
  return output;
}

function aiPlanActionRow(act: AiConfigPlan["actions"][number], nameLimit: number) {
  const id = act.type === "upsert_job" ? act.job.id : act.jobId;
  const name = (act.type === "upsert_job" ? act.job.name : act.jobName)?.replace(/\s+/g, " ").trim();
  const target = `<b>${escapeAiCardText(name || id, nameLimit)}</b> [${escapeHtml(id)}]`;
  if (act.type === "upsert_job") {
    const j = act.job;
    const details = [`   └ ${j.repo} · ${j.workflow} · ${j.cron}`];
    const acceptedName = j.name?.trim();
    if (acceptedName) details.push(`   name=${acceptedName}`);
    for (const key of ["ref", "timezone", "maxRetries", "timeoutMinutes", "enabled", "keepAlive", "inputs", "extractRegex"] as const) {
      const value = j[key];
      if (value !== undefined) details.push(`   ${key}=${key === "inputs" ? JSON.stringify(value) : String(value)}`);
    }
    return { heading: `• ➕ 纳管 ${target}`, details };
  }
  if (act.type === "update_cron") {
    return { heading: `• ⏱ 改时 ${target}`, details: [`   └ ${act.oldCron} → ${act.newCron}`] };
  }
  if (act.type === "pause_job") return { heading: `• ⏸️ 暂停定时：${target}`, details: [] };
  if (act.type === "resume_job") return { heading: `• ▶️ 恢复定时：${target}`, details: [] };
  return { heading: `• 🗑️ 移除任务：${target}`, details: [] };
}

function escapeAiDetailChunks(value: string, limit: number): string[] {
  const chunks: string[] = [];
  let chunk = "";
  for (const character of value) {
    const escaped = escapeHtml(character);
    if (chunk.length + escaped.length > limit) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += escaped;
  }
  chunks.push(chunk);
  return chunks;
}

function renderAiPlanCard(plan: AiConfigPlan, requestedPage = 0): {
  html: string;
  markup: TelegramInlineKeyboardMarkup;
  pageCount: number;
} {
  const engineBadge = plan.engine === "llm" ? "🧠 LLM 规划" : "⚡ 内置智能解析";
  const lines = [
    `🤖 <b>AI 配置助手 · ${engineBadge}</b>`,
    `📌 <b>识别结果</b>：${escapeAiCardText(plan.summary, 250)}`,
  ];
  const pid = plan.planId || "";
  const cancel = { text: "❌ 放弃修改", callback_data: `ai:cancel:${pid}` };
  const confirm = { text: "✅ 确认应用变更", callback_data: `ai:apply:${pid}` };
  const keyboard: TelegramInlineKeyboardButton[][] = [];
  let pageCount = 1;

  if (plan.actions.length) {
    lines.push("", `📝 <b>待确认变更（共 ${plan.actions.length} 项）：</b>`);
    const budget = TELEGRAM_MAX_CHUNK_CHARS - lines.join("\n").length - 1;
    const renderRows = (limit: number) => plan.actions.map((act) => {
      const row = aiPlanActionRow(act, limit);
      return [row.heading, ...row.details.map(escapeHtml)].join("\n");
    }).join("\n");
    const full = renderRows(72);
    const compact = full.length > budget ? renderRows(1) : full;
    if (compact.length <= budget) {
      const nameLimit = Math.min(72, 1 + Math.floor((budget - compact.length) / plan.actions.length));
      lines.push(full.length <= budget ? full : renderRows(nameLimit));
      keyboard.push([confirm, cancel]);
    } else {
      const pageBudget = budget - 40;
      const pages: string[] = [];
      let page = "";
      const append = (segment: string) => {
        if (page && page.length + 1 + segment.length > pageBudget) {
          pages.push(page);
          page = "";
        }
        page = page ? `${page}\n${segment}` : segment;
      };

      for (const act of plan.actions) {
        let row = aiPlanActionRow(act, 72);
        if (row.heading.length > pageBudget) row = aiPlanActionRow(act, 1);
        if (row.heading.length > pageBudget) {
          lines.push("⚠️ 任务 ID 超出 Telegram 单页容量，请在网页控制台预览并确认。");
          return { html: lines.join("\n"), markup: { inline_keyboard: [[cancel]] }, pageCount: 1 };
        }
        const segments = [row.heading, ...row.details.flatMap((detail) => escapeAiDetailChunks(detail, pageBudget))];
        const whole = segments.join("\n");
        if (whole.length <= pageBudget) append(whole);
        else {
          if (page) { pages.push(page); page = ""; }
          segments.forEach(append);
        }
      }
      if (page) pages.push(page);
      pageCount = pages.length;
      const index = requestedPage < pageCount ? requestedPage : 0;
      lines.push(`第 ${index + 1}/${pageCount} 页`, pages[index]!);
      const nav: TelegramInlineKeyboardButton[] = [];
      if (index > 0) nav.push({ text: "⬅️ 上一页", callback_data: `ai:page:${pid}:${index - 1}` });
      if (index + 1 < pageCount) nav.push({ text: "下一页 ➡️", callback_data: `ai:page:${pid}:${index + 1}` });
      if (nav.length) keyboard.push(nav);
      keyboard.push(index + 1 === pageCount ? [confirm, cancel] : [cancel]);
    }
  } else {
    keyboard.push([{ text: "🎛️ 返回控制中心", callback_data: "panel:home" }]);
  }

  if (plan.adviceHtml) {
    const rem = TELEGRAM_MAX_CHUNK_CHARS - lines.join("\n").length - 2;
    if (rem > 20 && plan.engine === "llm") {
      if (/[<>]/.test(plan.adviceHtml)) {
        lines.push("", escapeAiCardText(plan.adviceHtml, rem));
      } else if (plan.adviceHtml.length <= rem) {
        lines.push("", plan.adviceHtml);
      } else {
        let cut = Math.max(0, rem - 1);
        const lastAmp = plan.adviceHtml.lastIndexOf("&", cut - 1);
        if (lastAmp >= 0 && plan.adviceHtml.indexOf(";", lastAmp) >= cut) cut = lastAmp;
        lines.push("", `${plan.adviceHtml.slice(0, cut)}…`);
      }
    } else if (rem > 20 && plan.adviceHtml.length <= rem) {
      lines.push("", plan.adviceHtml);
    }
  }

  return { html: lines.join("\n"), markup: { inline_keyboard: keyboard }, pageCount };
}

async function renderHomeDashboardHtml(
  env: AppEnv,
  nowMs = Date.now(),
): Promise<{ html: string; config: HubConfig }> {
  const config = await loadHubConfig(env);
  const state = await loadHubState(env);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const pausedSet = new Set(state.pausedJobs);
  const runningIds = new Set<string>();

  for (const batch of state.activeBatches) {
    for (const item of batch.items) {
      if (item.status === "dispatched" || item.status === "running") {
        runningIds.add(item.jobId);
      }
    }
  }

  let okCount = 0;
  let runningCount = 0;
  let pausedCount = 0;
  let failCount = 0;

  const itemLines: string[] = [];
  for (const job of config.jobs) {
    const isPaused = !job.enabled || pausedSet.has(job.id);
    const isRunning = runningIds.has(job.id);
    const latest = state.latestRuns[job.id];

    let icon = "⚪";
    let statusLabel = "待首次运行";
    if (isRunning) {
      icon = "⏳";
      statusLabel = "正在云端执行...";
      runningCount += 1;
    } else if (isPaused) {
      icon = "⏸️";
      statusLabel = "已暂停定时";
      pausedCount += 1;
    } else if (latest) {
      const finishedMs = Date.parse(latest.finishedAt);
      const timeStr = Number.isFinite(finishedMs)
        ? formatLocalDateTime(finishedMs, defaultTz).slice(5)
        : "未知时间";
      if (latest.status === "completed" && latest.conclusion === "success") {
        icon = "✅";
        statusLabel = `${timeStr} (${formatDurationSeconds(latest.durationSeconds)})`;
        okCount += 1;
      } else {
        icon = "❌";
        statusLabel = `${timeStr} (${latest.conclusion || latest.status})`;
        failCount += 1;
      }
    }

    const safeLatestUrl = sanitizeHttpsUrl(latest?.htmlUrl);
    const titleHtml = safeLatestUrl
      ? `<a href="${escapeHtml(safeLatestUrl)}"><b>${escapeHtml(job.name)}</b></a>`
      : `<b>${escapeHtml(job.name)}</b>`;

    itemLines.push(
      `${icon} ${titleHtml} <code>[${escapeHtml(job.id)}]</code> · <code>${escapeHtml(job.cron)}</code> · ${escapeHtml(statusLabel)}`,
    );
  }

  const patTip = !env.GITHUB_PAT
    ? `\n⚠️ <b>尚未绑定 GitHub PAT</b>：请点击下方「🧭 配置向导 / 扫库」一步完成初始化！`
    : "";

  const lines = [
    `🎛️ <b>action-cron-hub 控制中心</b>`,
    `🕒 <code>${formatLocalDateTime(nowMs, defaultTz)} (${escapeHtml(defaultTz)})</code>`,
    `📈 正常 <b>${okCount}</b>  |  ⏳ 运行 <b>${runningCount}</b>  |  ⏸️ 暂停 <b>${pausedCount}</b>  |  ❌ 异常 <b>${failCount}</b>`,
    patTip,
    ...(itemLines.length > 0
      ? ["", ...itemLines]
      : ["", "ℹ️ 暂无托管任务，点下方「🧭 配置向导 / 扫库」自动导入你的仓库！"]),
    "",
    `💬 <i>提示：直接发送自然语言（如「把小米改到早上9点」）即可唤起 AI 改配置！</i>`,
  ].filter((l) => l !== "");

  return { html: lines.join("\n"), config };
}

function computeItemDurationSeconds(item: JobRunTracker): number | undefined {
  const start = item.startedAt ? Date.parse(item.startedAt) : Date.parse(item.dispatchedAt);
  const end = item.completedAt ? Date.parse(item.completedAt) : NaN;
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    return (end - start) / 1000;
  }
  return undefined;
}

function buildPatExpiryBanner(patExpiresAt: string | undefined, nowMs: number): string {
  const trimmed = patExpiresAt?.trim();
  if (!trimmed) return "";

  const expiryMs = Date.parse(trimmed);
  if (!Number.isFinite(expiryMs)) return "";

  const daysLeft = Math.ceil((expiryMs - nowMs) / 86_400_000);
  if (daysLeft < 0) {
    return `\n🚨 <b>GitHub PAT 已过期 ${Math.abs(daysLeft)} 天（${escapeHtml(trimmed)}），请发送 /setup 更换！</b>`;
  }
  if (daysLeft <= 14) {
    return `\n⏰ <b>提醒：GitHub PAT 将在 ${daysLeft} 天后（${escapeHtml(trimmed)}）到期，请提前续期。</b>`;
  }
  return "";
}

function describeFailureReason(item: JobRunTracker): string {
  if (item.status === "dispatch_failed") return "触发请求失败";
  if (item.status === "missed") return "漏跑未响应";
  if (item.status === "timed_out") return "运行超时";
  if (item.conclusion === "cancelled") return "已被取消";
  if (item.conclusion === "timed_out") return "Action 超时";
  if (item.status === "running") return "仍在运行中";
  return "执行失败";
}

export function formatBatchDigestHtml(
  batch: ActiveBatch,
  config: HubConfig,
  env: AppEnv,
  nowMs = Date.now(),
): string {
  const succeeded = batch.items.filter(
    (i) => i.status === "completed" && i.conclusion === "success",
  );
  const failed = batch.items.filter(
    (i) => !(i.status === "completed" && i.conclusion === "success"),
  );

  const batchCreatedMs = Date.parse(batch.createdAt);
  const batchSpanSec = Number.isFinite(batchCreatedMs)
    ? Math.max(0, (nowMs - batchCreatedMs) / 1000)
    : 0;
  const title = config.title || "📋 GitHub Actions 定时任务战报";
  const headerIcon = failed.length === 0 ? "✅" : "⚠️";

  const lines: string[] = [
    `${headerIcon} <b>${escapeHtml(title)}</b>`,
    `🕒 批次：<code>${escapeHtml(batch.label)}</code>`,
    `📊 汇总：成功 <b>${succeeded.length}</b> / 共 <b>${batch.items.length}</b> 项${batchSpanSec >= 1 ? `（总历时 ${formatDurationSeconds(batchSpanSec)}）` : ""}`,
  ];

  if (failed.length > 0) {
    lines.push("", `❌ <b>异常或未完成（${failed.length}）</b>`);
    for (const item of failed) {
      const retryBadge = item.retryCount > 0 ? ` · 已重试 ${item.retryCount} 次` : "";
      const safeItemUrl = sanitizeHttpsUrl(item.htmlUrl);
      const nameHtml = safeItemUrl
        ? `<a href="${escapeHtml(safeItemUrl)}"><b>${escapeHtml(item.jobName)}</b></a>`
        : `<b>${escapeHtml(item.jobName)}</b>`;
      lines.push(`• ❌ ${nameHtml} — <code>${describeFailureReason(item)}${retryBadge}</code>`);

      const detail = (item.logSummary || item.errorDetail || "").trim();
      if (detail) {
        lines.push(buildSafePreBlock(detail, 400));
      }
    }
  }

  if (succeeded.length > 0) {
    lines.push("", `✅ <b>成功任务（${succeeded.length}）</b>`);
    for (const item of succeeded) {
      const dur = formatDurationSeconds(computeItemDurationSeconds(item));
      const badges: string[] = [dur];
      if (item.retryCount > 0) badges.push("重试恢复");
      if (item.redeliverCount > 0) badges.push("漏跑补发");

      const safeItemUrl = sanitizeHttpsUrl(item.htmlUrl);
      const nameHtml = safeItemUrl
        ? `<a href="${escapeHtml(safeItemUrl)}"><b>${escapeHtml(item.jobName)}</b></a>`
        : `<b>${escapeHtml(item.jobName)}</b>`;
      lines.push(`• ✅ ${nameHtml} <code>(${badges.join(" · ")})</code>`);

      if (item.logSummary) {
        const summaryLines = item.logSummary
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-4);
        for (const sLine of summaryLines) {
          lines.push(`   <code>${escapeHtml(sLine.slice(0, 110))}</code>`);
        }
      }
    }
  }

  const patBanner = buildPatExpiryBanner(env.PAT_EXPIRES_AT, nowMs);
  if (patBanner) {
    lines.push(patBanner);
  }

  return lines.join("\n");
}

function parseKeyValueArgs(tokens: string[]): Record<string, string> {
  const inputs: Record<string, string> = {};
  for (const token of tokens) {
    const eqIdx = token.indexOf("=");
    if (eqIdx > 0) {
      const k = token.slice(0, eqIdx).trim();
      const v = token.slice(eqIdx + 1).trim();
      if (k) {
        inputs[k] = v;
      }
    }
  }
  return inputs;
}

async function renderJobLogCard(params: {
  env: AppEnv;
  job: JobConfig;
  maxLines: number;
  defaultTz: string;
}): Promise<{ html: string; markup: TelegramInlineKeyboardMarkup }> {
  const actionRow = [
    buildSafeCallbackButton("🔄 刷新日志", `log:${params.job.id}`),
    buildSafeCallbackButton("🚀 立即重跑此项", `run:${params.job.id}`),
  ].filter((btn): btn is TelegramInlineKeyboardButton => btn !== null);
  const markup: TelegramInlineKeyboardMarkup = {
    inline_keyboard: [
      ...(actionRow.length > 0 ? [actionRow] : []),
      [
        { text: "📜 返回日志列表", callback_data: "menu:logs" },
        { text: "⬅️ 主面板", callback_data: "panel:home" },
      ],
    ],
  };

  if (!params.env.GITHUB_PAT) {
    return { html: `❌ 未配置 <code>GITHUB_PAT</code>，请发送 /setup 一步绑定。`, markup };
  }

  const latestRun = await getLatestWorkflowRun({
    pat: params.env.GITHUB_PAT,
    repo: params.job.repo,
    workflow: params.job.workflow,
  });

  if (!latestRun) {
    return {
      html: `ℹ️ <b>${escapeHtml(params.job.name)}</b> 暂无 GitHub Actions 运行记录。`,
      markup,
    };
  }

  const logTail = await fetchRunLogTail({
    pat: params.env.GITHUB_PAT,
    repo: params.job.repo,
    runId: latestRun.id,
    runAttempt: getRunAttempt(latestRun),
    maxLines: params.maxLines,
    forDigest: false,
  });

  const statusBadge =
    latestRun.status === "completed"
      ? latestRun.conclusion === "success"
        ? "✅ success"
        : `❌ ${latestRun.conclusion ?? "failed"}`
      : `⏳ ${latestRun.status}`;

  const createdMs = Date.parse(latestRun.created_at);
  const timeStr = Number.isFinite(createdMs)
    ? formatLocalDateTime(createdMs, params.defaultTz)
    : "未知时间";
  const bodyText = logTail || "（暂无可提取的标准输出日志，可能仍在排队启动中）";
  const safeRunUrl = sanitizeHttpsUrl(latestRun.html_url);
  const runLinkHtml = safeRunUrl
    ? `<a href="${escapeHtml(safeRunUrl)}">Run #${latestRun.id}</a>`
    : `Run #${latestRun.id}`;

  const html = [
    `📜 <b>${escapeHtml(params.job.name)}</b> 最近运行日志`,
    `🔗 ${runLinkHtml} · <code>${escapeHtml(statusBadge)}</code> · <code>${timeStr}</code>`,
    buildSafePreBlock(bodyText, 2800),
  ].join("\n");

  return { html, markup };
}

function renderCatalogCategoryView(
  catKey: string,
  workerOrigin?: string,
  triggerSecret?: string,
  chatType?: string,
): { html: string; markup: TelegramInlineKeyboardMarkup } {
  const items =
    catKey === "all"
      ? RECOMMENDED_ACTIONS
      : RECOMMENDED_ACTIONS.filter((a) => a.category === catKey);

  const catTabs: TelegramInlineKeyboardButton[] = CATALOG_CATEGORIES.map((c) => ({
    text: c.key === catKey ? `• ${c.label} •` : c.label,
    callback_data: `rec:cat:${c.key}`,
  }));

  const itemButtons: TelegramInlineKeyboardButton[] = items.map((it) => ({
    text: `${it.icon} ${it.name.split("（")[0]}`,
    callback_data: `rec:item:${it.id}`,
  }));

  const lines = [
    `🌟 <b>推荐 Check-in & 自动化 Actions 精选库</b>`,
    `精选活跃高星的 GitHub Actions 项目，全部完美适配本管家「准点触发 + 60天防休眠 + 统一早报汇总」：`,
    "",
    ...items.map(
      (it) =>
        `${it.icon} <b>${escapeHtml(it.name)}</b> (<code>${escapeHtml(it.stars)}</code>)\n   └ ${escapeHtml(it.description.slice(0, 52))}...`,
    ),
    "",
    `👇 <i>点击分类或具体项目查看教程，Fork 后可在「🧭 配置向导 → 自动扫描仓库」里一键勾选接入：</i>`,
  ];

  return {
    html: lines.join("\n"),
    markup: {
      inline_keyboard: [
        ...chunkButtons(catTabs, 3),
        ...chunkButtons(itemButtons, 2),
        ...buildWebConsoleRow(workerOrigin, triggerSecret, chatType),
        [{ text: "⬅️ 返回控制中心", callback_data: "panel:home" }],
      ],
    },
  };
}

function renderCatalogItemDetail(
  itemId: string,
  workerOrigin?: string,
  triggerSecret?: string,
  chatType?: string,
): { html: string; markup: TelegramInlineKeyboardMarkup } {
  const item = RECOMMENDED_ACTIONS.find((a) => a.id === itemId) ?? RECOMMENDED_ACTIONS[0]!;
  const secretsText = item.secretsNeeded.map((s) => `<code>${escapeHtml(s)}</code>`).join(", ");
  const safeRepoUrl = sanitizeHttpsUrl(item.repoUrl);

  const lines = [
    `${item.icon} <b>${escapeHtml(item.name)}</b> · <code>${escapeHtml(item.stars)}</code>`,
    `📦 上游仓库：${safeRepoUrl ? `<a href="${escapeHtml(safeRepoUrl)}">${escapeHtml(item.upstreamRepo)}</a>` : escapeHtml(item.upstreamRepo)}`,
    `⏱ 推荐定时：<code>${escapeHtml(item.suggestedCron)}</code> (Asia/Shanghai)`,
    `🔑 所需 Secret：${secretsText}`,
    "",
    `📝 <b>功能简介</b>：${escapeHtml(item.description)}`,
    `💡 <b>接入指南</b>：${escapeHtml(item.setupTip)}`,
    "",
    `⚡ <b>免打字接入法</b>：点下方去 GitHub Fork 并填好 Secret 后，点「🔍 扫描我的仓库一键接入」即可自动识别导入！`,
  ];

  if (item.starterYaml) {
    lines.push("", `📄 <b>极简免写推送 Workflow 模板：</b>`, buildSafePreBlock(item.starterYaml, 1200));
  }

  return {
    html: lines.join("\n"),
    markup: {
      inline_keyboard: [
        ...(safeRepoUrl ? [[{ text: "🔗 1. 打开 GitHub 上游仓库（去 Fork）", url: safeRepoUrl }]] : []),
        [{ text: "🔍 2. 扫描我的 GitHub 仓库一键接入", callback_data: "wiz:scan" }],
        ...buildWebConsoleRow(workerOrigin, triggerSecret, chatType),
        [
          { text: "⬅️ 返回精选列表", callback_data: `rec:cat:${item.category}` },
          { text: "🏠 主面板", callback_data: "panel:home" },
        ],
      ],
    },
  };
}

export async function processTelegramCallback(
  cb: TelegramCallbackQuery,
  env: AppEnv,
  workerOrigin?: string,
  nowMs = Date.now(),
): Promise<void> {
  const data = cb.data ?? "";
  const chatId = cb.message?.chat ? String(cb.message.chat.id) : "";
  const chatType = cb.message?.chat.type;
  const messageId = cb.message?.message_id;
  if (!chatId) return;

  const config = await loadHubConfig(env);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";

  // Navigating away from any input-waiting wizard step immediately clears `session.step`
  // and step-scoped temporary fields while preserving `scanCandidates` and `ai:plan:*`/`ai:done:*`.
  const managesOwnWizardStep =
    data === "wiz:set_pat" ||
    data.startsWith("wiz:aiprov:") ||
    data === "wiz:set_expiry" ||
    data === "wiz:import" ||
    data === "wiz:custom_cron" ||
    data.startsWith("wiz:pick:") ||
    data.startsWith("wiz:addcron:") ||
    data === "wiz:cancel";
  if (!managesOwnWizardStep) {
    await clearWizardInputStepIfActive(env);
  }

  if (data === "panel:home") {
    await answerCallbackToast(env, cb.id);
    const home = await renderHomeDashboardHtml(env, nowMs);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: home.html,
      replyMarkup: buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET, chatType),
    });
    return;
  }

  // ===== WIZARD & ONBOARDING FLOWS (`wiz:*`) =====
  if (data === "wiz:home") {
    await answerCallbackToast(env, cb.id);
    const wiz = await renderSetupWizardHome(env);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: wiz.html,
      replyMarkup: wiz.markup,
    });
    return;
  }

  if (data === "wiz:ai_intro") {
    await answerCallbackToast(env, cb.id);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: [
        `🤖 <b>AI 自然语言配置助手</b>`,
        `无需记任何命令格式，<b>直接在聊天框打字发给我</b>，我会自动生成变更预览供你确认！`,
        "",
        `✨ <b>试试直接发送这些话：</b>`,
        `• <code>把小米商城改到每天早上 9 点 15</code>`,
        `• <code>暂停海底捞和滴滴</code>`,
        `• <code>把 XLHsy/v2ex-checkin 的 checkin.yml 加进来每晚 10 点跑，名字叫 V2EX</code>`,
        `• <code>我想配一个夸克网盘签到怎么弄？</code>`,
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🔑 绑定大模型 Key 增强推理", callback_data: "wiz:ai_menu" },
            { text: "⬅️ 返回控制中心", callback_data: "panel:home" },
          ],
        ],
      },
    });
    return;
  }

  if (data === "wiz:set_pat") {
    if (chatType !== "private") {
      await answerCallbackToast(
        env,
        cb.id,
        "🔒 为防止密钥泄露，请私聊机器人绑定 GitHub PAT",
        true,
      );
      return;
    }
    await answerCallbackToast(env, cb.id);
    const session = await loadWizardSession(env);
    session.step = "awaiting_pat";
    session.expiresAtMs = nowMs + 10 * 60_000;
    session.aiProviderPreset = undefined;
    session.selectedCandidate = undefined;
    await saveWizardSession(env, session);

    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: [
        `🔑 <b>第 1 步：绑定 GitHub Fine-grained PAT</b>`,
        "",
        `1. 点击下方按钮打开 GitHub 创建页面；`,
        `2. <b>Repository access</b> 选 <code>All repositories</code>（或勾选需要调度的仓库）；`,
        `3. <b>Repository permissions</b> 仅需把 <b>Actions</b> 设为 <code>Read and write</code>；`,
        `4. 生成后，<b>直接把 <code>github_pat_...</code> 粘贴发到本聊天框</b>！`,
        "",
        `🛡️ <i>安全保护：我收到后会立即用 AES-256-GCM 加密存入 KV，并<b>自动撤回销毁你发出的明文消息</b>，聊天记录零残留。</i>`,
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: "🔗 打开 GitHub 创建 Fine-grained PAT",
              url: "https://github.com/settings/personal-access-tokens/new",
            },
          ],
          [{ text: "❌ 取消返回", callback_data: "wiz:cancel" }],
        ],
      },
    });
    return;
  }

  if (data === "wiz:scan" || data.startsWith("wiz:scan:")) {
    // Ensure any pending input step (e.g., Cancel from awaiting_custom_cron) is cleared
    // BEFORE any early return or outbound GitHub discovery network call.
    await clearWizardInputStepIfActive(env);
    if (!env.GITHUB_PAT) {
      await answerCallbackToast(env, cb.id, "请先完成第 1 步：绑定 GitHub PAT", true);
      return;
    }
    const parsedPage = data.startsWith("wiz:scan:") ? Number(data.slice(9)) : 1;
    const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? Math.floor(parsedPage) : 1;
    await answerCallbackToast(
      env,
      cb.id,
      page > 1 ? `🔍 正在扫描第 ${page} 页仓库...` : "🔍 正在扫描你 GitHub 账号下的工作流...",
    );
    const managedKeys = new Set<string>();
    for (const j of config.jobs) {
      managedKeys.add(`${j.repo}#${j.workflow}`);
      managedKeys.add(normalizeWorkflowTargetKey(j.repo, j.workflow));
    }
    const scan = await discoverUserWorkflows({
      pat: env.GITHUB_PAT,
      managedKeys,
      page,
      perPage: 12,
    });
    const candidates = scan.candidates;

    const session = await loadWizardSession(env);
    await saveWizardSession(env, {
      ...session,
      scanCandidates: candidates,
      scanPage: scan.page,
      scanHasMore: scan.hasMore,
    });

    const unmanaged = candidates.filter((c) => !c.alreadyManaged);
    const recommendedBatch = unmanaged.filter((c) => !c.likelyCi);
    const batchTargets = recommendedBatch.length > 0 ? recommendedBatch : unmanaged;

    const batchRows: TelegramInlineKeyboardButton[][] =
      batchTargets.length > 0
        ? [
            [
              {
                text: `⚡ 一键全部按 08:30 纳管 (${batchTargets.length}个)`,
                callback_data: "wiz:batchall:30 8 * * *",
              },
            ],
            [
              { text: "🌅 全部按 07:30", callback_data: "wiz:batchall:30 7 * * *" },
              { text: "🌙 全部按 22:00", callback_data: "wiz:batchall:0 22 * * *" },
            ],
          ]
        : [];

    const buttons: TelegramInlineKeyboardButton[] = candidates.slice(0, 12).map((c, idx) => {
      const repoShort = c.repo.split("/")[1] || c.repo;
      return {
        text: `${c.alreadyManaged ? "✅" : c.likelyCi ? "⚙️" : "➕"} ${repoShort} (${c.workflowFile})`,
        callback_data: `wiz:pick:${idx}`,
      };
    });

    const pageRow: TelegramInlineKeyboardButton[] = [];
    if (scan.page > 1) {
      pageRow.push({ text: `⬅️ 上一页 (第 ${scan.page - 1} 页)`, callback_data: `wiz:scan:${scan.page - 1}` });
    }
    if (scan.hasMore && scan.nextPage) {
      pageRow.push({ text: `➡️ 下一页仓库 (第 ${scan.nextPage} 页)`, callback_data: `wiz:scan:${scan.nextPage}` });
    }

    const pageTag = scan.page > 1 || scan.hasMore ? `（第 ${scan.page} 页，扫描 ${scan.scannedRepos} 个仓库）` : "";

    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: [
        `🔍 <b>GitHub 仓库自动扫描结果</b>${pageTag}`,
        `本页发现 <b>${candidates.length}</b> 个 Actions 工作流（<b>${unmanaged.length}</b> 个尚未纳管）：`,
        "",
        batchTargets.length > 0
          ? `🚀 点顶部 <b>「⚡ 一键全部按 08:30 纳管」</b> 可一次导入本页全部 ${batchTargets.length} 个任务（已自动排除 CI/构建脚本）；也可在下方单独点选：`
          : candidates.length > 0
            ? `✅ 本页扫描到的日常任务已全部纳管！你也可以点击下方任意仓库单独修改时间：`
            : scan.page > 1
              ? `ℹ️ 本页仓库未包含 <code>.github/workflows/*.yml</code>，可翻看上一页或下一页。`
              : `ℹ️ 未扫描到包含 <code>.github/workflows/*.yml</code> 的仓库，请确认 PAT 已授权对应仓库。`,
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [
          ...batchRows,
          ...chunkButtons(buttons, 1),
          ...(pageRow.length > 0 ? [pageRow] : []),
          [
            { text: "🔄 重新扫描", callback_data: `wiz:scan:${scan.page}` },
            { text: "⬅️ 返回配置向导", callback_data: "wiz:home" },
          ],
        ],
      },
    });
    return;
  }

  if (data.startsWith("wiz:batchall:")) {
    const cron = data.slice(13).trim();
    try {
      parseCronExpression(cron);
    } catch {
      await answerCallbackToast(env, cb.id, "❌ 无效的 Cron 表达式，请重新选择预设时间", true);
      return;
    }

    const session = await loadWizardSession(env);
    const allCands = (session.scanCandidates ?? []).filter(
      (c) =>
        Boolean(c) &&
        typeof c.repo === "string" &&
        c.repo.trim().length > 0 &&
        typeof c.workflowFile === "string" &&
        c.workflowFile.trim().length > 0,
    );
    const managedKeys = new Set(config.jobs.map((j) => normalizeWorkflowTargetKey(j.repo, j.workflow)));
    const seenCandidateKeys = new Set<string>();
    const dedupedUnmanaged = allCands.filter((c) => {
      const key = normalizeWorkflowTargetKey(c.repo, c.workflowFile);
      if (c.alreadyManaged || managedKeys.has(key) || seenCandidateKeys.has(key)) {
        return false;
      }
      seenCandidateKeys.add(key);
      return true;
    });
    const recommendedBatch = dedupedUnmanaged.filter((c) => !c.likelyCi);
    const targets = recommendedBatch.length > 0 ? recommendedBatch : dedupedUnmanaged;

    if (targets.length === 0) {
      await clearWizardInputStepIfActive(env);
      await answerCallbackToast(env, cb.id, "没有待批量导入的新仓库，请先点击重新扫描", true);
      return;
    }

    const usedIds = new Set(config.jobs.map((j) => j.id));
    const jobsToUpsert = targets.map((cand) => buildJobFromCandidate(cand, cron, usedIds));
    let upsertRes: Awaited<ReturnType<typeof upsertManagedJobs>>;
    try {
      upsertRes = await upsertManagedJobs(env, jobsToUpsert);
    } catch (err) {
      await answerCallbackToast(
        env,
        cb.id,
        `❌ 批量纳管失败：${err instanceof Error ? err.message : String(err)}`,
        true,
      );
      return;
    }
    const nextCfg = upsertRes.config;

    const importedKeys = new Set(targets.map((c) => normalizeWorkflowTargetKey(c.repo, c.workflowFile)));
    const currentSession = await loadWizardSession(env);
    let scanChanged = false;
    const scanCandidates = currentSession.scanCandidates?.map((c) => {
      if (!c || c.alreadyManaged || typeof c.repo !== "string" || typeof c.workflowFile !== "string" ||
          !importedKeys.has(normalizeWorkflowTargetKey(c.repo, c.workflowFile))) return c;
      scanChanged = true;
      return { ...c, alreadyManaged: true };
    });
    if (scanChanged) await saveWizardSession(env, { ...currentSession, scanCandidates });

    await answerCallbackToast(env, cb.id, `🎉 已一键纳管 ${upsertRes.results.length} 个仓库！`);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: [
        `🎉 <b>批量纳管完成！一次导入 ${upsertRes.results.length} 个工作流</b>`,
        `⏱ 统一调度时间：<code>${escapeHtml(cron)}</code> (${escapeHtml(defaultTz)})`,
        "",
        ...upsertRes.results.map(
          ({ job }) =>
            `• ✅ <b>${escapeHtml(job.name)}</b> (<code>${escapeHtml(job.id)}</code> · <code>${escapeHtml(job.repo)}</code>)`,
        ),
        "",
        `📦 当前共托管 <b>${nextCfg.jobs.length}</b> 个任务，到点自动准时发车并合并推送早报！`,
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🚀 立即全跑试一下", callback_data: "confirm:runall" },
            { text: "🎛️ 打开控制中心", callback_data: "panel:home" },
          ],
        ],
      },
    });
    return;
  }

  if (data.startsWith("wiz:pick:")) {
    const idx = Number(data.slice(9));
    const session = await loadWizardSession(env);
    const cand = Number.isInteger(idx) && idx >= 0 ? session.scanCandidates?.[idx] : undefined;
    if (!cand) {
      await clearWizardInputStepIfActive(env);
      await answerCallbackToast(env, cb.id, "扫描缓存已过期，请点击重新扫描", true);
      return;
    }
    session.step = undefined;
    session.expiresAtMs = undefined;
    session.aiProviderPreset = undefined;
    session.selectedCandidate = cand;
    await saveWizardSession(env, session);
    await answerCallbackToast(env, cb.id);

    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: [
        `⏰ <b>第 2 步：选择每日定时运行时间</b>`,
        `📦 仓库：<code>${escapeHtml(cand.repo)}</code> ${cand.repoPrivate ? "🔒" : "🌐"}`,
        `📄 工作流：<code>${escapeHtml(cand.workflowFile)}</code> (${escapeHtml(cand.workflowName)})`,
        "",
        `请点击下方常用时间（<code>${escapeHtml(defaultTz)}</code>），一键完成纳管：`,
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🌅 每天 07:30", callback_data: "wiz:addcron:30 7 * * *" },
            { text: "☀️ 每天 08:30 (推荐)", callback_data: "wiz:addcron:30 8 * * *" },
          ],
          [
            { text: "🕙 每天 10:00", callback_data: "wiz:addcron:0 10 * * *" },
            { text: "🕛 每天 12:30", callback_data: "wiz:addcron:30 12 * * *" },
          ],
          [
            { text: "🌙 每晚 22:00", callback_data: "wiz:addcron:0 22 * * *" },
            { text: "✏️ 手动输入时间", callback_data: "wiz:custom_cron" },
          ],
          [{ text: "⬅️ 返回扫描列表", callback_data: "wiz:scan" }],
        ],
      },
    });
    return;
  }

  if (data === "wiz:custom_cron") {
    const session = await loadWizardSession(env);
    session.step = "awaiting_custom_cron";
    session.expiresAtMs = nowMs + 10 * 60_000;
    session.aiProviderPreset = undefined;
    await saveWizardSession(env, session);
    await answerCallbackToast(env, cb.id);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: `✏️ 请直接回复你想要的时间（支持自然语言如 <code>每天早上8点45</code> 或标准 Cron 如 <code>45 8 * * *</code>）：`,
      replyMarkup: {
        inline_keyboard: [[{ text: "❌ 取消", callback_data: "wiz:scan" }]],
      },
    });
    return;
  }

  if (data.startsWith("wiz:addcron:")) {
    const cron = data.slice(12).trim();
    try {
      parseCronExpression(cron);
    } catch {
      await answerCallbackToast(env, cb.id, "❌ 无效的 Cron 表达式，请重新选择", true);
      return;
    }

    const session = await loadWizardSession(env);
    const cand = session.selectedCandidate;
    if (!cand) {
      await clearWizardInputStepIfActive(env);
      await answerCallbackToast(env, cb.id, "请重新选择仓库", true);
      return;
    }

    const repoBase = cand.repo.split("/")[1] || "job";
    const candidateId =
      repoBase
        .toLowerCase()
        .replace(/-(?:daily-)?checkin$/i, "")
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 20) || "job";

    const displayName =
      cand.workflowName && !cand.workflowName.endsWith(".yml") && !cand.workflowName.endsWith(".yaml")
        ? cand.workflowName
        : repoBase;

    let upsertRes: Awaited<ReturnType<typeof upsertManagedJobs>>;
    try {
      upsertRes = await upsertManagedJobs(env, [
        {
          id: candidateId,
          name: displayName,
          repo: cand.repo,
          workflow: cand.workflowFile,
          ref: cand.defaultBranch || "main",
          cron,
          keepAlive: true,
          maxRetries: 1,
        },
      ]);
    } catch (err) {
      await answerCallbackToast(
        env,
        cb.id,
        `❌ 纳管失败：${err instanceof Error ? err.message : String(err)}`,
        true,
      );
      return;
    }

    const finalId = upsertRes.finalId ?? candidateId;
    const persistedName = upsertRes.results[0]?.job.name ?? displayName;
    const targetKey = normalizeWorkflowTargetKey(cand.repo, cand.workflowFile);
    session.step = undefined;
    session.expiresAtMs = undefined;
    session.aiProviderPreset = undefined;
    session.selectedCandidate = undefined;
    if (session.scanCandidates) {
      session.scanCandidates = session.scanCandidates.map((c) =>
        normalizeWorkflowTargetKey(c.repo, c.workflowFile) === targetKey
          ? { ...c, alreadyManaged: true }
          : c,
      );
    }
    await saveWizardSession(env, session);

    const runNowBtn = buildSafeCallbackButton("⚡ 立即试跑一次", `run:${finalId}`);
    await answerCallbackToast(env, cb.id, `✅ 已成功纳管 ${persistedName}！`);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: [
        `🎉 <b>纳管成功！</b>`,
        `• 名称：<b>${escapeHtml(persistedName)}</b> (<code>${escapeHtml(finalId)}</code>)`,
        `• 仓库：<code>${escapeHtml(cand.repo)}</code>`,
        `• 定时：<code>${escapeHtml(cron)}</code> (${escapeHtml(defaultTz)})`,
        "",
        `管家将在到点时准时触发它，并在跑完后汇入每日早报！`,
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [
            ...(runNowBtn ? [runNowBtn] : []),
            { text: "➕ 继续添加其他仓库", callback_data: "wiz:scan" },
          ],
          [{ text: "🎛️ 打开控制中心", callback_data: "panel:home" }],
        ],
      },
    });
    return;
  }

  if (data === "wiz:ai_menu") {
    await answerCallbackToast(env, cb.id);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: [
        `🤖 <b>选择 AI 大模型服务商（可选增强）</b>`,
        `本管家已内置免费的中文自然语言解析器；如果你希望解锁更自由的复杂多步配置推理，可选择服务商并发送 API Key（自动 AES-256-GCM 加密并撤回消息）：`,
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🐋 DeepSeek", callback_data: "wiz:aiprov:deepseek" },
            { text: "✨ Google Gemini", callback_data: "wiz:aiprov:gemini" },
          ],
          [
            { text: "🟢 OpenAI", callback_data: "wiz:aiprov:openai" },
            { text: "⚡ SiliconFlow", callback_data: "wiz:aiprov:siliconflow" },
          ],
          [{ text: "⬅️ 返回配置向导", callback_data: "wiz:home" }],
        ],
      },
    });
    return;
  }

  if (data.startsWith("wiz:aiprov:")) {
    if (chatType !== "private") {
      await answerCallbackToast(
        env,
        cb.id,
        "🔒 为防止密钥泄露，请私聊机器人绑定 AI API Key",
        true,
      );
      return;
    }
    const key = data.slice(11);
    const preset = AI_PROVIDER_PRESETS[key] ?? AI_PROVIDER_PRESETS.deepseek!;
    const session = await loadWizardSession(env);
    session.step = "awaiting_ai_key";
    session.aiProviderPreset = preset;
    session.expiresAtMs = nowMs + 10 * 60_000;
    session.selectedCandidate = undefined;
    await saveWizardSession(env, session);
    await answerCallbackToast(env, cb.id);

    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: [
        `🔑 <b>绑定 ${escapeHtml(preset.name)} API Key</b>`,
        `默认接口：<code>${escapeHtml(preset.baseUrl)}</code>`,
        `默认模型：<code>${escapeHtml(preset.model)}</code>`,
        "",
        `请直接将 API Key 粘贴发送到聊天框（收到后将自动加密保存并立即撤回你的消息）：`,
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [[{ text: "❌ 取消", callback_data: "wiz:cancel" }]],
      },
    });
    return;
  }

  if (data === "wiz:tz_menu") {
    await answerCallbackToast(env, cb.id);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: `🌍 <b>选择默认时区</b>\n所有未单独指定时区的 Cron 任务都会按该时区准点触发：`,
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🇨🇳 Asia/Shanghai (北京)", callback_data: "wiz:settz:Asia/Shanghai" },
            { text: "🇯🇵 Asia/Tokyo (东京)", callback_data: "wiz:settz:Asia/Tokyo" },
          ],
          [
            { text: "🌐 UTC (世界标准时)", callback_data: "wiz:settz:UTC" },
            { text: "🇺🇸 America/Los_Angeles", callback_data: "wiz:settz:America/Los_Angeles" },
          ],
          [{ text: "⬅️ 返回配置向导", callback_data: "wiz:home" }],
        ],
      },
    });
    return;
  }

  if (data.startsWith("wiz:settz:")) {
    const nextTz = data.slice(10).trim();
    if (!nextTz) {
      await answerCallbackToast(env, cb.id, "❌ 无效的时区", true);
      return;
    }
    let updatedCfg: HubConfig;
    try {
      validateTimeZone(nextTz);
      updatedCfg = normalizeAndValidateConfig(
        { ...config, timezone: nextTz },
        nextTz,
        false,
      );
    } catch {
      await answerCallbackToast(env, cb.id, `❌ 无效的 IANA 时区：${nextTz}`, true);
      return;
    }

    await clearWizardInputStepIfActive(env);
    const dyn = await loadDynamicSettingsRaw(env);
    const nextDyn = await applyPendingLegacyMigration(env, dyn);
    nextDyn.defaultTimezone = nextTz;
    await saveDynamicSettings(env, nextDyn);
    await env.STATE_KV.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(updatedCfg, null, 2));

    await answerCallbackToast(env, cb.id, `🌍 默认时区已切换为 ${nextTz}`);
    const wiz = await renderSetupWizardHome({ ...env, DEFAULT_TIMEZONE: nextTz });
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: wiz.html,
      replyMarkup: wiz.markup,
    });
    return;
  }

  if (data === "wiz:set_expiry") {
    const session = await loadWizardSession(env);
    session.step = "awaiting_expiry";
    session.expiresAtMs = nowMs + 10 * 60_000;
    session.aiProviderPreset = undefined;
    session.selectedCandidate = undefined;
    await saveWizardSession(env, session);
    await answerCallbackToast(env, cb.id);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: `⏰ <b>设置 GitHub PAT 到期提醒日期</b>\n请直接回复日期（格式 <code>YYYY-MM-DD</code>，例如 <code>2027-03-01</code>；回复 <code>clear</code> 关闭提醒）。到期前 14 天起早报底部会自动预警！`,
      replyMarkup: {
        inline_keyboard: [[{ text: "❌ 取消", callback_data: "wiz:cancel" }]],
      },
    });
    return;
  }

  if (data === "wiz:export") {
    await answerCallbackToast(env, cb.id, "📤 已生成配置 JSON");
    const jsonStr = JSON.stringify(config, null, 2);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: [
        `📤 <b>当前完整任务配置备份（JSON）</b>`,
        `可复制保存备份，或修改后通过「📥 粘贴 JSON 导入」一键恢复：`,
        buildSafePreBlock(jsonStr, 3000),
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [[{ text: "⬅️ 返回配置向导", callback_data: "wiz:home" }]],
      },
    });
    return;
  }

  if (data === "wiz:import") {
    const session = await loadWizardSession(env);
    session.step = "awaiting_import_json";
    session.expiresAtMs = nowMs + 10 * 60_000;
    session.aiProviderPreset = undefined;
    session.selectedCandidate = undefined;
    await saveWizardSession(env, session);
    await answerCallbackToast(env, cb.id);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: `📥 <b>手动导入 JSON 配置</b>\n请直接粘贴完整的 <code>jobs.config.json</code> 内容发送到聊天框，管家会自动校验 Cron 与仓库格式并实时生效：`,
      replyMarkup: {
        inline_keyboard: [[{ text: "❌ 取消", callback_data: "wiz:cancel" }]],
      },
    });
    return;
  }

  if (data === "wiz:cancel") {
    const session = await loadWizardSession(env);
    session.step = undefined;
    session.expiresAtMs = undefined;
    session.aiProviderPreset = undefined;
    session.selectedCandidate = undefined;
    await saveWizardSession(env, session);
    await answerCallbackToast(env, cb.id, "已取消");
    const wiz = await renderSetupWizardHome(env);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: wiz.html,
      replyMarkup: wiz.markup,
    });
    return;
  }

  // ===== AI PLAN CONFIRMATION (`ai:*`) =====
  if (data.startsWith("ai:page:")) {
    const match = /^ai:page:([A-Za-z0-9_-]{8,64}):(\d{1,9})$/.exec(data);
    if (!match) { await answerCallbackToast(env, cb.id, "无效的方案页码", true); return; }
    const pid = match[1]!, page = Number(match[2]);
    const done = await env.STATE_KV.get<{ status?: string }>(`${AI_DONE_KV_PREFIX}${pid}`, "json");
    const plan = await env.STATE_KV.get<AiConfigPlan & { chatId?: string }>(`${AI_PLAN_KV_PREFIX}${pid}`, "json");
    if (done?.status || !plan || plan.planId !== pid || !plan.actions.length ||
        (plan.chatId && plan.chatId !== chatId) || nowMs - plan.createdAtMs > AI_PLAN_TTL_SECONDS * 1000) {
      await answerCallbackToast(env, cb.id, "该变更方案已结束或过期，请重新发送指令", true);
      return;
    }
    const card = renderAiPlanCard(plan, page);
    if (page >= card.pageCount) { await answerCallbackToast(env, cb.id, "无效的方案页码", true); return; }
    await answerCallbackToast(env, cb.id);
    await editOrSendTelegramPanel({ env, chatId, messageId, html: card.html, replyMarkup: card.markup });
    return;
  }
  if (data === "ai:apply" || data === "ai:cancel") { await answerCallbackToast(env, cb.id, "旧版按钮已失效，请重新发送指令", true); return; }
  if (data.startsWith("ai:apply:")) {
    const pid = data.slice(9).trim();
    const done = pid ? await env.STATE_KV.get<{ status?: string }>(`${AI_DONE_KV_PREFIX}${pid}`, "json") : null;
    if (done?.status === "cancelled" || done?.status === "rejected") { await answerCallbackToast(env, cb.id, "该变更方案已放弃或已失效，请重新发送指令", true); return; }
    let applied: { appliedCount: number; alreadyApplied: boolean } = { appliedCount: 0, alreadyApplied: done?.status === "applied" };
    if (!applied.alreadyApplied) {
      const plan = pid ? await env.STATE_KV.get<AiConfigPlan & { chatId?: string }>(`${AI_PLAN_KV_PREFIX}${pid}`, "json") : null;
      if (!plan || plan.planId !== pid || plan.actions.length === 0 || (plan.chatId && plan.chatId !== chatId)) {
        await answerCallbackToast(env, cb.id, "该变更方案已过期或不存在，请重新发送指令", true);
        return;
      }
      try {
        applied = await applyAiConfigPlan(env, plan);
      } catch (err) {
        if (err instanceof AiPlanConflictError || err instanceof AiPlanValidationError) {
          await env.STATE_KV.put(`${AI_DONE_KV_PREFIX}${pid}`, JSON.stringify({ status: "rejected", atMs: nowMs }), { expirationTtl: AI_DONE_TTL_SECONDS });
          await answerCallbackToast(env, cb.id, `⚠️ ${err.message}`, true);
          await editOrSendTelegramPanel({ env, chatId, messageId, html: `⚠️ <b>方案未能应用</b>\n原因：<code>${escapeHtml(err.message)}</code>`, replyMarkup: { inline_keyboard: [[{ text: "🎛️ 返回控制中心", callback_data: "panel:home" }]] } });
        } else await answerCallbackToast(env, cb.id, "❌ 应用失败，请稍后重试", true);
        return;
      }
    }
    if (applied.alreadyApplied) {
      await answerCallbackToast(env, cb.id, "✅ 该配置变更此前已生效");
      const home = await renderHomeDashboardHtml(env, nowMs);
      await editOrSendTelegramPanel({ env, chatId, messageId, html: `✅ <b>该配置变更此前已生效</b>\n\n${home.html}`, replyMarkup: buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET, chatType) });
      return;
    }
    await answerCallbackToast(env, cb.id, `✅ 已应用 ${applied.appliedCount} 项配置变更！`);

    const home = await renderHomeDashboardHtml(env, nowMs);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: `✅ <b>AI 配置已生效（共更新 ${applied.appliedCount} 项）</b>\n\n${home.html}`,
      replyMarkup: buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET, chatType),
    });
    return;
  }

  if (data.startsWith("ai:cancel:")) {
    const pid = data.slice(10).trim();
    const done = pid ? await env.STATE_KV.get<{ status?: string }>(`${AI_DONE_KV_PREFIX}${pid}`, "json") : null;
    if (done?.status === "applied") { await answerCallbackToast(env, cb.id, "该变更方案已生效，无法放弃", true); return; }
    if (done?.status === "cancelled" || done?.status === "rejected") { await answerCallbackToast(env, cb.id, "该变更方案此前已放弃或失效"); return; }
    const plan = pid ? await env.STATE_KV.get<AiConfigPlan & { chatId?: string }>(`${AI_PLAN_KV_PREFIX}${pid}`, "json") : null;
    if (!plan || plan.planId !== pid || (plan.chatId && plan.chatId !== chatId)) { await answerCallbackToast(env, cb.id, "该变更方案已过期或不存在", true); return; }
    await env.STATE_KV.put(`${AI_DONE_KV_PREFIX}${pid}`, JSON.stringify({ status: "cancelled", atMs: nowMs }), { expirationTtl: AI_DONE_TTL_SECONDS });
    await answerCallbackToast(env, cb.id, "已放弃本次变更");
    const home = await renderHomeDashboardHtml(env, nowMs);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: home.html,
      replyMarkup: buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET, chatType),
    });
    return;
  }

  // ===== STANDARD DASHBOARD ACTIONS =====
  if (data === "panel:sync") {
    const syncRes = await syncActiveBatchesNow(env, nowMs);
    await answerCallbackToast(
      env,
      cb.id,
      syncRes.completedBatches > 0
        ? `✅ 已同步并推送 ${syncRes.completedBatches} 份战报`
        : "✅ 状态已实时同步",
    );
    const home = await renderHomeDashboardHtml(env, nowMs);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: home.html,
      replyMarkup: buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET, chatType),
    });
    return;
  }

  if (data === "panel:digest" || data === "panel:digest:force") {
    await answerCallbackToast(env, cb.id, "⏳ 正在汇总各仓库最新结果...");
    const digestHtml = await generateLiveDigestHtml(
      env,
      nowMs,
      data === "panel:digest:force",
    );
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: digestHtml,
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🔄 强制重抓日志", callback_data: "panel:digest:force" },
            { text: "⬅️ 返回控制中心", callback_data: "panel:home" },
          ],
        ],
      },
    });
    return;
  }

  if (data === "menu:logs") {
    await answerCallbackToast(env, cb.id);
    const state = await loadHubState(env);
    const buttons: TelegramInlineKeyboardButton[] = [];
    let skippedLongIds = 0;
    for (const j of config.jobs) {
      const ok = state.latestRuns[j.id]?.conclusion === "success";
      const btn = buildSafeCallbackButton(`${ok ? "📜" : "🔎"} ${j.name}`, `log:${j.id}`);
      if (btn) buttons.push(btn);
      else skippedLongIds += 1;
    }
    const longIdNote =
      skippedLongIds > 0
        ? `\n\nℹ️ 另有 ${skippedLongIds} 个历史长 ID 任务无法生成快捷按钮，请使用 <code>/logs &lt;任务ID&gt;</code> 或网页控制台查看。`
        : "";
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: `📜 <b>选择要查看末尾日志的任务</b>\n点击任意任务即可直接提取干净运行输出（免打开 GitHub 网页）：${longIdNote}`,
      replyMarkup: {
        inline_keyboard: [
          ...chunkButtons(buttons, 2),
          [{ text: "⬅️ 返回控制中心", callback_data: "panel:home" }],
        ],
      },
    });
    return;
  }

  if (data.startsWith("log:")) {
    const jobId = data.slice(4);
    const job = config.jobs.find((j) => j.id === jobId);
    if (!job) {
      await answerCallbackToast(env, cb.id, "❌ 任务不存在", true);
      return;
    }
    await answerCallbackToast(env, cb.id, `📜 正在拉取 ${job.name} 日志...`);
    const card = await renderJobLogCard({ env, job, maxLines: 22, defaultTz });
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: card.html,
      replyMarkup: card.markup,
    });
    return;
  }

  if (data === "menu:run") {
    await answerCallbackToast(env, cb.id);
    const buttons: TelegramInlineKeyboardButton[] = [];
    let skippedLongIds = 0;
    for (const j of config.jobs.filter((job) => job.enabled !== false)) {
      const btn = buildSafeCallbackButton(`⚡ ${j.name}`, `run:${j.id}`);
      if (btn) buttons.push(btn);
      else skippedLongIds += 1;
    }
    const longIdNote =
      skippedLongIds > 0
        ? `\n\nℹ️ 另有 ${skippedLongIds} 个历史长 ID 任务无法生成快捷按钮，请使用 <code>/run &lt;任务ID&gt;</code> 或网页控制台触发。`
        : "";

    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: `⚡ <b>手动触发任务（workflow_dispatch）</b>\n点击单个任务立即发车，或点击底部一键全跑：${longIdNote}`,
      replyMarkup: {
        inline_keyboard: [
          ...chunkButtons(buttons, 2),
          [{ text: "🚀 一键触发全部启用任务", callback_data: "confirm:runall" }],
          [{ text: "⬅️ 返回控制中心", callback_data: "panel:home" }],
        ],
      },
    });
    return;
  }

  if (data === "confirm:runall") {
    await answerCallbackToast(env, cb.id);
    const count = config.jobs.filter((j) => j.enabled !== false).length;
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: `⚠️ <b>确认立即触发全部 ${count} 个任务吗？</b>\n触发后管家将在后台追踪所有仓库，跑完后自动推送汇总战报。`,
      replyMarkup: {
        inline_keyboard: [
          [
            { text: `✅ 确认触发全部 (${count}项)`, callback_data: "act:runall" },
            { text: "❌ 取消", callback_data: "menu:run" },
          ],
        ],
      },
    });
    return;
  }

  if (data === "act:runall" || data.startsWith("run:")) {
    const isAll = data === "act:runall";
    const jobId = isAll ? "" : data.slice(4);
    const targets = isAll
      ? config.jobs.filter((j) => j.enabled !== false)
      : config.jobs.filter((j) => j.id === jobId);

    if (targets.length === 0) {
      await answerCallbackToast(env, cb.id, "❌ 未找到目标任务", true);
      return;
    }

    const res = await triggerManualBatch({
      env,
      jobs: targets,
      source: "telegram",
      nowMs,
      subrequestLimit: TELEGRAM_MANUAL_TRIGGER_SUBREQUEST_LIMIT,
    });

    if (!res.ok) {
      await answerCallbackToast(env, cb.id, `❌ 触发失败: ${res.error}`, true);
      return;
    }

    const okCount = res.accepted;
    const indeterminateCount = res.indeterminate;
    const failCount = res.failed;
    const unattemptedCount = res.unattempted;
    const names = formatBoundedJobNamesHtml(targets);
    const skippedNotice = res.skippedJobIds.length > 0
      ? `⚠️ 以下任务因配置变更已跳过：${res.skippedJobIds.slice(0, 5)
          .map((id) => `<code>${escapeHtml(id.slice(0, 60))}</code>`).join("、")}${res.skipped > 5 ? " 等" : ""}`
      : "";
    const unattemptedNotice = formatUnattemptedNoticeHtml(res.unattemptedJobIds);
    const breakdown: string[] = [];
    if (indeterminateCount > 0) breakdown.push(`待确认 ${indeterminateCount} 个`);
    if (failCount > 0) breakdown.push(`失败 ${failCount} 个`);
    if (res.skipped > 0) breakdown.push(`配置变更跳过 ${res.skipped} 个`);
    if (unattemptedCount > 0) breakdown.push(`未尝试 ${unattemptedCount} 个`);
    const detailSuffix = breakdown.length > 0 ? `（${breakdown.join("，")}）` : "";

    const allFailed = okCount === 0 && indeterminateCount === 0 && failCount > 0;
    const onlyIndeterminate = okCount === 0 && indeterminateCount > 0;

    await answerCallbackToast(
      env,
      cb.id,
      allFailed
        ? `❌ 触发失败：${failCount}/${targets.length} 个任务下发失败`
        : onlyIndeterminate
          ? `⏳ 待确认 ${indeterminateCount}/${targets.length} 个任务${detailSuffix}`
          : `🚀 已触发 ${okCount}/${targets.length} 个任务${detailSuffix}`,
      allFailed,
    );

    const headline = allFailed
      ? `❌ <b>触发失败：${failCount}/${targets.length} 个任务未能下发</b>${detailSuffix}`
      : onlyIndeterminate
        ? `⏳ <b>触发状态待确认（已确认 0/${targets.length}）</b>${detailSuffix}`
        : `🚀 <b>已成功下发 ${okCount}/${targets.length} 个任务</b>${detailSuffix}`;
    const footer =
      okCount > 0 || indeterminateCount > 0
        ? `⏳ 已下发任务将在 GitHub 云端执行，你可以稍等片刻点击「🔄 刷新同步」立即拉取结果，或等待定时心跳自动发战报。`
        : allFailed
          ? `⚠️ 本次未能受理任何任务，请检查 GitHub PAT 权限或仓库工作流配置后重试。`
          : "";

    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: [
        headline,
        `📦 任务：${names}`,
        ...(skippedNotice ? [skippedNotice] : []),
        ...(unattemptedNotice ? [unattemptedNotice] : []),
        ...(footer ? ["", footer] : []),
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🔄 立即同步结果", callback_data: "panel:sync" },
            { text: "⬅️ 返回控制中心", callback_data: "panel:home" },
          ],
        ],
      },
    });
    return;
  }

  if (data === "menu:toggle" || data.startsWith("tog:")) {
    const state = await loadHubState(env);
    const pausedSet = new Set(state.pausedJobs);
    let toastMsg: string | undefined;

    if (data.startsWith("tog:")) {
      const targetId = data.slice(4);
      const job = config.jobs.find((j) => j.id === targetId);
      if (job) {
        if (pausedSet.has(targetId)) {
          pausedSet.delete(targetId);
          toastMsg = `▶️ 已恢复：${job.name}`;
        } else {
          pausedSet.add(targetId);
          toastMsg = `⏸️ 已暂停：${job.name}`;
        }
        state.pausedJobs = Array.from(pausedSet);
        await saveHubState(env, state, nowMs);
      }
    }

    await answerCallbackToast(env, cb.id, toastMsg);
    const buttons: TelegramInlineKeyboardButton[] = [];
    let skippedLongIds = 0;
    for (const j of config.jobs) {
      const paused = pausedSet.has(j.id);
      const btn = buildSafeCallbackButton(
        `${paused ? "⏸️ 已暂停" : "🟢 启用中"} · ${j.name}`,
        `tog:${j.id}`,
      );
      if (btn) buttons.push(btn);
      else skippedLongIds += 1;
    }
    const longIdNote =
      skippedLongIds > 0
        ? `\n\nℹ️ 另有 ${skippedLongIds} 个历史长 ID 任务无法生成快捷按钮，请使用 <code>/pause &lt;任务ID&gt;</code> / <code>/resume &lt;任务ID&gt;</code> 或网页控制台操作。`
        : "";

    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: `⏸️ <b>定时调度开关管理</b>\n点击任意任务即可在「🟢 启用中」与「⏸️ 已暂停」之间实时切换（秒级写入 KV，无需重部署）：${longIdNote}`,
      replyMarkup: {
        inline_keyboard: [
          ...chunkButtons(buttons, 2),
          [{ text: "⬅️ 返回控制中心", callback_data: "panel:home" }],
        ],
      },
    });
    return;
  }

  if (data === "act:keepalive") {
    await answerCallbackToast(env, cb.id, "🛡️ 正在巡检工作流活跃状态...");
    const sweep = await runKeepAliveSweep(env, config, nowMs);
    const rescuedNames = sweep.rescued.map((r) => `<code>${escapeHtml(r.repo)}</code>`).join(", ");
    const extras: string[] = [];
    if (sweep.failedCount > 0) extras.push(`${sweep.failedCount} 个检查失败`);
    if (sweep.remainingCount > 0) extras.push(`剩余 ${sweep.remainingCount} 个将在后续分批巡检`);
    const extraText = extras.length > 0 ? `\n（${extras.join("；")}）` : "";
    const html =
      sweep.rescued.length > 0
        ? `🛡️ <b>60 天防休眠巡检完成</b>\n本批检查 <b>${sweep.checkedCount}/${sweep.totalTargets}</b> 个工作流，已自动唤醒：${rescuedNames}${extraText}`
        : `🛡️ <b>60 天防休眠巡检完成</b>\n本批检查 <b>${sweep.checkedCount}/${sweep.totalTargets}</b> 个工作流，已检工作流均处于活跃状态${extraText}`;

    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html,
      replyMarkup: {
        inline_keyboard: [[{ text: "⬅️ 返回控制中心", callback_data: "panel:home" }]],
      },
    });
    return;
  }

  if (data.startsWith("rec:cat:")) {
    await answerCallbackToast(env, cb.id);
    const catKey = data.slice(8);
    const view = renderCatalogCategoryView(catKey, workerOrigin, env.TRIGGER_SECRET, chatType);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: view.html,
      replyMarkup: view.markup,
    });
    return;
  }

  if (data.startsWith("rec:item:")) {
    await answerCallbackToast(env, cb.id);
    const itemId = data.slice(9);
    const detail = renderCatalogItemDetail(itemId, workerOrigin, env.TRIGGER_SECRET, chatType);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: detail.html,
      replyMarkup: detail.markup,
    });
    return;
  }

  await answerCallbackToast(env, cb.id);
}

async function handleConversationalInput(params: {
  text: string;
  messageId: number;
  chatId: string;
  chatType?: string;
  env: AppEnv;
  workerOrigin?: string;
}): Promise<void> {
  const { text, messageId, chatId, chatType, env } = params;
  const session = await loadWizardSession(env);

  // 1. Wizard Step: Binding GitHub PAT (strictly private chat only; auto-deletes secret message!)
  if (session.step === "awaiting_pat") {
    const deleted = await deleteTelegramMessage(env, chatId, messageId);
    if (chatType !== "private") {
      await sendTelegramHtml(
        env,
        [
          "🔒 <b>安全限制：禁止在群组或频道中绑定 GitHub PAT！</b>",
          deleted
            ? "已尝试撤回你的原消息，但出于安全考虑仍建议立即吊销刚才暴露的 Token，并在与机器人的<b>私聊窗口</b>中重新绑定。"
            : "⚠️ 机器人未能自动删除该消息，请<b>立即手动删除刚才那条消息</b>并吊销该 Token，随后在私聊窗口中重新绑定。",
        ].join("\n"),
        chatId,
      );
      return;
    }

    const candidatePat = text.trim();
    const check = await verifyGitHubPat(candidatePat);
    if (!check.ok) {
      await sendTelegramHtml(
        env,
        deleted
          ? `❌ <b>GitHub PAT 验证失败</b>（${escapeHtml(check.error || "无效 Token")}）。\n你的原消息已被安全销毁，请核对权限（需勾选 Actions: Read and write）后重新发送：`
          : `❌ <b>GitHub PAT 验证失败</b>（${escapeHtml(check.error || "无效 Token")}）。\n⚠️ 自动删除原消息失败，请手动删除刚才发送的消息，核对权限后重新发送：`,
        chatId,
        { inline_keyboard: [[{ text: "❌ 退出绑定", callback_data: "wiz:cancel" }]] },
      );
      return;
    }

    const dyn = await loadDynamicSettingsRaw(env);
    const nextDyn = await applyPendingLegacyMigration(
      env,
      dyn,
      new Set(["encryptedGithubPat"]),
    );
    try {
      nextDyn.encryptedGithubPat = await encryptSecretValue(env, candidatePat);
    } catch (err) {
      await sendTelegramHtml(
        env,
        `❌ ${escapeHtml(err instanceof Error ? err.message : String(err))}`,
        chatId,
      );
      return;
    }
    nextDyn.githubLogin = check.login;
    nextDyn.initialized = true;
    nextDyn.setupToken = undefined;
    await saveDynamicSettings(env, nextDyn);
    await deleteBootstrapSetupTokenBestEffort(env);

    session.step = undefined;
    session.expiresAtMs = undefined;
    session.aiProviderPreset = undefined;
    session.selectedCandidate = undefined;
    await saveWizardSession(env, session);

    await sendTelegramHtml(
      env,
      deleted
        ? `✅ <b>GitHub PAT 验证并加密保存成功！</b>\n已连接账号：<code>@${escapeHtml(check.login || "github")}</code>（刚才包含密钥的聊天消息已自动销毁）。\n\n下一步可以直接自动扫描你账号下的仓库一键勾选纳管：`
        : `✅ <b>GitHub PAT 验证并加密保存成功！</b>\n已连接账号：<code>@${escapeHtml(check.login || "github")}</code>。\n⚠️ 自动删除原消息失败，请手动删除刚才发送的明文 PAT 消息。\n\n下一步可以直接自动扫描你账号下的仓库一键勾选纳管：`,
      chatId,
      {
        inline_keyboard: [
          [
            { text: "🔍 立即扫描我的 GitHub 仓库", callback_data: "wiz:scan" },
            { text: "🧭 返回向导", callback_data: "wiz:home" },
          ],
        ],
      },
    );
    return;
  }

  // 2. Wizard Step: Binding AI API Key (strictly private chat only; auto-deletes secret message!)
  if (session.step === "awaiting_ai_key") {
    const deleted = await deleteTelegramMessage(env, chatId, messageId);
    if (chatType !== "private") {
      await sendTelegramHtml(
        env,
        [
          "🔒 <b>安全限制：禁止在群组或频道中绑定 AI API Key！</b>",
          deleted
            ? "已尝试撤回你的原消息，但出于安全考虑仍建议立即吊销刚才暴露的密钥，并在与机器人的<b>私聊窗口</b>中重新绑定。"
            : "⚠️ 机器人未能自动删除该消息，请<b>立即手动删除刚才那条消息</b>并吊销该密钥，随后在私聊窗口中重新绑定。",
        ].join("\n"),
        chatId,
      );
      return;
    }

    const apiKey = text.trim();
    const preset = session.aiProviderPreset ?? AI_PROVIDER_PRESETS.deepseek!;
    const dyn = await loadDynamicSettingsRaw(env);
    const nextDyn = await applyPendingLegacyMigration(
      env,
      dyn,
      new Set(["encryptedAiApiKey"]),
    );
    try {
      nextDyn.encryptedAiApiKey = await encryptSecretValue(env, apiKey);
    } catch (err) {
      await sendTelegramHtml(
        env,
        `❌ ${escapeHtml(err instanceof Error ? err.message : String(err))}`,
        chatId,
      );
      return;
    }
    nextDyn.aiBaseUrl = preset.baseUrl;
    nextDyn.aiModel = preset.model;
    await saveDynamicSettings(env, nextDyn);

    session.step = undefined;
    session.expiresAtMs = undefined;
    session.aiProviderPreset = undefined;
    session.selectedCandidate = undefined;
    await saveWizardSession(env, session);

    await sendTelegramHtml(
      env,
      deleted
        ? `✅ <b>已绑定 ${escapeHtml(preset.name)} (${escapeHtml(preset.model)})！</b>\n密钥已 AES-256-GCM 加密存储且原消息已自动销毁。现在你可以直接发任意自然语言让我帮你编排定时任务了！`
        : `✅ <b>已绑定 ${escapeHtml(preset.name)} (${escapeHtml(preset.model)})！</b>\n密钥已 AES-256-GCM 加密存储，但自动删除原消息失败，请手动删除刚才发送的明文 API Key 消息。`,
      chatId,
      { inline_keyboard: [[{ text: "🎛️ 打开控制中心", callback_data: "panel:home" }]] },
    );
    return;
  }

  // 3. Guard against secrets pasted outside private PAT/AI binding steps (never forward to an external LLM!)
  if (isSensitiveSecretInput(text)) {
    const deleted = await deleteTelegramMessage(env, chatId, messageId);
    await sendTelegramHtml(
      env,
      buildSecretInterceptedHtml(deleted),
      chatId,
      { inline_keyboard: [[{ text: "🧭 打开 /setup 配置向导", callback_data: "wiz:home" }]] },
    );
    return;
  }

  // 4. Wizard Step: Setting PAT Expiry Date
  if (session.step === "awaiting_expiry") {
    const val = text.trim();
    const dyn = await loadDynamicSettingsRaw(env);
    const nextDyn = await applyPendingLegacyMigration(env, dyn);
    if (val.toLowerCase() === "clear") {
      nextDyn.patExpiresAt = "";
    } else if (!/^\d{4}-\d{2}-\d{2}$/.test(val) || !Number.isFinite(Date.parse(val))) {
      await sendTelegramHtml(
        env,
        `⚠️ 日期格式不正确，请输入 <code>YYYY-MM-DD</code>（如 <code>2027-03-01</code>）：`,
        chatId,
      );
      return;
    } else {
      nextDyn.patExpiresAt = val;
    }
    await saveDynamicSettings(env, nextDyn);
    session.step = undefined;
    session.expiresAtMs = undefined;
    session.aiProviderPreset = undefined;
    session.selectedCandidate = undefined;
    await saveWizardSession(env, session);

    await sendTelegramHtml(
      env,
      `✅ PAT 到期预警已更新为：<code>${escapeHtml(nextDyn.patExpiresAt || "已关闭")}</code>`,
      chatId,
      { inline_keyboard: [[{ text: "🧭 返回配置向导", callback_data: "wiz:home" }]] },
    );
    return;
  }

  // 4. Wizard Step: Importing JSON Config
  if (session.step === "awaiting_import_json") {
    try {
      const parsed = JSON.parse(text.trim()) as HubConfig;
      const validated = await replaceHubConfig(env, parsed);
      session.step = undefined;
      session.expiresAtMs = undefined;
      session.aiProviderPreset = undefined;
      session.selectedCandidate = undefined;
      await saveWizardSession(env, session);

      await sendTelegramHtml(
        env,
        `✅ <b>配置导入成功！</b>当前共纳管 <b>${validated.jobs.length}</b> 个任务。`,
        chatId,
        { inline_keyboard: [[{ text: "🎛️ 查看控制中心", callback_data: "panel:home" }]] },
      );
    } catch (err) {
      await sendTelegramHtml(
        env,
        `❌ JSON 校验失败：<code>${escapeHtml(err instanceof Error ? err.message : String(err))}</code>`,
        chatId,
        { inline_keyboard: [[{ text: "❌ 取消导入", callback_data: "wiz:cancel" }]] },
      );
    }
    return;
  }

  // 5. Wizard Step: Custom Cron for Scanned Repo
  if (session.step === "awaiting_custom_cron" && !session.selectedCandidate) {
    await saveWizardSession(env, {
      ...session,
      step: undefined,
      expiresAtMs: undefined,
      aiProviderPreset: undefined,
      selectedCandidate: undefined,
    });
  } else if (session.step === "awaiting_custom_cron" && session.selectedCandidate) {
    const cron = parseNaturalTimeToCron(text);
    if (!cron) {
      await sendTelegramHtml(env, `⚠️ 未能识别有效定时，请回复 5 段标准 Cron（如 <code>45 8 * * *</code>）或中文时间（如 <code>每天早上8点45</code>）：`, chatId, { inline_keyboard: [[{ text: "❌ 取消", callback_data: "wiz:cancel" }]] });
      return;
    }
    const cand = session.selectedCandidate, cfg = await loadHubConfig(env);
    let plan: AiConfigPlan;
    try {
      plan = buildDeterministicUpsertPlan(
        buildJobFromCandidate(cand, cron, new Set(cfg.jobs.map((j) => j.id))),
        `新增纳管仓库 ${cand.repo}（${cand.workflowFile}），定时 ${cron}`,
        cfg,
      );
      await saveTelegramAiPlan(env, chatId, plan);
    } catch (err) {
      const message = err instanceof AiPlanConflictError || err instanceof AiPlanValidationError
        ? `⚠️ ${escapeHtml(err.message)}`
        : "❌ 暂时无法保存变更方案，请重新发送定时以重试。";
      await sendTelegramHtml(env, message, chatId);
      return;
    }
    try {
      await saveWizardSession(env, {
        ...session,
        step: undefined,
        expiresAtMs: undefined,
        aiProviderPreset: undefined,
        selectedCandidate: undefined,
      });
    } catch {
      await sendTelegramHtml(env, "❌ 暂时无法保存向导进度，请重新发送定时以重试。", chatId);
      return;
    }
    const card = renderAiPlanCard(plan);
    await sendTelegramHtml(env, card.html, chatId, card.markup);
    return;
  }

  // 7. Default Free-Text Message -> AI Natural-Language Configuration Assistant!
  const plan = await planConfigFromNaturalLanguage(text, env);
  await saveTelegramAiPlan(env, chatId, plan);
  const card = renderAiPlanCard(plan);
  await sendTelegramHtml(env, card.html, chatId, card.markup);
}

export async function processTelegramCommand(
  commandText: string,
  chatId: string,
  env: AppEnv,
  workerOrigin?: string,
  nowMs = Date.now(),
  chatType?: string,
  messageId?: number,
): Promise<void> {
  // Intercept recognized credentials attached to ANY slash command (`/help ghp_...`, `/ai sk-...`, etc.).
  if (isSensitiveSecretInput(commandText)) {
    const deleted =
      messageId !== undefined ? await deleteTelegramMessage(env, chatId, messageId) : false;
    await sendTelegramHtml(
      env,
      buildSecretInterceptedHtml(deleted),
      chatId,
      { inline_keyboard: [[{ text: "🧭 打开 /setup 配置向导", callback_data: "wiz:home" }]] },
    );
    return;
  }

  // Navigating away via any slash command clears an active wizard input step immediately.
  await clearWizardInputStepIfActive(env);

  const parts = commandText.trim().split(/\s+/);
  const rawCmd = (parts[0] ?? "").toLowerCase();
  const cmd = rawCmd.split("@")[0] ?? "";
  const args = parts.slice(1);

  const config = await loadHubConfig(env);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";

  if (cmd === "/setup") {
    const wiz = await renderSetupWizardHome(env);
    await sendTelegramHtml(env, wiz.html, chatId, wiz.markup);
    return;
  }

  if (cmd === "/start" || cmd === "/panel" || cmd === "/menu" || cmd === "/status") {
    // Auto-guide brand-new users to `/setup` if GITHUB_PAT is not configured yet!
    if (!env.GITHUB_PAT) {
      const wiz = await renderSetupWizardHome(env);
      await sendTelegramHtml(env, wiz.html, chatId, wiz.markup);
      return;
    }
    const home = await renderHomeDashboardHtml(env, nowMs);
    await sendTelegramHtml(
      env,
      home.html,
      chatId,
      buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET, chatType),
    );
    return;
  }

  if (cmd === "/ai") {
    const m = /^\s*\/ai(?:@\S+)?(?:\s|$)/i.exec(commandText);
    const rawPrompt = m ? commandText.slice(m[0].length) : "";
    const prompt = rawPrompt.trim() ? rawPrompt : "";
    if (!prompt) {
      await sendTelegramHtml(
        env,
        `🤖 <b>AI 一句话配置</b>\n直接发自然语言给我（无需加 /ai 也可以！），例如：\n• <code>把小米商城改到每天早上 9 点 15</code>\n• <code>暂停海底捞</code>`,
        chatId,
      );
      return;
    }
    if (isSensitiveSecretInput(prompt)) {
      const deleted =
        messageId !== undefined ? await deleteTelegramMessage(env, chatId, messageId) : false;
      await sendTelegramHtml(
        env,
        buildSecretInterceptedHtml(deleted),
        chatId,
        { inline_keyboard: [[{ text: "🧭 打开 /setup 配置向导", callback_data: "wiz:home" }]] },
      );
      return;
    }
    const plan = await planConfigFromNaturalLanguage(prompt, env);
    await saveTelegramAiPlan(env, chatId, plan);
    const card = renderAiPlanCard(plan);
    await sendTelegramHtml(env, card.html, chatId, card.markup);
    return;
  }

  if (cmd === "/export") {
    await sendTelegramHtml(
      env,
      `📤 <b>当前任务配置 JSON</b>\n${buildSafePreBlock(JSON.stringify(config, null, 2), 3200)}`,
      chatId,
    );
    return;
  }

  if (cmd === "/help") {
    const jobIds = config.jobs.map((j) => `<code>${escapeHtml(j.id)}</code>`).join(", ");
    const helpHtml = [
      `🤖 <b>action-cron-hub 三模式配置与控制指令</b>`,
      "",
      `<b>1️⃣ TG 引导式配置</b>`,
      `• /setup — 打开一步步接入向导（绑 PAT、自动扫库勾选纳管、设时区）`,
      `• /panel — 打开可视化按钮总控面板`,
      "",
      `<b>2️⃣ AI 自然语言配置</b>`,
      `• 直接打字发需求（或 <code>/ai ...</code>）— 如「把小米改到早9点」「暂停海底捞」`,
      "",
      `<b>3️⃣ 手动精准控制</b>`,
      `• /digest — 立即拉取全部仓库最新结果生成 N 合 1 战报`,
      `• /explore — 浏览精选 Check-in Actions 推荐库`,
      `• /run <code>&lt;id|all&gt; [k=v]</code> · /logs <code>&lt;id&gt;</code> · /pause · /resume`,
      `• /add · /remove · /export（JSON 备份导出） · /keepalive`,
      "",
      `📦 当前已托管（${config.jobs.length}）：${jobIds || "暂无"}`,
    ].join("\n");
    await sendTelegramHtml(
      env,
      helpHtml,
      chatId,
      buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET, chatType),
    );
    return;
  }

  if (cmd === "/digest") {
    const digestHtml = await generateLiveDigestHtml(env, nowMs, args[0] === "force");
    await sendTelegramHtml(env, digestHtml, chatId, {
      inline_keyboard: [
        [
          { text: "🔄 强制重抓日志", callback_data: "panel:digest:force" },
          { text: "🎛️ 打开控制中心", callback_data: "panel:home" },
        ],
      ],
    });
    return;
  }

  if (cmd === "/explore") {
    const view = renderCatalogCategoryView("all", workerOrigin, env.TRIGGER_SECRET, chatType);
    await sendTelegramHtml(env, view.html, chatId, view.markup);
    return;
  }

  if (cmd === "/add") {
    if (args.length < 4) {
      await sendTelegramHtml(
        env,
        `⚠️ <b>用法</b>：<code>/add &lt;任务ID&gt; &lt;显示名称&gt; &lt;owner/repo&gt; &lt;workflow.yml&gt; [分 时 日 月 周]</code>\n示例：<code>/add v2ex V2EX签到 XLHsy/v2ex-checkin checkin.yml 30 8 * * *</code>`,
        chatId,
      );
      return;
    }
    const [id, name, repo, workflow, ...cronParts] = args as [
      string,
      string,
      string,
      string,
      ...string[],
    ];
    const cron = cronParts.length >= 5 ? cronParts.slice(0, 5).join(" ") : "30 8 * * *";
    try {
      const upsertRes = await upsertManagedJobs(env, [
        {
          id,
          name,
          repo,
          workflow,
          cron,
          keepAlive: true,
          maxRetries: 1,
        },
      ]);
      const finalId = upsertRes.finalId ?? id;
      await sendTelegramHtml(
        env,
        `✅ 已成功纳管任务 <b>${escapeHtml(name)}</b> (<code>${escapeHtml(finalId)}</code>)\n仓库：<code>${escapeHtml(repo)}</code> · 定时：<code>${escapeHtml(cron)}</code>`,
        chatId,
        { inline_keyboard: [[{ text: "🎛️ 查看最新面板", callback_data: "panel:home" }]] },
      );
    } catch (err) {
      await sendTelegramHtml(
        env,
        `❌ 添加失败：<code>${escapeHtml(err instanceof Error ? err.message : String(err))}</code>`,
        chatId,
      );
    }
    return;
  }

  if (cmd === "/remove") {
    const targetId = args[0]?.trim();
    if (!targetId) {
      await sendTelegramHtml(env, `⚠️ 用法：<code>/remove &lt;任务ID&gt;</code>`, chatId);
      return;
    }
    const res = await removeManagedJob(env, targetId);
    await sendTelegramHtml(
      env,
      res.removed
        ? `🗑️ 已移除任务 <code>${escapeHtml(targetId)}</code>。`
        : `❌ 未找到任务 <code>${escapeHtml(targetId)}</code>。`,
      chatId,
    );
    return;
  }

  if (cmd === "/pause" || cmd === "/resume") {
    const targetId = args[0]?.trim();
    if (!targetId) {
      await sendTelegramHtml(env, `⚠️ 用法：<code>${cmd} &lt;任务ID&gt;</code>`, chatId);
      return;
    }

    const job = config.jobs.find((j) => j.id === targetId);
    if (!job) {
      await sendTelegramHtml(
        env,
        `❌ 未找到任务 <code>${escapeHtml(targetId)}</code>。发送 /panel 查看所有任务。`,
        chatId,
      );
      return;
    }

    const state = await loadHubState(env);
    const pausedSet = new Set(state.pausedJobs);
    if (cmd === "/pause") {
      pausedSet.add(targetId);
    } else {
      pausedSet.delete(targetId);
    }
    state.pausedJobs = Array.from(pausedSet);
    await saveHubState(env, state, nowMs);

    const actionMsg =
      cmd === "/pause"
        ? `⏸️ 已暂停 <b>${escapeHtml(job.name)}</b> (<code>${escapeHtml(job.id)}</code>) 的定时调度。`
        : `▶️ 已恢复 <b>${escapeHtml(job.name)}</b> (<code>${escapeHtml(job.id)}</code>) 的定时调度。`;
    await sendTelegramHtml(env, actionMsg, chatId);
    return;
  }

  if (cmd === "/run") {
    const targetArg = args[0]?.trim();
    if (!targetArg) {
      await sendTelegramHtml(
        env,
        `⚠️ 用法：<code>/run &lt;任务ID | all&gt; [key=value ...]</code>（或发送 /panel 点击按钮触发）`,
        chatId,
      );
      return;
    }

    const extraInputs = parseKeyValueArgs(args.slice(1));
    const targets =
      targetArg.toLowerCase() === "all"
        ? config.jobs.filter((j) => j.enabled !== false)
        : config.jobs.filter((j) => j.id === targetArg);

    if (targets.length === 0) {
      await sendTelegramHtml(
        env,
        `❌ 未找到任务 <code>${escapeHtml(targetArg)}</code>。发送 /panel 查看所有任务 ID。`,
        chatId,
      );
      return;
    }

    const result = await triggerManualBatch({
      env,
      jobs: targets,
      extraInputs: Object.keys(extraInputs).length > 0 ? extraInputs : undefined,
      source: "telegram",
      nowMs,
      subrequestLimit: TELEGRAM_MANUAL_TRIGGER_SUBREQUEST_LIMIT,
    });

    if (!result.ok) {
      await sendTelegramHtml(
        env,
        `❌ 触发失败：<code>${escapeHtml(result.error || "未知错误")}</code>`,
        chatId,
      );
      return;
    }

    const succeededCount = result.accepted;
    const indeterminateCount = result.indeterminate;
    const failCount = result.failed;
    const unattemptedCount = result.unattempted;
    const names = formatBoundedJobNamesHtml(targets);
    const skippedNotice = result.skippedJobIds.length > 0
      ? `⚠️ 以下任务因配置变更已跳过：${result.skippedJobIds.slice(0, 5)
          .map((id) => `<code>${escapeHtml(id.slice(0, 60))}</code>`).join("、")}${result.skipped > 5 ? " 等" : ""}`
      : "";
    const unattemptedNotice = formatUnattemptedNoticeHtml(result.unattemptedJobIds);
    const breakdown: string[] = [];
    if (indeterminateCount > 0) breakdown.push(`待确认 ${indeterminateCount} 个`);
    if (failCount > 0) breakdown.push(`失败 ${failCount} 个`);
    if (result.skipped > 0) breakdown.push(`配置变更跳过 ${result.skipped} 个`);
    if (unattemptedCount > 0) breakdown.push(`未尝试 ${unattemptedCount} 个`);
    const detailSuffix = breakdown.length > 0 ? `（${breakdown.join("，")}）` : "";

    const lines: string[] = [];
    if (succeededCount === 0 && indeterminateCount === 0 && failCount > 0) {
      lines.push(`❌ 触发失败：已触发 <b>0/${targets.length}</b> 个任务${detailSuffix}（${names}）。`);
    } else if (succeededCount === 0 && indeterminateCount > 0) {
      lines.push(`⏳ 已发送触发请求，已确认受理 <b>0/${targets.length}</b> 个任务${detailSuffix}（${names}）。`);
      lines.push(`待确认任务将在后台核对状态并自动推送汇总战报！`);
    } else {
      lines.push(`🚀 已触发 <b>${succeededCount}/${targets.length}</b> 个任务${detailSuffix}（${names}）。`);
      if (succeededCount > 0) {
        lines.push(
          result.skipped > 0 || unattemptedCount > 0 || failCount > 0
            ? `已下发任务执行完毕后将自动推送汇总战报！`
            : `全部执行完毕后将自动推送汇总战报！`,
        );
      }
    }
    if (skippedNotice) lines.push(skippedNotice);
    if (unattemptedNotice) {
      lines.push(unattemptedNotice);
    }
    await sendTelegramHtml(
      env,
      lines.join("\n"),
      chatId,
      {
        inline_keyboard: [
          [
            { text: "🔄 立即同步结果", callback_data: "panel:sync" },
            { text: "🎛️ 控制中心", callback_data: "panel:home" },
          ],
        ],
      },
    );
    return;
  }

  if (cmd === "/logs") {
    const targetId = args[0]?.trim();
    if (!targetId) {
      await sendTelegramHtml(env, `⚠️ 用法：<code>/logs &lt;任务ID&gt; [行数]</code>`, chatId);
      return;
    }

    const job = config.jobs.find((j) => j.id === targetId);
    if (!job) {
      await sendTelegramHtml(
        env,
        `❌ 未找到任务 <code>${escapeHtml(targetId)}</code>。`,
        chatId,
      );
      return;
    }

    const requestedLines = Number(args[1] ?? 20);
    const maxLines = Number.isInteger(requestedLines)
      ? Math.min(Math.max(requestedLines, 5), 50)
      : 20;

    const card = await renderJobLogCard({ env, job, maxLines, defaultTz });
    await sendTelegramHtml(env, card.html, chatId, card.markup);
    return;
  }

  if (cmd === "/keepalive") {
    if (!env.GITHUB_PAT) {
      await sendTelegramHtml(env, `❌ 未配置 <code>GITHUB_PAT</code>，请发送 /setup 绑定。`, chatId);
      return;
    }
    const sweep = await runKeepAliveSweep(env, config, nowMs);
    const rescuedNames = sweep.rescued.map((r) => `<code>${escapeHtml(r.repo)}</code>`).join(", ");
    const extras: string[] = [];
    if (sweep.failedCount > 0) extras.push(`${sweep.failedCount} 个检查失败`);
    if (sweep.remainingCount > 0) extras.push(`剩余 ${sweep.remainingCount} 个可再次执行 /keepalive 或等待自动分批巡检`);
    const extraText = extras.length > 0 ? `\n（${extras.join("；")}）` : "";
    const msg =
      sweep.rescued.length > 0
        ? `🛡️ 保活巡检完成（本批检查 ${sweep.checkedCount}/${sweep.totalTargets} 个工作流），已自动重新激活：${rescuedNames}${extraText}`
        : `🛡️ 保活巡检完成：本批检查 <b>${sweep.checkedCount}/${sweep.totalTargets}</b> 个工作流，均处于活跃状态。${extraText}`;
    await sendTelegramHtml(env, msg, chatId);
    return;
  }

  await sendTelegramHtml(
    env,
    `🤔 未知命令 <code>${escapeHtml(cmd)}</code>，发送 /panel 打开按钮面板、/setup 打开配置向导，或直接发自然语言改配置！`,
    chatId,
  );
}

function containsTelegramClaimCode(text: string, code: string): boolean {
  if (text.split(/[^A-Za-z0-9_-]+/).includes(code)) {
    return true;
  }

  const links = text.match(/\b(?:https:\/\/t\.me\/|tg:\/\/resolve\?)[^\s<>"'()\[\]{}]+/gi) ?? [];
  return links.some((link) => {
    try {
      const url = new URL(link.replace(/[.,!?;:，。！？；：]+$/, ""));
      return url.searchParams.getAll("start").includes(code);
    } catch {
      return false;
    }
  });
}

async function telegramClaimRevocationKey(code: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `claim:revoked:${hex}`;
}

export async function handleTelegramWebhook(
  request: Request,
  rawEnv: AppEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  const staticWebhookSecret = rawEnv.TG_WEBHOOK_SECRET?.trim();
  if (staticWebhookSecret) {
    // Fast-reject mismatched webhook secret header BEFORE reading KV (0 KV reads on unauthorized requests).
    if (!(await verifySecretToken(headerSecret, staticWebhookSecret))) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  const effectiveEnv = await resolveEffectiveEnv(rawEnv, { allowMigration: false });
  if (!staticWebhookSecret) {
    const authorized = await verifySecretToken(headerSecret, effectiveEnv.TG_WEBHOOK_SECRET);
    if (!authorized) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  const bodyRes = await readJsonBody(request, { maxBytes: 128 * 1024 });
  if (!bodyRes.ok) {
    return bodyRes.response;
  }

  const workerOrigin = new URL(request.url).origin;
  const update = bodyRes.data as unknown as TelegramUpdate;

  if (update.callback_query) {
    const cb = update.callback_query;
    if (
      typeof cb !== "object" ||
      cb === null ||
      Array.isArray(cb) ||
      typeof cb.id !== "string" ||
      (cb.data !== undefined && typeof cb.data !== "string")
    ) {
      return Response.json({ error: "Invalid callback_query payload" }, { status: 400 });
    }
    const cbChatId = cb.message?.chat ? String(cb.message.chat.id) : "";
    if (!effectiveEnv.TG_CHAT_ID || cbChatId !== String(effectiveEnv.TG_CHAT_ID).trim()) {
      return Response.json({ ok: true });
    }

    ctx.waitUntil(
      processTelegramCallback(cb, effectiveEnv, workerOrigin).catch((err: unknown) => {
        console.error(
          JSON.stringify({
            event: "telegram_callback_error",
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }),
    );
    return Response.json({ ok: true });
  }

  const message = update.message;
  if (
    !message ||
    typeof message !== "object" ||
    Array.isArray(message) ||
    !message.chat ||
    typeof message.chat !== "object"
  ) {
    return Response.json({ ok: true });
  }

  const incomingChatId = String(message.chat.id);
  const chatType = message.chat.type;
  const trimmedText = typeof message.text === "string" ? message.text.trim() : undefined;

  const isPrivateChat = chatType === "private";
  const claimArg = isPrivateChat && trimmedText
    ? /^\/start(?:@[A-Za-z0-9_]+)?\s+(.+)$/i.exec(trimmedText)?.[1]?.trim()
    : undefined;
  const nonPrivateClaimInputs: string[] = [];
  if (!isPrivateChat) {
    if (trimmedText) nonPrivateClaimInputs.push(trimmedText);
    if (typeof message.caption === "string" && message.caption.trim()) {
      nonPrivateClaimInputs.push(message.caption);
    }
    for (const entities of [message.entities, message.caption_entities]) {
      if (!Array.isArray(entities)) continue;
      for (const entity of entities) {
        if (entity?.type === "text_link" && typeof entity.url === "string" && entity.url) {
          nonPrivateClaimInputs.push(entity.url);
        }
      }
    }
  }

  if (!rawEnv.TG_CHAT_ID?.trim() && (claimArg || nonPrivateClaimInputs.length > 0)) {
    const dyn = await loadDynamicSettingsRaw(rawEnv);
    const pendingClaimCode = dyn.pendingClaimCode;
    const nowMs = Date.now();
    const notExpired = !dyn.pendingClaimExpiresAtMs || nowMs <= dyn.pendingClaimExpiresAtMs;
    if (
      pendingClaimCode &&
      notExpired &&
      (isPrivateChat
        ? !dyn.ownerChatId?.trim() && (await verifySecretToken(claimArg, pendingClaimCode))
        : nonPrivateClaimInputs.some((input) => containsTelegramClaimCode(input, pendingClaimCode)))
    ) {
      if (!isPrivateChat) {
        const deletion = deleteTelegramMessage(effectiveEnv, incomingChatId, message.message_id)
          .catch(() => false);
        ctx.waitUntil(deletion);

        let revocationKey: string | undefined;
        let revoked = false;
        try {
          revocationKey = await telegramClaimRevocationKey(pendingClaimCode);
          const secondsUntilExpiry = Math.ceil(
            ((dyn.pendingClaimExpiresAtMs || nowMs) - nowMs) / 1000,
          );
          await rawEnv.STATE_KV.put(revocationKey, "1", {
            expirationTtl: Math.max(86_400, secondsUntilExpiry + 60),
          });
          revoked = true;
        } catch {
          console.warn(JSON.stringify({ event: "telegram_claim_revocation_write_failed" }));
          if (revocationKey !== undefined) {
            try {
              const existing = await rawEnv.STATE_KV.get(revocationKey);
              revoked = existing !== null && existing !== undefined;
            } catch {
              console.warn(JSON.stringify({ event: "telegram_claim_revocation_read_failed" }));
            }
          }
        }

        if (revoked) {
          try {
            const current = await loadDynamicSettingsRaw(rawEnv);
            if (current.pendingClaimCode === pendingClaimCode) {
              const invalidatedDyn = await applyPendingLegacyMigration(rawEnv, current);
              invalidatedDyn.pendingClaimCode = undefined;
              invalidatedDyn.pendingClaimExpiresAtMs = undefined;
              await saveDynamicSettings(rawEnv, invalidatedDyn);
            }
          } catch {
            console.warn(JSON.stringify({ event: "telegram_claim_settings_clear_failed" }));
          }
        }

        ctx.waitUntil(
          deletion.then((deleted) => {
            const deleteNote = deleted
              ? "已自动撤回包含认主码的原消息。"
              : "⚠️ 机器人未能自动删除该消息，请<b>立即手动删除刚才那条消息</b>。";
            return sendTelegramHtml(
              effectiveEnv,
              [
                "⚠️ <b>请在与机器人的私聊中完成管理员认主。</b>",
                revoked
                  ? "🔒 已记录对此认主码的撤销。"
                  : "⚠️ 暂未能保存认主码的撤销状态。",
                deleteNote,
                "请返回网页控制台（或使用初始化令牌重新绑定 Bot）生成新的认主链接，再私聊机器人点击 Start。",
              ].join("\n"),
              incomingChatId,
            );
          }).catch(() => {}),
        );
        return Response.json({ ok: revoked }, { status: revoked ? 200 : 503 });
      }

      const nextDyn = await applyPendingLegacyMigration(rawEnv, dyn);
      const revocationKey = await telegramClaimRevocationKey(pendingClaimCode);
      const revoked = await rawEnv.STATE_KV.get(revocationKey);
      if (revoked !== null && revoked !== undefined) {
        return Response.json({ ok: true });
      }
      nextDyn.ownerChatId = incomingChatId;
      nextDyn.initialized = true;
      nextDyn.pendingClaimCode = undefined;
      nextDyn.pendingClaimExpiresAtMs = undefined;
      nextDyn.setupToken = undefined;
      await saveDynamicSettings(rawEnv, nextDyn);
      await deleteBootstrapSetupTokenBestEffort(rawEnv);

      const claimedEnv: AppEnv = { ...effectiveEnv, TG_CHAT_ID: incomingChatId };
      ctx.waitUntil(
        (async () => {
          if (claimedEnv.GITHUB_PAT) {
            const home = await renderHomeDashboardHtml(claimedEnv);
            await sendTelegramHtml(
              claimedEnv,
              `🎉 <b>认主成功！已绑定 Chat ID <code>${escapeHtml(incomingChatId)}</code> 为唯一管理员。</b>\n\n${home.html}`,
              incomingChatId,
              buildHomeKeyboard(workerOrigin, claimedEnv.TRIGGER_SECRET, "private"),
            );
          } else {
            await sendTelegramHtml(
              claimedEnv,
              [
                "🎉 <b>认主成功！你已成为本 action-cron-hub 实例的唯一管理员。</b>",
                `• 绑定 Chat ID：<code>${escapeHtml(incomingChatId)}</code>`,
                "• 网页初始化入口已永久锁定关闭，其他任何用户均无法操控本机器人。",
                "",
                "👇 接下来直接在下方点「1️⃣ 绑定 GitHub PAT → 2️⃣ 自动扫描仓库」即可完工：",
              ].join("\n"),
              incomingChatId,
            );
            const wiz = await renderSetupWizardHome(claimedEnv);
            await sendTelegramHtml(claimedEnv, wiz.html, incomingChatId, wiz.markup);
          }
        })().catch((err: unknown) => {
          console.error(
            JSON.stringify({
              event: "telegram_claim_error",
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }),
      );
      return Response.json({ ok: true });
    }
  }

  if (trimmedText === undefined) return Response.json({ ok: true });

  if (!effectiveEnv.TG_CHAT_ID || incomingChatId !== String(effectiveEnv.TG_CHAT_ID).trim()) {
    console.warn(
      JSON.stringify({
        event: "telegram_unauthorized_chat",
        chatId: incomingChatId,
      }),
    );
    return Response.json({ ok: true });
  }

  ctx.waitUntil(
    (trimmedText.startsWith("/") && isSensitiveSecretInput(trimmedText)
      ? (async () => {
          const deleted = await deleteTelegramMessage(
            effectiveEnv,
            incomingChatId,
            message.message_id,
          );
          await sendTelegramHtml(
            effectiveEnv,
            buildSecretInterceptedHtml(deleted),
            incomingChatId,
            { inline_keyboard: [[{ text: "🧭 打开 /setup 配置向导", callback_data: "wiz:home" }]] },
          );
        })()
      : trimmedText.startsWith("/")
        ? processTelegramCommand(
            trimmedText,
            incomingChatId,
            effectiveEnv,
            workerOrigin,
            Date.now(),
            chatType,
            message.message_id,
          )
        : handleConversationalInput({
            text: trimmedText,
            messageId: message.message_id,
            chatId: incomingChatId,
            chatType,
            env: effectiveEnv,
            workerOrigin,
          })
    ).catch((err: unknown) => {
      console.error(
        JSON.stringify({
          event: "telegram_message_error",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }),
  );

  return Response.json({ ok: true });
}
