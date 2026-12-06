import { applyAiConfigPlan, planConfigFromNaturalLanguage } from "./ai-config";
import { CATALOG_CATEGORIES, RECOMMENDED_ACTIONS } from "./catalog";
import {
  DYNAMIC_JOBS_KV_KEY,
  loadHubConfig,
  loadHubState,
  normalizeAndValidateConfig,
  saveHubState,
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
  verifyGitHubPat,
} from "./github";
import {
  buildJobFromCandidate,
  removeManagedJob,
  replaceManagedConfig,
  upsertManagedJob,
  upsertManagedJobWithResult,
  upsertManagedJobsBatchWithResult,
} from "./job-store";
import {
  generateLiveDigestHtml,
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
  DiscoveredWorkflowCandidate,
  HubConfig,
  HubPersistedState,
  JobConfig,
  JobRunTracker,
  TelegramCallbackQuery,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
  TelegramUpdate as BaseTelegramUpdate,
  WizardSessionState,
} from "./types";

type CustomCronTarget = { token: string; index: number; expiresAtMs: number };

type ExtendedScanCandidate = DiscoveredWorkflowCandidate & {
  scanToken?: string;
  scanExpiresAtMs?: number;
  scanMessageId?: number;
  scanSeq?: number;
  pickSeq?: number;
  pickLegacy?: boolean;
  customCronTarget?: CustomCronTarget;
  emptyPage?: boolean;
};

type PendingAiPlan = AiConfigPlan & {
  planId?: string;
  applied?: boolean;
  canceled?: boolean;
  planSeq?: number;
  triggerMessageId?: number;
};

type TelegramWizardSession = Omit<WizardSessionState, "scanCandidates" | "pendingAiPlan"> & {
  scanCandidates?: ExtendedScanCandidate[];
  pendingAiPlan?: PendingAiPlan;
};

type TelegramUpdate = BaseTelegramUpdate & {
  message?: {
    caption?: string;
    entities?: Array<{ type?: string; url?: string }>;
    caption_entities?: Array<{ type?: string; url?: string }>;
  };
};

