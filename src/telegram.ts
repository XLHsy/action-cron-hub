import { CATALOG_CATEGORIES, RECOMMENDED_ACTIONS } from "./catalog";
import { loadHubConfig, loadHubState, saveHubState } from "./config";
import { formatLocalDateTime } from "./cron";
import { verifySecretToken } from "./crypto";
import { fetchRunLogTail, getLatestWorkflowRun } from "./github";
import { removeManagedJob, upsertManagedJob } from "./job-store";
import {
  generateLiveDigestHtml,
  runKeepAliveSweep,
  syncActiveBatchesNow,
  triggerManualBatch,
} from "./scheduler";
import type {
  ActiveBatch,
  AppEnv,
  HubConfig,
  JobConfig,
  JobRunTracker,
  TelegramCallbackQuery,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
  TelegramUpdate,
} from "./types";

const TELEGRAM_MAX_CHUNK_CHARS = 3800;

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Truncates raw text BEFORE HTML escaping so `<pre>...</pre>` never exceeds Telegram's
 * 4096-char limit even when log lines contain many `<`, `>`, or `&` characters.
 */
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

/**
 * Splits large HTML reports at top-level `\n\n` or `\n• ` item boundaries so `<pre>`
 * and `<a>` tags are never severed mid-element.
 */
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
    if (isLast && replyMarkup) {
      payload.reply_markup = replyMarkup;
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
      if (isLast && replyMarkup) {
        fallbackPayload.reply_markup = replyMarkup;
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

async function editOrSendTelegramPanel(params: {
  env: AppEnv;
  chatId: string;
  messageId?: number;
  html: string;
  replyMarkup?: TelegramInlineKeyboardMarkup;
}): Promise<void> {
  const botToken = params.env.TG_BOT_TOKEN;
  if (!botToken) return;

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
          reply_markup: params.replyMarkup,
        }),
      },
    );

    if (editResp.ok) {
      await editResp.body?.cancel();
      return;
    }

    const errText = await editResp.text();
    // Telegram returns 400 "message is not modified" when clicking Refresh with unchanged state
    if (errText.includes("message is not modified")) {
      return;
    }
  }

  await sendTelegramHtml(params.env, params.html, params.chatId, params.replyMarkup);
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
): TelegramInlineKeyboardButton[][] {
  if (!workerOrigin || !workerOrigin.startsWith("https://")) {
    return [];
  }
  const url = triggerSecret
    ? `${workerOrigin}/#key=${encodeURIComponent(triggerSecret)}`
    : `${workerOrigin}/`;
  return [[{ text: "🌐 打开可视化控制台 & 推荐签到广场", url }]];
}

function buildHomeKeyboard(
  workerOrigin?: string,
  triggerSecret?: string,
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
        { text: "🛡️ 60天保活巡检", callback_data: "act:keepalive" },
      ],
      [{ text: "🌟 推荐 Check-in Actions 精选库", callback_data: "rec:cat:all" }],
      ...buildWebConsoleRow(workerOrigin, triggerSecret),
    ],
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
      const timeStr = formatLocalDateTime(Date.parse(latest.finishedAt), defaultTz).slice(5);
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

    const titleHtml = latest?.htmlUrl
      ? `<a href="${escapeHtml(latest.htmlUrl)}"><b>${escapeHtml(job.name)}</b></a>`
      : `<b>${escapeHtml(job.name)}</b>`;

    itemLines.push(
      `${icon} ${titleHtml} <code>[${escapeHtml(job.id)}]</code> · <code>${escapeHtml(job.cron)}</code> · ${escapeHtml(statusLabel)}`,
    );
  }

  const lines = [
    `🎛️ <b>action-cron-hub 控制中心</b>`,
    `🕒 <code>${formatLocalDateTime(nowMs, defaultTz)} (${escapeHtml(defaultTz)})</code>`,
    `📈 正常 <b>${okCount}</b>  |  ⏳ 运行 <b>${runningCount}</b>  |  ⏸️ 暂停 <b>${pausedCount}</b>  |  ❌ 异常 <b>${failCount}</b>`,
    "",
    ...(itemLines.length > 0 ? itemLines : ["ℹ️ 暂无托管任务，点击下方「推荐库」或使用 /add 添加。"]),
    "",
    `💡 <i>直接点击下方按钮即可查日志、单跑任务、看汇总早报或逛签到库：</i>`,
  ];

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
    return `\n🚨 <b>GitHub PAT 已过期 ${Math.abs(daysLeft)} 天（${escapeHtml(trimmed)}），请立即更新 GITHUB_PAT！</b>`;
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

  const batchSpanSec = Math.max(0, (nowMs - Date.parse(batch.createdAt)) / 1000);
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
      const nameHtml = item.htmlUrl
        ? `<a href="${escapeHtml(item.htmlUrl)}"><b>${escapeHtml(item.jobName)}</b></a>`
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

      const nameHtml = item.htmlUrl
        ? `<a href="${escapeHtml(item.htmlUrl)}"><b>${escapeHtml(item.jobName)}</b></a>`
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
  const markup: TelegramInlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: "🔄 刷新日志", callback_data: `log:${params.job.id}` },
        { text: "🚀 立即重跑此项", callback_data: `run:${params.job.id}` },
      ],
      [
        { text: "📜 返回日志列表", callback_data: "menu:logs" },
        { text: "⬅️ 主面板", callback_data: "panel:home" },
      ],
    ],
  };

  if (!params.env.GITHUB_PAT) {
    return { html: `❌ 未配置 <code>GITHUB_PAT</code> Secret。`, markup };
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
    maxLines: params.maxLines,
    forDigest: false,
  });

  const statusBadge =
    latestRun.status === "completed"
      ? latestRun.conclusion === "success"
        ? "✅ success"
        : `❌ ${latestRun.conclusion ?? "failed"}`
      : `⏳ ${latestRun.status}`;

  const timeStr = formatLocalDateTime(Date.parse(latestRun.created_at), params.defaultTz);
  const bodyText = logTail || "（暂无可提取的标准输出日志，可能仍在排队启动中）";

  const html = [
    `📜 <b>${escapeHtml(params.job.name)}</b> 最近运行日志`,
    `🔗 <a href="${escapeHtml(latestRun.html_url)}">Run #${latestRun.id}</a> · <code>${escapeHtml(statusBadge)}</code> · <code>${timeStr}</code>`,
    buildSafePreBlock(bodyText, 2800),
  ].join("\n");

  return { html, markup };
}