const TELEGRAM_MAX_CHUNK_CHARS = 3800;
const TELEGRAM_MAX_REPLY_REQUESTS = 4;
const TELEGRAM_TRUNCATION_NOTE = "\n\n…（内容过长，已截断）";
const CARD_LIFETIME_MS = 1_800_000;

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
  if (html.length <= maxLen) return [html];

  const chunks: string[] = [];
  let current = "";
  let start = 0;
  let depth = 0;

  function flush() {
    const text = current.trim();
    if (text) chunks.push(text);
    current = "";
  }

  function appendThrough(end: number) {
    let block = html.slice(start, end);
    start = end;
    if (current.length + block.length > maxLen) {
      flush();
      block = block.trimStart();
    }
    if (block.length <= maxLen) {
      current += block;
      return;
    }

    // Split oversized blocks as text, preserving characters and entities.
    const text = block.replace(/<[^>]+>/g, "");
    for (const [unit] of text.matchAll(/&(?:[a-z]{1,32}|#\d{1,7}|#x[\da-f]{1,6});|./gisu)) {
      if (current.length + unit.length > maxLen) flush();
      current += unit;
    }
  }

  for (const match of html.matchAll(/<\/?[a-z][\w-]*\b[^>]*>|\n/gi)) {
    const tag = match[0];
    if (tag === "\n") {
      if (depth === 0) appendThrough(match.index!);
    } else if (tag.startsWith("</")) {
      depth = Math.max(0, depth - 1);
    } else if (!tag.endsWith("/>")) {
      depth++;
    }
  }
  appendThrough(html.length);
  flush();
  return chunks.length ? chunks : [html.slice(0, maxLen)];
}

function guardTelegramKeyboard(html: string, markup?: TelegramInlineKeyboardMarkup) {
  if (!markup) return { html, markup };
  const encoder = new TextEncoder();
  const hints = new Set<string>();
  const inline_keyboard = markup.inline_keyboard.map((row) => row.filter((button) => {
    const data = button.callback_data;
    if (data === undefined) return true;
    const bytes = encoder.encode(data).byteLength;
    if (bytes >= 1 && bytes <= 64) return true;

    const id = escapeHtml(data.slice(4));
    if (data.startsWith("run:")) hints.add(`<code>/run ${id}</code>`);
    if (data.startsWith("log:")) hints.add(`<code>/logs ${id}</code>`);
    if (data.startsWith("tog:")) hints.add(`<code>/pause ${id}</code> 或 <code>/resume ${id}</code>`);
    return false;
  })).filter((row) => row.length > 0);
  return {
    html: hints.size ? `${html}\n\n长任务 ID 请使用命令：\n• ${[...hints].join("\n• ")}` : html,
    markup: { inline_keyboard },
  };
}

async function sendTelegramChunks(
  botToken: string,
  chatId: string,
  panel: ReturnType<typeof guardTelegramKeyboard>,
  remaining = TELEGRAM_MAX_REPLY_REQUESTS,
): Promise<boolean> {
  const endpoint = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const chunks = splitHtmlSafely(panel.html);
  let allOk = true;
  let droppedEarlier = false;

  for (let i = 0; i < chunks.length && remaining > 0; i++) {
    const chunk = chunks[i]!;
    const hasMore = i + 1 < chunks.length;
    for (const formatted of [true, false]) {
      remaining--;
      const last = !hasMore || remaining === 0;
      let markup = last ? panel.markup : undefined;
      let text = chunk;
      if (last && (hasMore || droppedEarlier)) {
        let note: string = hasMore ? TELEGRAM_TRUNCATION_NOTE : "";
        if (markup && "inline_keyboard" in markup) {
          const keyboard = markup.inline_keyboard ?? [];
          const rows = keyboard.filter(row => !row.some(button =>
            "callback_data" in button && /^ai:apply(?::|$)/.test(button.callback_data ?? ""),
          ));
          if (rows.length < keyboard.length) {
            markup = rows.length ? { ...markup, inline_keyboard: rows } : undefined;
            note = "（预览不完整，请拆分指令重新预览，不可直接确认）";
          }
        }
        if (note) {
          text = splitHtmlSafely(chunk, TELEGRAM_MAX_CHUNK_CHARS - note.length)[0]! + note;
        }
      }
      let resp: Response;
      try {
        resp = await fetch(endpoint, {
          method: "POST",
          redirect: "manual",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text: formatted ? text : text.replace(/<[^>]+>/g, ""),
            parse_mode: formatted ? "HTML" : undefined,
            disable_web_page_preview: true,
            reply_markup: markup,
          }),
        });
      } catch {
        allOk = false;
        droppedEarlier = true;
        break;
      }
      const body = await resp.json().catch(() => null) as { ok?: boolean } | null;
      if (resp.ok && body?.ok === true) break;
      if (!formatted || remaining === 0) {
        allOk = false;
        droppedEarlier = true;
        break;
      }
    }
  }
  return allOk;
}
export async function sendTelegramHtml(
  env: AppEnv,
  html: string,
  targetChatId?: string,
  replyMarkup?: TelegramInlineKeyboardMarkup,
): Promise<boolean> {
  const botToken = env.TG_BOT_TOKEN;
  const chatId = targetChatId || env.TG_CHAT_ID;
  if (!botToken || !chatId) return false;
  return sendTelegramChunks(botToken, chatId, guardTelegramKeyboard(html, replyMarkup));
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
        redirect: "manual",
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
    ? "🛡️ <b>检测到疑似密钥，已拦截并撤回原消息。</b>"
    : "🛡️ <b>检测到疑似密钥，已拦截。</b>\n请<b>立即手动删除原消息</b>。若已发到群聊，请吊销并重建密钥。";
  return [
    headline,
    "",
    deleted
      ? "当前未在绑定步骤，密钥未转发给 AI。"
      : "撤回失败，密钥未转发给 AI。",
    "绑定 GitHub PAT 或 AI 密钥，请在私聊打开 /setup。",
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

  const panel = guardTelegramKeyboard(params.html, params.replyMarkup);
  let remaining = TELEGRAM_MAX_REPLY_REQUESTS;
  if (params.messageId && panel.html.length <= TELEGRAM_MAX_CHUNK_CHARS) {
    remaining--;
    const editResp = await fetch(
      `https://api.telegram.org/bot${botToken}/editMessageText`,
      {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: params.chatId,
          message_id: params.messageId,
          text: panel.html,
          parse_mode: "HTML",
          disable_web_page_preview: true,
          reply_markup: panel.markup,
        }),
      },
    );

    const raw = await editResp.text();
    let ok = false;
    try {
      ok = (JSON.parse(raw) as { ok?: boolean }).ok === true;
    } catch {}
    if ((editResp.ok && ok) || raw.includes("message is not modified")) return;
  }

  await sendTelegramChunks(botToken, params.chatId, panel, remaining);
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
      redirect: "manual",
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
  if (!safeOrigin) return [];
  const base = new URL(safeOrigin).origin;
  const url =
    chatType === "private" && triggerSecret
      ? `${base}/#key=${encodeURIComponent(triggerSecret)}`
      : `${base}/`;
  return [[{ text: "🌐 网页控制台与签到广场", url }]];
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
    : "❌ 未绑定";
  const tz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const expiry = env.PAT_EXPIRES_AT?.trim() || "未设置";
  const aiStatus = env.AI_API_KEY
    ? `✅ 大模型增强 (${escapeHtml(env.AI_MODEL || "LLM")})`
    : "⚡ 内置中文解析";

  const html = [
    `🧭 <b>Telegram 一站式配置与接入向导</b>`,
    "",
    `• 🔑 <b>GitHub PAT</b>：${patStatus}`,
    `• 🌍 <b>默认时区</b>：<code>${escapeHtml(tz)}</code>`,
    `• ⏰ <b>PAT 到期预警</b>：<code>${escapeHtml(expiry)}</code>`,
    `• 🤖 <b>AI 配置模式</b>：${aiStatus}`,
    `• 📦 <b>当前纳管任务</b>：<b>${config.jobs.length}</b> 项`,
    "",
    `<i>先绑定 PAT，再扫描仓库。</i>`,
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

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function previewAiPlan(
  env: AppEnv,
  session: TelegramWizardSession,
  prompt: string,
  chatId: string,
  nowMs = Date.now(),
  triggerMessageId?: number,
  clearStep = false,
): Promise<void> {
  let plan: PendingAiPlan;
  try {
    plan = await planConfigFromNaturalLanguage(prompt, env);
  } catch (error) {
    await sendTelegramHtml(
      env,
      `❌ AI 方案生成失败：${wizardErrorHtml(error)}`,
      chatId,
      singleButton("🎛️ 返回控制中心", "panel:home"),
    );
    return;
  }

  const live = (await loadWizardSession(env)) as TelegramWizardSession;
  if (
    typeof triggerMessageId === "number" &&
    typeof live.pendingAiPlan?.triggerMessageId === "number" &&
    triggerMessageId < live.pendingAiPlan.triggerMessageId
  ) {
    await sendTelegramHtml(env, "ℹ️ 已有更新的配置预览，本次旧请求已忽略。", chatId);
    return;
  }

  const prevSeq = live.pendingAiPlan ? (live.pendingAiPlan.planSeq ?? 1) : 0;
  const pending = {
    ...plan,
    planId: plan.planId || randomHex(8),
    createdAtMs: nowMs,
    applied: false,
    planSeq: prevSeq + 1,
    triggerMessageId,
  };
  live.pendingAiPlan = pending;
  if (clearStep) clearWizardStep(live);
  await saveWizardSession(env, live);
  session.pendingAiPlan = pending;
  const card = renderAiPlanCard(pending);
  await sendTelegramHtml(env, card.html, chatId, card.markup);
}

function renderAiPlanCard(plan: PendingAiPlan & { planId: string }): {
  html: string;
  markup: TelegramInlineKeyboardMarkup;
} {
  const engineBadge = plan.engine === "llm" ? "🧠 LLM 规划" : "⚡ 内置智能解析";
  const lines = [
    `🤖 <b>AI 配置助手 · ${engineBadge}</b>`,
    `📌 <b>识别结果</b>：${escapeHtml(plan.summary)}`,
  ];

  if (plan.actions.length > 0) {
    lines.push("", `📝 <b>待确认变更（共 ${plan.actions.length} 项）：</b>`);
    for (const act of plan.actions) {
      if (act.type === "upsert_job") {
        lines.push(
          `• ➕ 纳管 <b>${escapeHtml(act.job.name)}</b> [<code>${escapeHtml(act.job.id)}</code>]\n   └ <code>${escapeHtml(act.job.repo)}</code> · <code>${escapeHtml(act.job.workflow)}</code> · <code>${escapeHtml(act.job.cron)}</code>`,
        );
      } else if (act.type === "update_cron") {
        lines.push(
          `• ⏱ 改时 <b>${escapeHtml(act.jobName)}</b>：<code>${escapeHtml(act.oldCron)}</code> → <code>${escapeHtml(act.newCron)}</code>`,
        );
      } else if (act.type === "pause_job") {
        lines.push(`• ⏸️ 暂停定时：<b>${escapeHtml(act.jobName)}</b>`);
      } else if (act.type === "resume_job") {
        lines.push(`• ▶️ 恢复定时：<b>${escapeHtml(act.jobName)}</b>`);
      } else if (act.type === "remove_job") {
        lines.push(`• 🗑️ 移除任务：<b>${escapeHtml(act.jobName)}</b>`);
      }
    }
  }

  if (plan.adviceHtml) {
    lines.push("", plan.adviceHtml);
  }

  const keyboard = plan.actions.length ? [[
    callbackButton("✅ 确认应用变更", `ai:apply:${plan.planId}`),
    callbackButton("❌ 放弃修改", `ai:cancel:${plan.planId}`),
  ]] : [[callbackButton("🎛️ 返回控制中心", "panel:home")]];

  return {
    html: lines.join("\n"),
    markup: { inline_keyboard: keyboard },
  };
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
    ? `\n⚠️ <b>尚未绑定 GitHub PAT</b>，请打开配置向导。`
    : "";

  const lines = [
    `🎛️ <b>action-cron-hub 控制中心</b>`,
    `🕒 <code>${formatLocalDateTime(nowMs, defaultTz)} (${escapeHtml(defaultTz)})</code>`,
    `📈 正常 <b>${okCount}</b>  |  ⏳ 运行 <b>${runningCount}</b>  |  ⏸️ 暂停 <b>${pausedCount}</b>  |  ❌ 异常 <b>${failCount}</b>`,
    patTip,
    ...(itemLines.length > 0
      ? ["", ...itemLines]
      : ["", "暂无任务，可在配置向导中扫描仓库。"]),
    "",
    `💬 <i>可直接发送「把小米改到早上9点」。</i>`,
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
  if (patBanner) lines.push(patBanner);
  return lines.join("\n");
}

function parseKeyValueArgs(tokens: string[]): Record<string, string> {
  const inputs: Record<string, string> = {};
  for (const token of tokens) {
    const eqIdx = token.indexOf("=");
    if (eqIdx > 0) {
      const k = token.slice(0, eqIdx).trim();
      const v = token.slice(eqIdx + 1).trim();
      if (k) inputs[k] = v;
    }
  }
  return inputs;
}

export async function findJobLogRun(pat: string, config: HubConfig, job: JobConfig, state: HubPersistedState) {
  const repo = job.repo.toLowerCase();
  const ref = job.ref || "main";
  const hasSharedWorkflow = config.jobs.some(other =>
    other.id !== job.id && other.repo.toLowerCase() === repo && other.workflow === job.workflow,
  );
  const cached = hasSharedWorkflow ? state.latestRuns[job.id] : undefined;
  const targetKey = cached && "targetKey" in cached ? cached.targetKey : undefined;
  if (cached?.runId && targetKey === JSON.stringify([repo, job.workflow, ref])) {
    return {
      run: {
        id: cached.runId, status: cached.status, conclusion: cached.conclusion,
        html_url: cached.htmlUrl ?? `https://github.com/${job.repo}/actions/runs/${cached.runId}`,
      },
      time: cached.finishedAt,
    };
  }
  const run = await getLatestWorkflowRun({ pat, repo: job.repo, workflow: job.workflow });
  if (run) {
    const branch = run.head_branch;
    if (typeof branch === "string" && branch) {
      const normalizeRef = (value: string) => value.replace(/^refs\/(?:heads|tags)\//, "");
      if (normalizeRef(branch) !== normalizeRef(ref)) {
        return { run: null, note: "当前仅查到其他分支的运行记录，尚无本分支运行日志" };
      }
    } else if (hasSharedWorkflow || ref.startsWith("refs/tags/")) {
      return { run: null, note: "当前仅查到未知分支的运行记录，尚无本分支运行日志" };
    }
  }
  return { run, time: run?.created_at };
}

async function renderJobLogCard({ env, config, job, maxLines, defaultTz }: {
  env: AppEnv;
  config: HubConfig;
  job: JobConfig;
  maxLines: number;
  defaultTz: string;
}): Promise<{ html: string; markup: TelegramInlineKeyboardMarkup }> {
  const markup: TelegramInlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: "🔄 刷新日志", callback_data: `log:${job.id}` },
        { text: "🚀 立即重跑此项", callback_data: `run:${job.id}` },
      ],
      [
        { text: "📜 返回日志列表", callback_data: "menu:logs" },
        { text: "⬅️ 主面板", callback_data: "panel:home" },
      ],
    ],
  };

  if (!env.GITHUB_PAT) {
    return { html: `❌ 未配置 <code>GITHUB_PAT</code>，请发送 /setup 绑定。`, markup };
  }

  const { run: latestRun, time, note } = await findJobLogRun(env.GITHUB_PAT, config, job, await loadHubState(env));

  if (!latestRun) {
    return {
      html: `ℹ️ <b>${escapeHtml(job.name)}</b> ${note ?? "暂无 GitHub Actions 运行记录。"}`,
      markup,
    };
  }

  const logTail = await fetchRunLogTail({
    pat: env.GITHUB_PAT,
    repo: job.repo,
    runId: latestRun.id,
    maxLines,
    forDigest: false,
  });

  const statusBadge =
    latestRun.status === "completed"
      ? latestRun.conclusion === "success"
        ? "✅ success"
        : `❌ ${latestRun.conclusion ?? "failed"}`
      : `⏳ ${latestRun.status}`;

  const runMs = Date.parse(time ?? "");
  const timeStr = Number.isFinite(runMs)
    ? formatLocalDateTime(runMs, defaultTz)
    : "未知时间";
  const bodyText = logTail || "（暂无输出，任务可能仍在排队）";
  const safeRunUrl = sanitizeHttpsUrl(latestRun.html_url);
  const runLinkHtml = safeRunUrl
    ? `<a href="${escapeHtml(safeRunUrl)}">Run #${latestRun.id}</a>`
    : `Run #${latestRun.id}`;

  const html = [
    `📜 <b>${escapeHtml(job.name)}</b> 最近运行日志`,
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
    `🌟 <b>推荐签到与自动化工作流</b>`,
    `支持定时运行、60 天保活和早报。`,
    "",
    ...items.map(
      (it) =>
        `${it.icon} <b>${escapeHtml(it.name)}</b> (<code>${escapeHtml(it.stars)}</code>)\n   └ ${escapeHtml(it.description.slice(0, 52))}...`,
    ),
    "",
    `<i>点项目查看接入教程。</i>`,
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
    `<b>Fork 仓库</b>，配置 Secret，再扫描导入。`,
  ];

  if (item.starterYaml) {
    lines.push("", `📄 <b>Workflow 模板</b>`, buildSafePreBlock(item.starterYaml, 1200));
  }

  return {
    html: lines.join("\n"),
    markup: {
      inline_keyboard: [
        ...(safeRepoUrl ? [[{ text: "🔗 1. 打开仓库并 Fork", url: safeRepoUrl }]] : []),
        [{ text: "🔍 2. 扫描我的仓库", callback_data: "wiz:scan" }],
        ...buildWebConsoleRow(workerOrigin, triggerSecret, chatType),
        [
          { text: "⬅️ 返回精选列表", callback_data: `rec:cat:${item.category}` },
          { text: "🏠 主面板", callback_data: "panel:home" },
        ],
      ],
    },
  };
}

function callbackButton(text: string, callback_data: string) {
  return { text, callback_data };
}

function singleButton(text: string, data: string) {
  return { inline_keyboard: [[callbackButton(text, data)]] };
}

const rescanButton = callbackButton("🔄 重新扫描", "wiz:scan");
const scanRetryMarkup: TelegramInlineKeyboardMarkup = { inline_keyboard: [[rescanButton]] };
const cancelCronMarkup = singleButton("❌ 取消", "wiz:cancel");
const staleScanMessage = "⚠️ 扫描选项已失效，请重新扫描。";

function wizardErrorHtml(error: unknown) {
  return escapeHtml(error instanceof Error ? error.message : String(error));
}

function clearWizardStep(session: TelegramWizardSession): void {
  delete session.step;
  delete session.expiresAtMs;
  delete session.selectedCandidate;
  delete session.aiProviderPreset;
  delete session.scanCandidates?.[0]?.customCronTarget;
}

function finishWizardStep(env: AppEnv, session: TelegramWizardSession) {
  clearWizardStep(session);
  return saveWizardSession(env, session);
}

function scanCandidateKey(candidate: DiscoveredWorkflowCandidate): string {
  return `${candidate.repo.toLowerCase()}#${candidate.workflowFile}`;
}

function scanTargets(candidates: ExtendedScanCandidate[], managed?: Set<string>) {
  const pending = candidates.filter(c => !c.alreadyManaged && !managed?.has(scanCandidateKey(c)));
  const daily = pending.filter(c => !c.likelyCi);
  return daily.length ? daily : pending;
}

function readScanCandidate(
  session: TelegramWizardSession,
  index: number,
): ExtendedScanCandidate | undefined {
  if (!Number.isSafeInteger(index) || index < 0) return;
  const candidate = session.scanCandidates?.[index];
  return candidate?.emptyPage ? undefined : candidate;
}