function renderCatalogCategoryView(
  catKey: string,
  workerOrigin?: string,
  triggerSecret?: string,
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
    `👇 <i>点击上方分类切换，或点击具体项目查看配置教程与一键接入命令：</i>`,
  ];

  return {
    html: lines.join("\n"),
    markup: {
      inline_keyboard: [
        ...chunkButtons(catTabs, 3),
        ...chunkButtons(itemButtons, 2),
        ...buildWebConsoleRow(workerOrigin, triggerSecret),
        [{ text: "⬅️ 返回控制中心", callback_data: "panel:home" }],
      ],
    },
  };
}

function renderCatalogItemDetail(
  itemId: string,
  workerOrigin?: string,
  triggerSecret?: string,
): { html: string; markup: TelegramInlineKeyboardMarkup } {
  const item = RECOMMENDED_ACTIONS.find((a) => a.id === itemId) ?? RECOMMENDED_ACTIONS[0]!;
  const secretsText = item.secretsNeeded.map((s) => `<code>${escapeHtml(s)}</code>`).join(", ");
  const addCmdExample = `/add ${item.suggestedId} ${item.name.split("（")[0]!.replace(/\s+/g, "")} 你的用户名/${item.upstreamRepo.split("/")[1]} ${item.suggestedWorkflow} ${item.suggestedCron}`;

  const lines = [
    `${item.icon} <b>${escapeHtml(item.name)}</b> · <code>${escapeHtml(item.stars)}</code>`,
    `📦 上游仓库：<a href="${escapeHtml(item.repoUrl)}">${escapeHtml(item.upstreamRepo)}</a>`,
    `⏱ 推荐定时：<code>${escapeHtml(item.suggestedCron)}</code> (Asia/Shanghai)`,
    `🔑 所需 Secret：${secretsText}`,
    "",
    `📝 <b>功能简介</b>：${escapeHtml(item.description)}`,
    `💡 <b>接入指南</b>：${escapeHtml(item.setupTip)}`,
    "",
    `⚡ <b>Fork 后发一条指令即可纳管（或打开网页端一键导入）：</b>`,
    `<code>${escapeHtml(addCmdExample)}</code>`,
  ];

  if (item.starterYaml) {
    lines.push("", `📄 <b>极简免写推送 Workflow 模板：</b>`, buildSafePreBlock(item.starterYaml, 1200));
  }

  return {
    html: lines.join("\n"),
    markup: {
      inline_keyboard: [
        [{ text: "🔗 在 GitHub 打开上游仓库（去 Fork）", url: item.repoUrl }],
        ...buildWebConsoleRow(workerOrigin, triggerSecret),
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
  const messageId = cb.message?.message_id;
  if (!chatId) return;

  const config = await loadHubConfig(env);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";

  if (data === "panel:home") {
    await answerCallbackToast(env, cb.id);
    const home = await renderHomeDashboardHtml(env, nowMs);
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: home.html,
      replyMarkup: buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET),
    });
    return;
  }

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
      replyMarkup: buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET),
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
    const buttons: TelegramInlineKeyboardButton[] = config.jobs.map((j) => {
      const ok = state.latestRuns[j.id]?.conclusion === "success";
      return {
        text: `${ok ? "📜" : "🔎"} ${j.name}`,
        callback_data: `log:${j.id}`,
      };
    });
    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: `📜 <b>选择要查看末尾日志的任务</b>\n点击任意任务即可直接提取干净运行输出（免打开 GitHub 网页）：`,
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
    const buttons: TelegramInlineKeyboardButton[] = config.jobs
      .filter((j) => j.enabled !== false)
      .map((j) => ({
        text: `⚡ ${j.name}`,
        callback_data: `run:${j.id}`,
      }));

    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: `⚡ <b>手动触发任务（workflow_dispatch）</b>\n点击单个任务立即发车，或点击底部一键全跑：`,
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
    });

    if (!res.ok) {
      await answerCallbackToast(env, cb.id, `❌ 触发失败: ${res.error}`, true);
      return;
    }

    const okCount = res.batch.items.filter((i) => i.status === "dispatched").length;
    const names = targets.map((t) => escapeHtml(t.name)).join("、");
    await answerCallbackToast(env, cb.id, `🚀 已触发 ${okCount}/${targets.length} 个任务！`);

    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: [
        `🚀 <b>已成功下发 ${okCount}/${targets.length} 个任务</b>`,
        `📦 任务：${names}`,
        "",
        `⏳ 任务已在 GitHub 云端排队执行，你可以稍等片刻点击「🔄 刷新同步」立即拉取结果，或等待定时心跳自动发战报。`,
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
    const buttons: TelegramInlineKeyboardButton[] = config.jobs.map((j) => {
      const paused = pausedSet.has(j.id);
      return {
        text: `${paused ? "⏸️ 已暂停" : "🟢 启用中"} · ${j.name}`,
        callback_data: `tog:${j.id}`,
      };
    });

    await editOrSendTelegramPanel({
      env,
      chatId,
      messageId,
      html: `⏸️ <b>定时调度开关管理</b>\n点击任意任务即可在「🟢 启用中」与「⏸️ 已暂停」之间实时切换（秒级写入 KV，无需重部署）：`,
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
    await answerCallbackToast(env, cb.id, "🛡️ 正在巡检全部工作流活跃状态...");
    const sweep = await runKeepAliveSweep(env, config, nowMs);
    const rescuedNames = sweep.rescued.map((r) => `<code>${escapeHtml(r.repo)}</code>`).join(", ");
    const html =
      sweep.rescued.length > 0
        ? `🛡️ <b>60 天防休眠巡检完成</b>\n共检查 <b>${sweep.checkedCount}</b> 个工作流，已自动唤醒：${rescuedNames}`
        : `🛡️ <b>60 天防休眠巡检完成</b>\n共检查 <b>${sweep.checkedCount}</b> 个工作流，全部处于 <code>active</code> 活跃状态，无休眠风险！`;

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
    const view = renderCatalogCategoryView(catKey, workerOrigin, env.TRIGGER_SECRET);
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
    const detail = renderCatalogItemDetail(itemId, workerOrigin, env.TRIGGER_SECRET);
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

export async function processTelegramCommand(
  commandText: string,
  chatId: string,
  env: AppEnv,
  workerOrigin?: string,
  nowMs = Date.now(),
): Promise<void> {
  const parts = commandText.trim().split(/\s+/);
  const rawCmd = (parts[0] ?? "").toLowerCase();
  const cmd = rawCmd.split("@")[0] ?? "";
  const args = parts.slice(1);

  const config = await loadHubConfig(env);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";

  if (cmd === "/start" || cmd === "/panel" || cmd === "/menu" || cmd === "/status") {
    const home = await renderHomeDashboardHtml(env, nowMs);
    await sendTelegramHtml(
      env,
      home.html,
      chatId,
      buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET),
    );
    return;
  }

  if (cmd === "/help") {
    const jobIds = config.jobs.map((j) => `<code>${escapeHtml(j.id)}</code>`).join(", ");
    const helpHtml = [
      `🤖 <b>action-cron-hub 交互控制台指令集</b>`,
      "",
      `• /panel 或 /status — 呼出可视化按钮总控面板`,
      `• /digest — 立即拉取全部仓库最新结果生成 N 合 1 战报`,
      `• /explore — 浏览精选高星 Check-in Actions 推荐库`,
      `• /run <code>&lt;id|all&gt; [k=v]</code> — 手动触发任务（支持传参）`,
      `• /logs <code>&lt;id&gt; [行数]</code> — 查看指定任务末尾干净日志`,
      `• /pause <code>&lt;id&gt;</code> &amp; /resume <code>&lt;id&gt;</code> — 暂停或恢复任务`,
      `• /add <code>&lt;id&gt; &lt;名称&gt; &lt;owner/repo&gt; &lt;wf.yml&gt; [cron]</code> — 动态新增任务`,
      `• /remove <code>&lt;id&gt;</code> — 移除动态托管任务`,
      `• /keepalive — 立即巡检并唤醒 60 天休眠工作流`,
      "",
      `📦 当前已托管（${config.jobs.length}）：${jobIds || "暂无"}`,
    ].join("\n");
    await sendTelegramHtml(
      env,
      helpHtml,
      chatId,
      buildHomeKeyboard(workerOrigin, env.TRIGGER_SECRET),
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
    const view = renderCatalogCategoryView("all", workerOrigin, env.TRIGGER_SECRET);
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
      await upsertManagedJob(env, {
        id,
        name,
        repo,
        workflow,
        cron,
        keepAlive: true,
        maxRetries: 1,
      });
      await sendTelegramHtml(
        env,
        `✅ 已成功纳管任务 <b>${escapeHtml(name)}</b> (<code>${escapeHtml(id)}</code>)\n仓库：<code>${escapeHtml(repo)}</code> · 定时：<code>${escapeHtml(cron)}</code>`,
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
    });

    if (!result.ok) {
      await sendTelegramHtml(
        env,
        `❌ 触发失败：<code>${escapeHtml(result.error || "未知错误")}</code>`,
        chatId,
      );
      return;
    }

    const succeededCount = result.batch.items.filter((i) => i.status === "dispatched").length;
    const names = targets.map((t) => escapeHtml(t.name)).join("、");
    await sendTelegramHtml(
      env,
      `🚀 已触发 <b>${succeededCount}/${targets.length}</b> 个任务（${names}）。\n全部执行完毕后将自动推送汇总战报！`,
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
      await sendTelegramHtml(env, `❌ 未配置 <code>GITHUB_PAT</code> Secret。`, chatId);
      return;
    }
    const sweep = await runKeepAliveSweep(env, config, nowMs);
    const rescuedNames = sweep.rescued.map((r) => `<code>${escapeHtml(r.repo)}</code>`).join(", ");
    const msg =
      sweep.rescued.length > 0
        ? `🛡️ 保活巡检完成（共检查 ${sweep.checkedCount} 个工作流），已自动重新激活：${rescuedNames}`
        : `🛡️ 保活巡检完成：共检查 <b>${sweep.checkedCount}</b> 个工作流，全部处于活跃状态。`;
    await sendTelegramHtml(env, msg, chatId);
    return;
  }

  await sendTelegramHtml(
    env,
    `🤔 未知命令 <code>${escapeHtml(cmd)}</code>，发送 /panel 打开按钮面板或 /help 查看指令。`,
    chatId,
  );
}

export async function handleTelegramWebhook(
  request: Request,
  env: AppEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  const authorized = await verifySecretToken(headerSecret, env.TG_WEBHOOK_SECRET);
  if (!authorized) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const workerOrigin = new URL(request.url).origin;
  const update = (await request.json()) as TelegramUpdate;

  // 1. Handle Inline Keyboard Button Callback Queries
  if (update.callback_query) {
    const cb = update.callback_query;
    const cbChatId = cb.message?.chat ? String(cb.message.chat.id) : "";
    if (!env.TG_CHAT_ID || cbChatId !== String(env.TG_CHAT_ID).trim()) {
      return Response.json({ ok: true });
    }

    ctx.waitUntil(
      processTelegramCallback(cb, env, workerOrigin).catch((err: unknown) => {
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

  // 2. Handle Slash Commands & Messages
  const message = update.message;
  if (!message?.text || !message.chat) {
    return Response.json({ ok: true });
  }

  const incomingChatId = String(message.chat.id);
  if (!env.TG_CHAT_ID || incomingChatId !== String(env.TG_CHAT_ID).trim()) {
    console.warn(
      JSON.stringify({
        event: "telegram_unauthorized_chat",
        chatId: incomingChatId,
      }),
    );
    return Response.json({ ok: true });
  }

  if (!message.text.trim().startsWith("/")) {
    return Response.json({ ok: true });
  }

  ctx.waitUntil(
    processTelegramCommand(message.text, incomingChatId, env, workerOrigin).catch(
      (err: unknown) => {
        console.error(
          JSON.stringify({
            event: "telegram_command_error",
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      },
    ),
  );

  return Response.json({ ok: true });
}