function validateCustomCron(cron: string): void {
  if (cron.trim().split(/\s+/).length !== 5) {
    throw new Error("请输入 5 字段 Cron，例如 45 8 * * *");
  }
  const c = parseCronExpression(cron);
  const minutes = Array.from(c.minutes).sort((a, b) => a - b);
  const hours = new Set(c.hours);
  const message = "Cron 触发间隔至少为 5 分钟";

  if (minutes.some((minute, i) => i > 0 && minute - minutes[i - 1]! < 5)) {
    throw new Error(message);
  }
  if (60 + minutes[0]! - minutes[minutes.length - 1]! >= 5) return;

  for (const hour of hours) {
    if (hour < 23 && hours.has(hour + 1)) throw new Error(message);
  }
  if (!hours.has(23) || !hours.has(0)) return;

  const months = new Set(c.months);
  const monthDays = new Set(c.daysOfMonth);
  const weekdays = new Set(c.daysOfWeek);
  if (weekdays.has(7)) weekdays.add(0);

  function matchesDay(day: number, weekday: number) {
    const dom = monthDays.has(day);
    const dow = weekdays.has(weekday);
    return c.domWildcard || c.dowWildcard ? dom && dow : dom || dow;
  }

  for (const february of [28, 29]) {
    const lengths = [31, february, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    for (const month of months) {
      const last = lengths[month - 1]!;
      for (let day = 1; day <= last; day++) {
        const nextDay = day === last ? 1 : day + 1;
        if (day === last && !months.has(month % 12 + 1)) continue;
        for (let weekday = 0; weekday < 7; weekday++) {
          if (matchesDay(day, weekday) && matchesDay(nextDay, (weekday + 1) % 7)) {
            throw new Error(message);
          }
        }
      }
    }
  }
}

async function saveScannedJob(env: AppEnv, candidate: DiscoveredWorkflowCandidate, cron: string) {
  const cfg = await loadHubConfig(env);
  const key = candidate.repo.toLowerCase() + "#" + candidate.workflowFile;
  const existing = cfg.jobs.find(j => j.repo.toLowerCase() + "#" + j.workflow === key);
  if (existing) {
    await upsertManagedJobWithResult(env, { ...existing, cron }, { mode: "edit" });
    return { ...existing, cron };
  }

  const job = buildJobFromCandidate(candidate, cron, new Set());
  const { jobIds } = await upsertManagedJobWithResult(env, job, { mode: "discover" });
  return { ...job, id: jobIds[0] ?? job.id };
}
export function readManualBatchCounts(
  result: { batch?: { items?: readonly { status: string }[] } | null },
  dispatch?: { total: number; overflow: number; hasPat: boolean },
): { accepted: number; indeterminate: number; failed: number; unattempted: number; deferred: number; deferredCount?: number } {
  const counts = result as typeof result & Partial<ReturnType<typeof readManualBatchCounts>>;
  const items = result.batch?.items ?? [];
  const count = (value: unknown, ...statuses: string[]) =>
    typeof value === "number" && Number.isInteger(value) && value >= 0
      ? value
      : items.filter((item) => statuses.includes(item.status)).length;
  const unattempted = dispatch && !dispatch.hasPat ? dispatch.total : count(
    counts.unattempted ?? counts.deferred ?? counts.deferredCount,
    "unattempted", "deferred",
  ) + (dispatch?.overflow ?? 0);
  return {
    accepted: count(counts.accepted, "dispatched", "running", "completed"),
    indeterminate: count(counts.indeterminate, "indeterminate", "dispatch_indeterminate"),
    failed: count(counts.failed, "failed", "dispatch_failed"),
    unattempted,
    deferred: unattempted,
    ...(dispatch && unattempted > 0 ? { deferredCount: unattempted } : {}),
  };
}

async function runTelegramBatch(env: AppEnv, jobs: JobConfig[], nowMs: number, extraInputs?: Record<string, string>) {
  const capped = jobs.slice(0, 35);
  const overflow = jobs.length - capped.length;
  const options = {
    env, jobs: capped, source: "telegram" as const, nowMs, extraInputs, subrequestLimit: 35,
  } satisfies Parameters<typeof triggerManualBatch>[0] & { subrequestLimit: number };
  const res = await triggerManualBatch(options);
  return { ...res, ...readManualBatchCounts(res, { total: jobs.length, overflow, hasPat: !!env.GITHUB_PAT }) };
}

function formatManualBatchSummary(res: Awaited<ReturnType<typeof runTelegramBatch>>): string {
  const { accepted, indeterminate, failed, unattempted } = res;
  const total = accepted + indeterminate + failed + unattempted;
  const lines = [`🚀 已触发 <b>${accepted}/${total}</b> · 已受理 <b>${accepted}</b> · 结果不确定 <b>${indeterminate}</b> · 失败 <b>${failed}</b>`];
  if (unattempted > 0) {
    lines.push(res.ok === false
      ? `ℹ️ 未尝试 <b>${unattempted}</b>`
      : `⚠️ 未尝试（超单次上限，需手动重试） <b>${unattempted}</b>`);
  }
  if (!res.ok && !accepted && res.error) lines.push(`❌ ${escapeHtml(res.error)}`);
  return lines.join("\n");
}

export async function processTelegramCallback(
  cb: TelegramCallbackQuery,
  env: AppEnv,
  workerOrigin?: string,
  nowMs = Date.now(),
): Promise<void> {
  const data = cb.data ?? "";
  const chatId = cb.message?.chat ? String(cb.message.chat.id) : "";
  const chatType = cb.message?.chat?.type;
  const messageId = cb.message?.message_id;
  if (!chatId) return;

  const session: TelegramWizardSession = await loadWizardSession(env);
  const config = await loadHubConfig(env);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";
  const parts = data.split(":");
  const [, wizardAction, token = "", scanArg = "", cronArg = ""] = parts;
  const decimalIndex = (s: string) => /^\d+$/.test(s) ? Number(s) : NaN;
  const scanIndex = decimalIndex(scanArg);
  const allCands = session.scanCandidates ?? [];
  const firstCandidate = allCands[0];
  const scanFresh = typeof firstCandidate?.scanExpiresAtMs === "number" &&
    nowMs <= firstCandidate.scanExpiresAtMs;
  const taggedScan = (length: number) => parts.length === length &&
    token === firstCandidate?.scanToken && /^[0-9a-f]{8}$/i.test(token) &&
    typeof firstCandidate?.scanSeq === "number" && scanFresh;
  const legacyScan = parts.length === 3 && !!token && firstCandidate?.scanSeq === 1 && scanFresh &&
    typeof messageId === "number" && messageId === firstCandidate.scanMessageId;
  async function ack(text?: string, alert?: boolean) {
    await answerCallbackToast(env, cb.id, text, alert);
  }
  const editPanel = (html: string, replyMarkup?: TelegramInlineKeyboardMarkup) =>
    editOrSendTelegramPanel({ env, chatId, messageId, html, replyMarkup });
  const saveSession = () => saveWizardSession(env, session);
  const homeKeys = () => buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET, chatType);

  function beginStep(step: NonNullable<TelegramWizardSession["step"]>) {
    clearWizardStep(session);
    session.step = step;
    session.expiresAtMs = nowMs + 600_000;
    return session.expiresAtMs;
  }
  function managedScanKeys(includeOriginal = false) {
    const keys = new Set<string>();
    for (const { repo, workflow } of config.jobs) {
      if (includeOriginal) keys.add(`${repo}#${workflow}`);
      keys.add(`${repo.toLowerCase()}#${workflow}`);
    }
    return keys;
  }
  async function replyScanRetry(html = staleScanMessage, acknowledge = true) {
    if (acknowledge) await ack();
    await editPanel(html, scanRetryMarkup);
  }
  async function reportFailure(label: string, error: unknown, markup = scanRetryMarkup, hint = "") {
    await ack();
    await sendTelegramHtml(env, `❌ ${label}失败：${wizardErrorHtml(error)}${hint}`, chatId, markup);
  }

  if (data === "panel:home") {
    await ack();
    const home = await renderHomeDashboardHtml(env, nowMs);
    return editPanel(home.html, homeKeys());
  }

  if (data === "wiz:home") {
    await ack();
    const wiz = await renderSetupWizardHome(env);
    return editPanel(wiz.html, wiz.markup);
  }

  if (data === "wiz:ai_intro" || data === "wiz:ai_retry") {
    await ack();
    if (data === "wiz:ai_retry" && (session.step || firstCandidate?.customCronTarget)) {
      await finishWizardStep(env, session);
    }
    return editPanel([
      `🤖 <b>AI 自然语言配置助手</b>`,
      `<b>在聊天框描述变更</b>，确认预览后生效。`,
      "",
      `<b>示例</b>`,
      `• <code>把小米商城改到每天早上 9 点 15</code>`,
      `• <code>暂停海底捞和滴滴</code>`,
      `• <code>把 XLHsy/v2ex-checkin 的 checkin.yml 加进来每晚 10 点跑，名字叫 V2EX</code>`,
      `• <code>怎么配置夸克网盘签到？</code>`,
    ].join("\n"), {
      inline_keyboard: [[
        callbackButton("🔑 绑定大模型 Key", "wiz:ai_menu"),
        callbackButton("⬅️ 返回控制中心", "panel:home"),
      ]],
    });
  }

  if (data === "wiz:set_pat") {
    if (chatType !== "private") {
      return ack("🔒 请在私聊绑定 GitHub PAT", true);
    }
    await ack();
    beginStep("awaiting_pat");
    await saveSession();

    return editPanel([
      `🔑 <b>第 1 步：绑定 GitHub Fine-grained PAT</b>`,
      "",
      `1. 在 <b>Repository access</b> 勾选要调度的仓库，或选 <code>All repositories</code>。`,
      `2. <b>Repository permissions</b> 仅授予 <b>Actions</b> → <code>Read and write</code>。`,
      `3. <b>在本私聊发送 <code>github_pat_...</code></b>。`,
      "",
      `🛡️ <i>密钥用 AES-256-GCM 加密存入 KV，并<b>尝试撤回原消息</b>。</i>`,
    ].join("\n"), {
      inline_keyboard: [
        [{
          text: "🔗 创建 Fine-grained PAT",
          url: "https://github.com/settings/personal-access-tokens/new",
        }],
        [callbackButton("❌ 取消返回", "wiz:cancel")],
      ],
    });
  }

  if (parts[0] === "wiz" && (wizardAction === "scan" || wizardAction === "page")) {
    const paginating = data !== "wiz:scan";
    let page = 1;
    if (paginating) {
      if (wizardAction === "page") {
        if (!taggedScan(4) || token !== token.toLowerCase()) return replyScanRetry();
      } else if (parts.length === 4) {
        if (
          scanArg !== firstCandidate?.scanToken ||
          !/^[0-9a-f]{8}$/i.test(scanArg) ||
          typeof firstCandidate?.scanSeq !== "number" ||
          !scanFresh
        ) {
          return replyScanRetry();
        }
      } else if (!legacyScan) {
        return replyScanRetry();
      }
      const pageText = wizardAction === "page" ? scanArg : token;
      page = Number(pageText);
      if (!firstCandidate?.scanToken || !/^[1-9]\d*$/.test(pageText) || !Number.isSafeInteger(page)) {
        return replyScanRetry();
      }
    }
    if (!env.GITHUB_PAT) return ack("请先绑定 GitHub PAT", true);

    await ack(page > 1 ? `🔍 正在扫描第 ${page} 页仓库...` : "🔍 正在扫描 GitHub 工作流...");
    const managedKeys = managedScanKeys(true);
    let scan: Awaited<ReturnType<typeof discoverUserWorkflows>>;
    try {
      scan = await discoverUserWorkflows({ pat: env.GITHUB_PAT, managedKeys, page, perPage: 12 });
    } catch {
      return replyScanRetry("❌ GitHub 仓库扫描失败，请重新扫描。", false);
    }

    const { candidates } = scan;
    const scanToken = paginating ? firstCandidate!.scanToken! : randomHex(4);
    const scanSeq = paginating ? firstCandidate?.scanSeq
      : firstCandidate ? (firstCandidate.scanSeq ?? 1) + 1 : 1;
    const scanExpiresAtMs = paginating ? firstCandidate?.scanExpiresAtMs : nowMs + CARD_LIFETIME_MS;
    const customCronTarget = firstCandidate?.customCronTarget;
    const cached = paginating ? allCands.filter(c => !c.emptyPage) : [];
    const indices = new Map(cached.map((c, i) => [scanCandidateKey(c), i]));
    const pageIndices = candidates.map(c => {
      const key = scanCandidateKey(c);
      const i = indices.get(key) ?? cached.length;
      cached[i] = { ...cached[i], ...c };
      indices.set(key, i);
      return i;
    });

    if (!paginating) clearWizardStep(session);
    if (!cached.length) cached.push({
      repo: "", repoPrivate: false, workflowName: "", workflowFile: "",
      defaultBranch: "", alreadyManaged: true, emptyPage: true,
    });
    cached[0] = {
      ...cached[0]!,
      scanToken,
      scanSeq,
      scanExpiresAtMs,
      scanMessageId: paginating ? firstCandidate?.scanMessageId : messageId,
      pickSeq: paginating ? firstCandidate?.pickSeq : 0,
      pickLegacy: paginating ? firstCandidate?.pickLegacy : undefined,
      customCronTarget,
    };
    session.scanCandidates = cached;
    session.scanPage = scan.page;
    session.scanHasMore = scan.hasMore;
    await saveSession();

    const unmanaged = candidates.filter(c => !c.alreadyManaged);
    const batchTargets = scanTargets(cached);
    const batchButton = (text: string, cron: string) =>
      callbackButton(text, `wiz:batchall:${scanToken}:${scanTargetDigest(batchTargets)}:${cron}`);
    const batchRows = batchTargets.length ? [
      [batchButton(`⚡ 08:30 纳管已扫描的 ${batchTargets.length} 项`, "30 8 * * *")],
      [batchButton("🌅 全部按 07:30", "30 7 * * *"), batchButton("🌙 全部按 22:00", "0 22 * * *")],
    ] : [];
    const buttons = candidates.slice(0, 12).map((c, i) => callbackButton(
      `${c.alreadyManaged ? "✅" : c.likelyCi ? "⚙️" : "➕"} ${c.repo.split("/")[1] || c.repo} (${c.workflowFile})`,
      `wiz:pick:${scanToken}:${pageIndices[i]}`,
    ));

    const pageRow: TelegramInlineKeyboardButton[] = [];
    if (scan.page > 1) {
      pageRow.push(callbackButton(`⬅️ 上一页 (第 ${scan.page - 1} 页)`, `wiz:scan:${scan.page - 1}:${scanToken}`));
    }
    if (scan.hasMore && scan.nextPage) {
      pageRow.push(callbackButton(`➡️ 下一页仓库 (第 ${scan.nextPage} 页)`, `wiz:scan:${scan.nextPage}:${scanToken}`));
    }

    const pageTag = scan.page > 1 || scan.hasMore ? `（第 ${scan.page} 页，扫描 ${scan.scannedRepos} 个仓库）` : "";
    return editPanel([
      `🔍 <b>仓库扫描结果</b>${pageTag}`,
      `本页发现 <b>${candidates.length}</b> 个 Actions 工作流，<b>${unmanaged.length}</b> 个待纳管。`,
      "",
      batchTargets.length
        ? `可单选或批量纳管 ${batchTargets.length} 项。`
        : candidates.length
          ? "✅ 本页已纳管，点任务可改时间。"
          : `ℹ️ 本页无 <code>.github/workflows/*.yml</code>，${scan.page > 1 ? "可翻页查看。" : "请确认 PAT 已授权对应仓库。"}`,
    ].join("\n"), {
      inline_keyboard: [
        ...batchRows,
        ...chunkButtons(buttons, 1),
        ...(pageRow.length ? [pageRow] : []),
        [rescanButton, callbackButton("⬅️ 返回配置向导", "wiz:home")],
      ],
    });
  }

  function scanTargetDigest(targets: readonly DiscoveredWorkflowCandidate[]): string {
    const bytes = new TextEncoder().encode(targets.map(c => JSON.stringify([c.repo.toLowerCase(), c.workflowFile, c.defaultBranch])).sort().join("\\n"));
    return (bytes.reduce((hash, byte) => Math.imul(hash ^ byte, 0x01000193), 0x811c9dc5) >>> 0).toString(16).padStart(8, "0");
  }

  if (data.startsWith("wiz:batchall:")) {
    const tagged = taggedScan(5);
    const cron = tagged ? cronArg : legacyScan && parts.length === 3 ? token : "";
    if (!cron) return replyScanRetry();
    const targets = scanTargets(allCands, managedScanKeys());
    if (tagged && (!/^[0-9a-f]{8}$/.test(scanArg ?? "") || scanArg !== scanTargetDigest(targets))) {
      return replyScanRetry("⚠️ 扫描结果已变，请使用最新页面或重新扫描。");
    }
    if (!targets.length) return ack("暂无待导入任务，请重新扫描", true);
    const usedIds = new Set(config.jobs.map(j => j.id));
    const jobsToUpsert = targets.map(c => buildJobFromCandidate(c, cron, usedIds));
    let nextCfg: HubConfig;
    try {
      ({ config: nextCfg } = await upsertManagedJobsBatchWithResult(env, jobsToUpsert, { mode: "discover" }));
    } catch (error) {
      return reportFailure("批量纳管", error);
    }
    const importedKeys = new Set(targets.map(scanCandidateKey));
    session.scanCandidates = allCands.map(c =>
      importedKeys.has(scanCandidateKey(c)) ? { ...c, alreadyManaged: true } : c,
    );
    await finishWizardStep(env, session);
    await ack(`🎉 已一键纳管 ${jobsToUpsert.length} 个仓库！`);
    return editPanel([
      `🎉 <b>批量纳管完成，共 ${jobsToUpsert.length} 个工作流</b>`,
      `⏱ 统一调度时间：<code>${escapeHtml(cron)}</code> (${escapeHtml(defaultTz)})`,
      "",
      ...jobsToUpsert.map(
        (j) => `• ✅ <b>${escapeHtml(j.name)}</b> (<code>${escapeHtml(j.repo)}</code>)`,
      ),
      "",
      `📦 共纳管 <b>${nextCfg.jobs.length}</b> 个任务，运行结果汇入早报。`,
    ].join("\n"), {
      inline_keyboard: [[
        callbackButton("🚀 运行全部任务", "confirm:runall"),
        callbackButton("🎛️ 打开控制中心", "panel:home"),
      ]],
    });
  }

  if (data.startsWith("wiz:pick:")) {
    const tagged = taggedScan(4);
    const pickIndex = tagged ? scanIndex : legacyScan ? decimalIndex(token) : NaN;
    const cand = readScanCandidate(session, pickIndex);
    if (!firstCandidate || !cand) return replyScanRetry();

    clearWizardStep(session);
    const pickToken = firstCandidate.scanToken ??= randomHex(4);
    firstCandidate.pickSeq = (firstCandidate.pickSeq ?? 0) + 1;
    firstCandidate.pickLegacy = !tagged;
    session.selectedCandidate = cand;
    await saveSession();
    await ack();
    const presetButton = (text: string, cron: string) =>
      callbackButton(text, `wiz:addcron:${pickToken}:${pickIndex}:${cron}`);

    return editPanel([
      `⏰ <b>第 2 步：选择每日运行时间</b>`,
      `📦 仓库：<code>${escapeHtml(cand.repo)}</code> ${cand.repoPrivate ? "🔒" : "🌐"}`,
      `📄 工作流：<code>${escapeHtml(cand.workflowFile)}</code> (${escapeHtml(cand.workflowName)})`,
      "",
      `按 <code>${escapeHtml(defaultTz)}</code> 选择时间。`,
    ].join("\n"), {
      inline_keyboard: [
        [presetButton("🌅 每天 07:30", "30 7 * * *"), presetButton("☀️ 每天 08:30 (推荐)", "30 8 * * *")],
        [presetButton("🕙 每天 10:00", "0 10 * * *"), presetButton("🕛 每天 12:30", "30 12 * * *")],
        [presetButton("🌙 每晚 22:00", "0 22 * * *"), callbackButton("✏️ 手动输入时间", `wiz:custom_cron:${pickToken}:${pickIndex}`)],
        [callbackButton("⬅️ 返回扫描列表", `wiz:page:${pickToken}:${session.scanPage ?? 1}`)],
      ],
    });
  }

  if (parts[0] === "wiz" && wizardAction === "custom_cron") {
    if (!taggedScan(4) || token !== token.toLowerCase()) return replyScanRetry();
    const cand = readScanCandidate(session, scanIndex);
    if (!firstCandidate || !cand) return replyScanRetry();
    const expiresAtMs = beginStep("awaiting_custom_cron");
    firstCandidate.pickLegacy = false;
    session.selectedCandidate = cand;
    firstCandidate.customCronTarget = { token, index: scanIndex, expiresAtMs };
    await saveSession();
    await ack();
    return editPanel(
      `✏️ <code>${escapeHtml(cand.repo)}</code> · <code>${escapeHtml(cand.workflowFile)}</code>\n回复 5 字段 Cron，如 <code>45 8 * * *</code>。间隔至少 5 分钟。`,
      cancelCronMarkup,
    );
  }

  if (data.startsWith("wiz:addcron:")) {
    const tagged = taggedScan(5);
    const cron = tagged ? cronArg : token;
    const cand = tagged ? readScanCandidate(session, scanIndex)
      : legacyScan && firstCandidate?.pickSeq === 1 && firstCandidate.pickLegacy === true
        ? session.selectedCandidate : undefined;
    if (!cand || !cron) return replyScanRetry();

    let job: JobConfig;
    try {
      job = await saveScannedJob(env, cand, cron);
    } catch (error) {
      return reportFailure("纳管", error);
    }
    const { id, name: displayName } = job;
    cand.alreadyManaged = true;
    if (!tagged) {
      const key = scanCandidateKey(cand);
      const cached = allCands.find(c => scanCandidateKey(c) === key);
      if (cached) cached.alreadyManaged = true;
    }
    await finishWizardStep(env, session);
    await ack(`✅ 已成功纳管 ${displayName}！`);
    return editPanel([
      `🎉 <b>纳管成功！</b>`,
      `• 名称：<b>${escapeHtml(displayName)}</b> (<code>${escapeHtml(id)}</code>)`,
      `• 仓库：<code>${escapeHtml(cand.repo)}</code>`,
      `• 定时：<code>${escapeHtml(cron)}</code> (${escapeHtml(defaultTz)})`,
      "",
      `运行结果将汇入早报。`,
    ].join("\n"), {
      inline_keyboard: [
        [
          callbackButton("⚡ 立即试跑一次", `run:${id}`),
          callbackButton("➕ 继续添加其他仓库", "wiz:scan"),
        ],
        [callbackButton("🎛️ 打开控制中心", "panel:home")],
      ],
    });
  }

  if (data === "wiz:ai_menu") {
    await ack();
    return editPanel([
      `🤖 <b>选择 AI 服务商</b>`,
      `内置解析免费。多步配置可选大模型（私聊绑定 API Key）。`,
    ].join("\n"), {
      inline_keyboard: [
        [
          callbackButton("🐋 DeepSeek", "wiz:aiprov:deepseek"),
          callbackButton("✨ Google Gemini", "wiz:aiprov:gemini"),
        ],
        [
          callbackButton("🟢 OpenAI", "wiz:aiprov:openai"),
          callbackButton("⚡ SiliconFlow", "wiz:aiprov:siliconflow"),
        ],
        [callbackButton("⬅️ 返回配置向导", "wiz:home")],
      ],
    });
  }

  if (data.startsWith("wiz:aiprov:")) {
    if (chatType !== "private") {
      return ack("🔒 请在私聊绑定 AI API Key", true);
    }
    const key = data.slice(11);
    const preset = AI_PROVIDER_PRESETS[key] ?? AI_PROVIDER_PRESETS.deepseek!;
    beginStep("awaiting_ai_key");
    session.aiProviderPreset = preset;
    await saveSession();
    await ack();
    return editPanel([
      `🔑 <b>绑定 ${escapeHtml(preset.name)} API Key</b>`,
      `默认接口：<code>${escapeHtml(preset.baseUrl)}</code>`,
      `默认模型：<code>${escapeHtml(preset.model)}</code>`,
      "",
      `请在本私聊发送 API Key。密钥用 AES-256-GCM 加密，并尝试撤回原消息。`,
    ].join("\n"), singleButton("❌ 取消", "wiz:cancel"));
  }

  if (data === "wiz:tz_menu") {
    await ack();
    return editPanel(
      `🌍 <b>选择默认时区</b>\n适用于未指定时区的任务。`,
      {
        inline_keyboard: [
          [
            callbackButton("🇨🇳 Asia/Shanghai (北京)", "wiz:settz:Asia/Shanghai"),
            callbackButton("🇯🇵 Asia/Tokyo (东京)", "wiz:settz:Asia/Tokyo"),
          ],
          [
            callbackButton("🌐 UTC (世界标准时)", "wiz:settz:UTC"),
            callbackButton("🇺🇸 America/Los_Angeles", "wiz:settz:America/Los_Angeles"),
          ],
          [callbackButton("⬅️ 返回配置向导", "wiz:home")],
        ],
      },
    );
  }

  if (data.startsWith("wiz:settz:")) {
    const nextTz = data.slice(10);
    try {
      validateTimeZone(nextTz);
    } catch {
      return ack("无效时区，请重新选择", true);
    }
    const dyn = await loadDynamicSettingsRaw(env);
    const nextDyn = await applyPendingLegacyMigration(env, dyn);
    nextDyn.defaultTimezone = nextTz;
    await saveDynamicSettings(env, nextDyn);

    const updatedCfg = normalizeAndValidateConfig({ ...config, timezone: nextTz }, nextTz);
    await env.STATE_KV.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(updatedCfg, null, 2));

    await ack(`🌍 默认时区已切换为 ${nextTz}`);
    const wiz = await renderSetupWizardHome({ ...env, DEFAULT_TIMEZONE: nextTz });
    return editPanel(wiz.html, wiz.markup);
  }

  if (data === "wiz:set_expiry") {
    beginStep("awaiting_expiry");
    await saveSession();
    await ack();
    return editPanel(
      `⏰ <b>GitHub PAT 到期日</b>\n回复 <code>YYYY-MM-DD</code>，早报提前 14 天提醒。回复 <code>clear</code> 关闭。`,
      singleButton("❌ 取消", "wiz:cancel"),
    );
  }

  if (data === "wiz:export") {
    await ack("📤 已生成配置 JSON");
    const jsonStr = JSON.stringify(config, null, 2);
    return editPanel([
      `📤 <b>任务配置备份（JSON）</b>`,
      `复制保存，可粘贴导入恢复。`,
      buildSafePreBlock(jsonStr, 3000),
    ].join("\n"), singleButton("⬅️ 返回配置向导", "wiz:home"));
  }

  if (data === "wiz:import") {
    beginStep("awaiting_import_json");
    await saveSession();
    await ack();
    return editPanel(
      `📥 <b>导入配置</b>\n粘贴完整的 <code>jobs.config.json</code>，校验后生效。`,
      singleButton("❌ 取消", "wiz:cancel"),
    );
  }

  if (data === "wiz:cancel") {
    await finishWizardStep(env, session);
    await ack("已取消");
    const wiz = await renderSetupWizardHome(env);
    return editPanel(wiz.html, wiz.markup);
  }

  if (parts[0] === "ai" && (wizardAction === "apply" || wizardAction === "cancel")) {
    const plan = session.pendingAiPlan;
    const legacy = parts.length === 2;
    const fresh = !!plan && typeof plan.createdAtMs === "number" &&
      nowMs >= plan.createdAtMs && nowMs - plan.createdAtMs <= CARD_LIFETIME_MS;
    const valid = fresh && !plan.canceled && (legacy
      ? wizardAction === "apply" && plan.planSeq === 1 && !plan.applied &&
        typeof plan.triggerMessageId === "number" && typeof messageId === "number" &&
        messageId > plan.triggerMessageId
      : parts.length === 3 && !!token && token === plan.planId && typeof plan.planSeq === "number");
    if (!plan || !valid) {
      await ack((legacy ? "旧版卡片" : "此确认卡片") + "已过期，请重新预览", true);
      return editPanel(
        "⚠️ <b>此确认卡片已失效</b>\n请重新发送指令生成预览。",
        {
          inline_keyboard: [[
            callbackButton("🔄 查看预览示例", "wiz:ai_retry"),
            callbackButton("🎛️ 返回控制中心", "panel:home"),
          ]],
        },
      );
    }

    const samePlan = (p?: PendingAiPlan) =>
      !!p &&
      p.planId === plan.planId &&
      p.planSeq === plan.planSeq &&
      p.createdAtMs === plan.createdAtMs;

    let notice = "✅ 此 AI 配置方案已应用。";
    if (wizardAction === "cancel") {
      const live = (await loadWizardSession(env)) as TelegramWizardSession;
      if (live.pendingAiPlan && samePlan(live.pendingAiPlan)) {
        live.pendingAiPlan = {
          ...live.pendingAiPlan,
          actions: [],
          applied: true,
          canceled: true,
          planSeq: plan.planSeq ?? 1,
        };
        await saveWizardSession(env, live);
      }
      if (!plan.applied) notice = "已放弃本次变更。";
    } else if (!plan.applied) {
      if (!Array.isArray(plan.actions) || !plan.actions.length) {
        return ack("没有待应用的变更方案", true);
      }
      try {
        const applied = await applyAiConfigPlan(env, plan);
        notice = `✅ AI 配置已生效（共更新 ${applied.appliedCount} 项）`;
      } catch (error) {
        const hint = error && typeof error === "object" && "status" in error &&
          (error.status === 400 || error.status === 409)
          ? "" : "（可能已部分写入，可再次确认以重试）";
        return reportFailure("AI 配置应用", error, homeKeys(), hint);
      }
      plan.applied = true;
      const live = (await loadWizardSession(env)) as TelegramWizardSession;
      if (live.pendingAiPlan && samePlan(live.pendingAiPlan)) {
        live.pendingAiPlan.applied = true;
        await saveWizardSession(env, live);
      }
    }
    await ack(notice);
    const home = await renderHomeDashboardHtml(env, nowMs);
    return editPanel(`<b>${escapeHtml(notice)}</b>\n\n${home.html}`, homeKeys());
  }

  if (data === "panel:sync") {
    const syncRes = await syncActiveBatchesNow(env, nowMs);
    await ack(
      syncRes.completedBatches > 0
        ? `✅ 已结算 ${syncRes.completedBatches} 个批次，战报将定时推送`
        : "✅ 状态已实时同步",
    );
    const home = await renderHomeDashboardHtml(env, nowMs);
    return editPanel(home.html, homeKeys());
  }

  if (data === "panel:digest" || data === "panel:digest:force") {
    await ack("⏳ 正在汇总各仓库最新结果...");
    const digestHtml = await generateLiveDigestHtml(env, nowMs, data === "panel:digest:force");
    return editPanel(digestHtml, {
      inline_keyboard: [[
        callbackButton("🔄 强制重抓日志", "panel:digest:force"),
        callbackButton("⬅️ 返回控制中心", "panel:home"),
      ]],
    });
  }

  if (data === "menu:logs") {
    await ack();
    const state = await loadHubState(env);
    const buttons = config.jobs.map((j) => {
      const ok = state.latestRuns[j.id]?.conclusion === "success";
      return callbackButton(`${ok ? "📜" : "🔎"} ${j.name}`, `log:${j.id}`);
    });
    return editPanel(
      `📜 <b>日志末尾</b>\n选择任务查看输出。`,
      { inline_keyboard: [...chunkButtons(buttons, 2), [callbackButton("⬅️ 返回控制中心", "panel:home")]] },
    );
  }

  if (data.startsWith("log:")) {
    const job = config.jobs.find((j) => j.id === data.slice(4));
    if (!job) return ack("❌ 任务不存在", true);
    await ack(`📜 正在拉取 ${job.name} 日志...`);
    const card = await renderJobLogCard({ env, config, job, maxLines: 22, defaultTz });
    return editPanel(card.html, card.markup);
  }

  if (data === "menu:run") {
    await ack();
    const buttons = config.jobs
      .filter((j) => j.enabled !== false)
      .map((j) => callbackButton(`⚡ ${j.name}`, `run:${j.id}`));
    return editPanel(
      `⚡ <b>手动触发任务（workflow_dispatch）</b>\n选择单个任务或全部运行。`,
      {
        inline_keyboard: [
          ...chunkButtons(buttons, 2),
          [callbackButton("🚀 一键触发全部启用任务", "confirm:runall")],
          [callbackButton("⬅️ 返回控制中心", "panel:home")],
        ],
      },
    );
  }

  if (data === "confirm:runall") {
    await ack();
    const count = config.jobs.filter((j) => j.enabled !== false).length;
    return editPanel(
      `⚠️ <b>运行全部 ${count} 个任务？</b>\n完成后推送汇总。`,
      {
        inline_keyboard: [[
          callbackButton(`✅ 确认触发全部 (${count}项)`, "act:runall"),
          callbackButton("❌ 取消", "menu:run"),
        ]],
      },
    );
  }

  if (data === "act:runall" || data.startsWith("run:")) {
    const isAll = data === "act:runall";
    const jobId = isAll ? "" : data.slice(4);
    const targets = isAll
      ? config.jobs.filter((j) => j.enabled !== false)
      : config.jobs.filter((j) => j.id === jobId);

    if (!targets.length) return ack("❌ 未找到目标任务", true);
    await ack("🚀 正在下发触发请求...");
    const res = await runTelegramBatch(env, targets, nowMs);
    return editPanel(formatManualBatchSummary(res), {
      inline_keyboard: [[
        callbackButton("🔄 立即同步结果", "panel:sync"),
        callbackButton("⬅️ 返回控制中心", "panel:home"),
      ]],
    });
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

    await ack(toastMsg);
    const buttons = config.jobs.map((j) =>
      callbackButton(`${pausedSet.has(j.id) ? "⏸️ 已暂停" : "🟢 启用中"} · ${j.name}`, `tog:${j.id}`),
    );
    return editPanel(
      `⏸️ <b>定时调度</b>\n点选任务以暂停或恢复。`,
      { inline_keyboard: [...chunkButtons(buttons, 2), [callbackButton("⬅️ 返回控制中心", "panel:home")]] },
    );
  }

  if (data === "act:keepalive") {
    await ack("🛡️ 正在巡检工作流活跃状态...");
    const sweep = await runKeepAliveSweep(env, config, nowMs);
    const { checkedOfTotal, status, extraText } = formatKeepAliveSummary(sweep, "将在后续分批巡检");
    return editPanel(
      `🛡️ <b>60 天防休眠巡检完成</b>\n本批检查 <b>${checkedOfTotal}</b> 个工作流，${status}${extraText}`,
      singleButton("⬅️ 返回控制中心", "panel:home"),
    );
  }

  if (data.startsWith("rec:cat:")) {
    await ack();
    const view = renderCatalogCategoryView(data.slice(8), workerOrigin, env.TRIGGER_SECRET, chatType);
    return editPanel(view.html, view.markup);
  }

  if (data.startsWith("rec:item:")) {
    await ack();
    const detail = renderCatalogItemDetail(data.slice(9), workerOrigin, env.TRIGGER_SECRET, chatType);
    return editPanel(detail.html, detail.markup);
  }

  await ack();
}

function formatKeepAliveSummary(
  sweep: Awaited<ReturnType<typeof runKeepAliveSweep>>,
  nextHint: string,
) {
  const rescuedNames = sweep.rescued.map(({ repo }) => `<code>${escapeHtml(repo)}</code>`).join(", ");
  let status = `本次检查的 ${sweep.checkedCount} 个工作流无需唤醒（正常或已手动停用）`;
  if (sweep.rescued.length > 0) {
    status = `已自动唤醒：${rescuedNames}`;
  } else if (sweep.failedCount > 0) {
    status = sweep.failedCount >= sweep.checkedCount
      ? "本次检查全部失败，请稍后重试"
      : "部分工作流检查失败，其余无需唤醒";
  }

  const extras: string[] = [];
  if (sweep.failedCount > 0) extras.push(`${sweep.failedCount} 个检查失败`);
  if (sweep.remainingCount > 0) extras.push(`剩余 ${sweep.remainingCount} 个${nextHint}`);
  return {
    checkedOfTotal: `${sweep.checkedCount}/${sweep.totalTargets}`,
    status,
    rescuedNames,
    extraText: extras.length > 0 ? `\n（${extras.join("；")}）` : "",
  };
}

function groupSecretBlockedHtml(
  kind: "GitHub PAT" | "AI API Key",
  secretLabel: "Token" | "密钥",
  deleted: boolean,
): string {
  const label = secretLabel === "Token" ? " Token" : secretLabel;
  const guidance = deleted
    ? `原消息已撤回。请立即吊销${label}，在<b>私聊</b>重新绑定。`
    : `撤回失败，请<b>立即手动删除原消息</b>并吊销${label}，在私聊重新绑定。`;
  return `🔒 <b>群组或频道无法绑定 ${kind}</b>\n${guidance}`;
}

async function interceptSecretMessage(
  env: AppEnv,
  chatId: string,
  messageId?: number,
): Promise<void> {
  const deleted = messageId !== undefined
    ? await deleteTelegramMessage(env, chatId, messageId)
    : false;
  await sendTelegramHtml(
    env,
    buildSecretInterceptedHtml(deleted),
    chatId,
    singleButton("🧭 打开 /setup 配置向导", "wiz:home"),
  );
}

async function handleConversationalInput(params: {
  text: string;
  messageId: number;
  chatId: string;
  chatType?: string;
  env: AppEnv;
  workerOrigin?: string;
  nowMs?: number;
}): Promise<void> {
  const { text, messageId, chatId, chatType, env, nowMs = Date.now() } = params;
  const session: TelegramWizardSession = await loadWizardSession(env);
  async function reply(html: string, markup?: TelegramInlineKeyboardMarkup): Promise<void> {
    await sendTelegramHtml(env, html, chatId, markup);
  }

  if (session.step === "awaiting_pat") {
    const deleted = await deleteTelegramMessage(env, chatId, messageId);
    if (chatType !== "private") {
      return reply(groupSecretBlockedHtml("GitHub PAT", "Token", deleted));
    }

    const candidatePat = text.trim();
    const check = await verifyGitHubPat(candidatePat);
    if (!check.ok) {
      const retryHint = deleted
        ? "原消息已撤回。请确认 Actions: Read and write 权限后重发。"
        : "撤回失败，请立即手动删除原消息。确认 Actions: Read and write 权限后重发。";
      return reply(
        `❌ <b>GitHub PAT 验证失败</b>（${escapeHtml(check.error || "无效 Token")}）。\n${retryHint}`,
        singleButton("❌ 退出绑定", "wiz:cancel"),
      );
    }

    const dyn = await loadDynamicSettingsRaw(env);
    const nextDyn = await applyPendingLegacyMigration(env, dyn, new Set(["encryptedGithubPat"]));
    try {
      nextDyn.encryptedGithubPat = await encryptSecretValue(env, candidatePat);
    } catch (err) {
      return reply(`❌ ${wizardErrorHtml(err)}`);
    }
    nextDyn.githubLogin = check.login;
    nextDyn.initialized = true;
    nextDyn.setupToken = undefined;
    await saveDynamicSettings(env, nextDyn);
    await deleteBootstrapSetupTokenBestEffort(env);
    await finishWizardStep(env, session);

    const deleteNote = deleted
      ? "。原消息已撤回。"
      : "。撤回失败，请立即手动删除原消息。";
    return reply(
      `✅ <b>GitHub PAT 已验证并加密保存</b>\n账号：<code>@${escapeHtml(check.login || "github")}</code>${deleteNote}\n可扫描仓库导入任务。`,
      {
        inline_keyboard: [[
          callbackButton("🔍 立即扫描我的 GitHub 仓库", "wiz:scan"),
          callbackButton("🧭 返回向导", "wiz:home"),
        ]],
      },
    );
  }

  if (session.step === "awaiting_ai_key") {
    const deleted = await deleteTelegramMessage(env, chatId, messageId);
    if (chatType !== "private") {
      return reply(groupSecretBlockedHtml("AI API Key", "密钥", deleted));
    }

    const apiKey = text.trim();
    const preset = session.aiProviderPreset ?? AI_PROVIDER_PRESETS.deepseek!;
    const dyn = await loadDynamicSettingsRaw(env);
    const nextDyn = await applyPendingLegacyMigration(env, dyn, new Set(["encryptedAiApiKey"]));
    try {
      nextDyn.encryptedAiApiKey = await encryptSecretValue(env, apiKey);
    } catch (err) {
      return reply(`❌ ${wizardErrorHtml(err)}`);
    }
    nextDyn.aiBaseUrl = preset.baseUrl;
    nextDyn.aiModel = preset.model;
    await saveDynamicSettings(env, nextDyn);
    await finishWizardStep(env, session);

    const deleteNote = deleted
      ? "。原消息已撤回，可直接发送调度需求。"
      : "。撤回失败，请立即手动删除原消息。";
    return reply(
      `✅ <b>已绑定 ${escapeHtml(preset.name)} (${escapeHtml(preset.model)})！</b>\n密钥已 AES-256-GCM 加密存储${deleteNote}`,
      singleButton("🎛️ 打开控制中心", "panel:home"),
    );
  }

  if (isSensitiveSecretInput(text)) {
    return interceptSecretMessage(env, chatId, messageId);
  }

  if (session.step === "awaiting_expiry") {
    const val = text.trim();
    const dyn = await loadDynamicSettingsRaw(env);
    const nextDyn = await applyPendingLegacyMigration(env, dyn);
    if (val.toLowerCase() === "clear") {
      nextDyn.patExpiresAt = "";
    } else if (!/^\d{4}-\d{2}-\d{2}$/.test(val) || !Number.isFinite(Date.parse(val))) {
      return reply(`⚠️ 日期格式不正确，请输入 <code>YYYY-MM-DD</code>（如 <code>2027-03-01</code>）：`);
    } else {
      nextDyn.patExpiresAt = val;
    }
    await saveDynamicSettings(env, nextDyn);
    await finishWizardStep(env, session);
    return reply(
      `✅ PAT 到期预警已更新为：<code>${escapeHtml(nextDyn.patExpiresAt || "已关闭")}</code>`,
      singleButton("🧭 返回配置向导", "wiz:home"),
    );
  }

  if (session.step === "awaiting_import_json") {
    let validated: HubConfig;
    try {
      validated = await replaceManagedConfig(env, JSON.parse(text.trim()));
    } catch (error) {
      return reply(`❌ 配置导入失败：<code>${wizardErrorHtml(error)}</code>`, singleButton("❌ 取消导入", "wiz:cancel"));
    }
    await finishWizardStep(env, session);
    return reply(
      `✅ <b>配置导入成功！</b>当前共纳管 <b>${validated.jobs.length}</b> 个任务。`,
      singleButton("🎛️ 查看控制中心", "panel:home"),
    );
  }

  const first = session.scanCandidates?.[0];
  const target = first?.customCronTarget;
  if (session.step === "awaiting_custom_cron" || target) {
    const candidate = target && readScanCandidate(session, target.index);
    if (
      !candidate || !target || session.step !== "awaiting_custom_cron" ||
      target.token !== first?.scanToken || typeof first?.scanExpiresAtMs !== "number" ||
      nowMs > first.scanExpiresAtMs || typeof target.expiresAtMs !== "number" ||
      nowMs > target.expiresAtMs ||
      (["repo", "workflowFile", "defaultBranch"] as const).some(
        (key) => candidate[key] !== session.selectedCandidate?.[key],
      )
    ) {
      await finishWizardStep(env, session);
      return reply(staleScanMessage, scanRetryMarkup);
    }
    const cron = text.trim();
    let job: JobConfig;
    try {
      validateCustomCron(cron);
      job = await saveScannedJob(env, candidate, cron);
    } catch (error) {
      return reply(`❌ ${wizardErrorHtml(error)}`, cancelCronMarkup);
    }
    candidate.alreadyManaged = true;
    await finishWizardStep(env, session);
    return reply(
      `✅ 已纳管 <b>${escapeHtml(job.name)}</b>（<code>${escapeHtml(job.id)}</code>），Cron：<code>${escapeHtml(job.cron)}</code>`,
      {
        inline_keyboard: [[
          callbackButton("⚡ 立即试跑一次", `run:${job.id}`),
          callbackButton("🎛️ 查看控制中心", "panel:home"),
        ]],
      },
    );
  }

  await previewAiPlan(env, session, text, chatId, nowMs, messageId);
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
  const send = (html: string, markup?: TelegramInlineKeyboardMarkup) =>
    sendTelegramHtml(env, html, chatId, markup);
  const sendSetup = async () => {
    const wiz = await renderSetupWizardHome(env);
    return send(wiz.html, wiz.markup);
  };

  if (isSensitiveSecretInput(commandText)) {
    return interceptSecretMessage(env, chatId, messageId);
  }

  const parts = commandText.trim().split(/\s+/);
  const rawCmd = (parts[0] ?? "").toLowerCase();
  const cmd = rawCmd.split("@")[0] ?? "";
  const args = parts.slice(1);

  const config = await loadHubConfig(env);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";

  if (cmd === "/setup") {
    await sendSetup();
    return;
  }

  if (cmd === "/start" || cmd === "/panel" || cmd === "/menu" || cmd === "/status") {
    if (!env.GITHUB_PAT) {
      await sendSetup();
      return;
    }
    const home = await renderHomeDashboardHtml(env, nowMs);
    await send(home.html, buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET, chatType));
    return;
  }

  if (cmd === "/ai") {
    const prompt = args.join(" ").trim();
    if (!prompt) {
      await send(
        `🤖 <b>AI 一句话配置</b>\n• <code>把小米商城改到每天早上 9 点 15</code>\n• <code>暂停海底捞</code>`,
      );
      return;
    }
    if (isSensitiveSecretInput(prompt)) {
      return interceptSecretMessage(env, chatId, messageId);
    }
    const session: TelegramWizardSession = await loadWizardSession(env);
    await previewAiPlan(env, session, prompt, chatId, nowMs, messageId, true);
    return;
  }
  if (cmd === "/export") {
    await send(`📤 <b>当前任务配置 JSON</b>\n${buildSafePreBlock(JSON.stringify(config, null, 2), 3200)}`);
    return;
  }

  if (cmd === "/help") {
    const jobIds = config.jobs.map((j) => `<code>${escapeHtml(j.id)}</code>`).join(", ");
    const helpHtml = [
      `🤖 <b>action-cron-hub 三模式配置与控制指令</b>`,
      "",
      `<b>1️⃣ 配置向导</b>`,
      `• /setup — 绑定 PAT、扫描仓库、设时区`,
      `• /panel — 控制中心`,
      "",
      `<b>2️⃣ AI 自然语言配置</b>`,
      `• 直接发送「暂停海底捞」或 <code>/ai ...</code>`,
      "",
      `<b>3️⃣ 手动控制</b>`,
      `• /digest — 汇总最新运行结果`,
      `• /explore — 推荐签到库`,
      `• /run <code>&lt;id|all&gt; [k=v]</code> · /logs <code>&lt;id&gt;</code> · /pause · /resume`,
      `• /add · /remove · /export（JSON 备份） · /keepalive`,
      "",
      `📦 当前已托管（${config.jobs.length}）：${jobIds || "暂无"}`,
    ].join("\n");
    await send(helpHtml, buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET, chatType));
    return;
  }

  if (cmd === "/digest") {
    const digestHtml = await generateLiveDigestHtml(env, nowMs, args[0] === "force");
    await send(digestHtml, {
      inline_keyboard: [[
        callbackButton("🔄 强制重抓日志", "panel:digest:force"),
        callbackButton("🎛️ 打开控制中心", "panel:home"),
      ]],
    });
    return;
  }

  if (cmd === "/explore") {
    const view = renderCatalogCategoryView("all", workerOrigin, env.TRIGGER_SECRET, chatType);
    await send(view.html, view.markup);
    return;
  }

  if (cmd === "/add") {
    if (args.length < 4) {
      await send(
        `⚠️ <b>用法</b>：<code>/add &lt;任务ID&gt; &lt;显示名称&gt; &lt;owner/repo&gt; &lt;workflow.yml&gt; [分 时 日 月 周]</code>\n示例：<code>/add v2ex V2EX签到 XLHsy/v2ex-checkin checkin.yml 30 8 * * *</code>`,
      );
      return;
    }
    const [id, name, repo, workflow, ...cronParts] = args as [
      string, string, string, string, ...string[],
    ];
    const cron = cronParts.length >= 5 ? cronParts.slice(0, 5).join(" ") : "30 8 * * *";
    try {
      await upsertManagedJob(env, {
        id,
        name,
        repo,
        workflow,
        cron,
        keepAlive: true,
        maxRetries: 1,
      });
      await send(
        `✅ 已成功纳管任务 <b>${escapeHtml(name)}</b> (<code>${escapeHtml(id)}</code>)\n仓库：<code>${escapeHtml(repo)}</code> · 定时：<code>${escapeHtml(cron)}</code>`,
        singleButton("🎛️ 查看最新面板", "panel:home"),
      );
    } catch (err) {
      await send(`❌ 添加失败：<code>${wizardErrorHtml(err)}</code>`);
    }
    return;
  }

  if (cmd === "/remove") {
    const targetId = args[0]?.trim();
    if (!targetId) {
      await send(`⚠️ 用法：<code>/remove &lt;任务ID&gt;</code>`);
      return;
    }
    const res = await removeManagedJob(env, targetId);
    const action = res.removed ? "🗑️ 已移除任务" : "❌ 未找到任务";
    await send(`${action} <code>${escapeHtml(targetId)}</code>。`);
    return;
  }

  if (cmd === "/pause" || cmd === "/resume") {
    const targetId = args[0]?.trim();
    if (!targetId) {
      await send(`⚠️ 用法：<code>${cmd} &lt;任务ID&gt;</code>`);
      return;
    }

    const job = config.jobs.find((j) => j.id === targetId);
    if (!job) {
      await send(`❌ 未找到任务 <code>${escapeHtml(targetId)}</code>。用 /panel 查看任务 ID。`);
      return;
    }

    const state = await loadHubState(env);
    const pausedSet = new Set(state.pausedJobs);
    const pausing = cmd === "/pause";
    if (pausing) {
      pausedSet.add(targetId);
    } else {
      pausedSet.delete(targetId);
    }
    state.pausedJobs = Array.from(pausedSet);
    await saveHubState(env, state, nowMs);

    const action = pausing ? "⏸️ 已暂停" : "▶️ 已恢复";
    await send(`${action} <b>${escapeHtml(job.name)}</b> (<code>${escapeHtml(job.id)}</code>) 的定时调度。`);
    return;
  }

  if (cmd === "/run") {
    const targetArg = args[0]?.trim();
    if (!targetArg) {
      await send(`⚠️ 用法：<code>/run &lt;任务ID | all&gt; [key=value ...]</code>，也可用 /panel 触发。`);
      return;
    }

    const extraInputs = parseKeyValueArgs(args.slice(1));
    const targets =
      targetArg.toLowerCase() === "all"
        ? config.jobs.filter((j) => j.enabled !== false)
        : config.jobs.filter((j) => j.id === targetArg);

    if (targets.length === 0) {
      await send(`❌ 未找到任务 <code>${escapeHtml(targetArg)}</code>。用 /panel 查看任务 ID。`);
      return;
    }

    const result = await runTelegramBatch(
      env, targets, nowMs, Object.keys(extraInputs).length > 0 ? extraInputs : undefined,
    );
    await send(formatManualBatchSummary(result), {
      inline_keyboard: [[
        callbackButton("🔄 立即同步结果", "panel:sync"),
        callbackButton("🎛️ 控制中心", "panel:home"),
      ]],
    });
    return;
  }

  if (cmd === "/logs") {
    const targetId = args[0]?.trim();
    if (!targetId) {
      await send(`⚠️ 用法：<code>/logs &lt;任务ID&gt; [行数]</code>`);
      return;
    }

    const job = config.jobs.find((j) => j.id === targetId);
    if (!job) {
      await send(`❌ 未找到任务 <code>${escapeHtml(targetId)}</code>。`);
      return;
    }

    const requestedLines = Number(args[1] ?? 20);
    const maxLines = Number.isInteger(requestedLines)
      ? Math.min(Math.max(requestedLines, 5), 50)
      : 20;

    const card = await renderJobLogCard({ env, config, job, maxLines, defaultTz });
    await send(card.html, card.markup);
    return;
  }

  if (cmd === "/keepalive") {
    if (!env.GITHUB_PAT) {
      await send(`❌ 未配置 <code>GITHUB_PAT</code>，请发送 /setup 绑定。`);
      return;
    }
    const sweep = await runKeepAliveSweep(env, config, nowMs);
    const { checkedOfTotal, rescuedNames, status, extraText } = formatKeepAliveSummary(
      sweep,
      "可用 /keepalive 继续，或等待自动巡检",
    );
    const msg = sweep.rescued.length > 0
      ? `🛡️ 保活巡检 ${checkedOfTotal} 项，已自动唤醒 ${rescuedNames}${extraText}`
      : `🛡️ 保活巡检 <b>${checkedOfTotal}</b> 项，${status}。${extraText}`;
    await send(msg);
    return;
  }

  await send(`🤔 未知命令 <code>${escapeHtml(cmd)}</code>。用 /panel 打开面板，或用 /setup 配置。`);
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
  const ok = () => Response.json({ ok: true });
  const logErr = (event: string) => (err: unknown) =>
    console.error(JSON.stringify({ event, error: err instanceof Error ? err.message : String(err) }));

  const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  const staticWebhookSecret = rawEnv.TG_WEBHOOK_SECRET?.trim();
  if (staticWebhookSecret && !(await verifySecretToken(headerSecret, staticWebhookSecret))) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const effectiveEnv = await resolveEffectiveEnv(rawEnv, { allowMigration: false });
  if (!staticWebhookSecret && !(await verifySecretToken(headerSecret, effectiveEnv.TG_WEBHOOK_SECRET))) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const bodyRes = await readJsonBody(request, { maxBytes: 128 * 1024 });
  if (!bodyRes.ok) {
    return bodyRes.response;
  }

  const workerOrigin = new URL(request.url).origin;
  const update = bodyRes.data as unknown as TelegramUpdate;
  const nowMs = Date.now();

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
      return ok();
    }

    ctx.waitUntil(
      processTelegramCallback(cb, effectiveEnv, workerOrigin, nowMs).catch(logErr("telegram_callback_error")),
    );
    return ok();
  }

  const message = update.message;
  if (
    !message ||
    typeof message !== "object" ||
    Array.isArray(message) ||
    !message.chat ||
    typeof message.chat !== "object"
  ) {
    return ok();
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
              ? "原消息已撤回。"
              : "撤回失败，请<b>立即手动删除原消息</b>。";
            return sendTelegramHtml(
              effectiveEnv,
              [
                "⚠️ <b>请在私聊中认主。</b>",
                revoked
                  ? "🔒 已记录对此认主码的撤销。"
                  : "⚠️ 暂未能保存认主码的撤销状态。",
                deleteNote,
                "用初始化令牌重绑 Bot，或在网页控制台生成新认主链接，打开后在私聊点 Start。",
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
        return ok();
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
            const home = await renderHomeDashboardHtml(claimedEnv, nowMs);
            await sendTelegramHtml(
              claimedEnv,
              `🎉 <b>认主成功！已绑定 Chat ID <code>${escapeHtml(incomingChatId)}</code> 为唯一管理员。</b>\n\n${home.html}`,
              incomingChatId,
              buildHomeKeyboard(workerOrigin, claimedEnv.TRIGGER_SECRET, chatType),
            );
          } else {
            await sendTelegramHtml(
              claimedEnv,
              [
                "🎉 <b>认主成功！你是本实例的唯一管理员。</b>",
                `• 绑定 Chat ID：<code>${escapeHtml(incomingChatId)}</code>`,
                "• 网页初始化入口已锁定。",
                "",
                "先绑定 PAT，再扫描仓库。",
              ].join("\n"),
              incomingChatId,
            );
            const wiz = await renderSetupWizardHome(claimedEnv);
            await sendTelegramHtml(claimedEnv, wiz.html, incomingChatId, wiz.markup);
          }
        })().catch(logErr("telegram_claim_error")),
      );
      return ok();
    }
  }

  if (trimmedText === undefined) return ok();

  if (!effectiveEnv.TG_CHAT_ID || incomingChatId !== String(effectiveEnv.TG_CHAT_ID).trim()) {
    console.warn(
      JSON.stringify({
        event: "telegram_unauthorized_chat",
        chatId: incomingChatId,
      }),
    );
    return ok();
  }

  let task: Promise<void>;
  if (trimmedText.startsWith("/")) {
    task = isSensitiveSecretInput(trimmedText)
      ? interceptSecretMessage(effectiveEnv, incomingChatId, message.message_id)
      : processTelegramCommand(
          trimmedText,
          incomingChatId,
          effectiveEnv,
          workerOrigin,
          nowMs,
          chatType,
          message.message_id,
        );
  } else {
    task = handleConversationalInput({
      text: trimmedText,
      messageId: message.message_id,
      chatId: incomingChatId,
      chatType,
      env: effectiveEnv,
      workerOrigin,
      nowMs,
    });
  }
  ctx.waitUntil(task.catch(logErr("telegram_message_error")));
  return ok();
}
