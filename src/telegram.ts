import { loadHubConfig, loadHubState, saveHubState } from "./config";
import { formatLocalDateTime } from "./cron";
import { verifySecretToken } from "./crypto";
import { fetchRunLogTail, getLatestWorkflowRun } from "./github";
import { runKeepAliveSweep, triggerManualBatch } from "./scheduler";
import type { ActiveBatch, AppEnv, HubConfig, JobRunTracker, TelegramUpdate } from "./types";

const TELEGRAM_MAX_CHUNK_CHARS = 3800;

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

function splitMessageByLines(text: string, maxLen = TELEGRAM_MAX_CHUNK_CHARS): string[] {
  if (text.length <= maxLen) {
    return [text];
  }

  const chunks: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= maxLen) {
      current = candidate;
    } else {
      if (current) {
        chunks.push(current);
      }
      current = line.length <= maxLen ? line : line.slice(0, maxLen);
    }
  }
  if (current) {
    chunks.push(current);
  }
  return chunks;
}

export async function sendTelegramHtml(
  env: AppEnv,
  html: string,
  targetChatId?: string,
): Promise<boolean> {
  const botToken = env.TG_BOT_TOKEN;
  const chatId = targetChatId || env.TG_CHAT_ID;
  if (!botToken || !chatId) {
    return false;
  }

  const endpoint = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const chunks = splitMessageByLines(html);
  let allOk = true;

  for (const chunk of chunks) {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: chunk,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });

    if (!resp.ok) {
      await resp.body?.cancel();
      // Fallback to stripped plain text if HTML entity layout ever overflows mid-tag
      const fallbackResp = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: chunk.replace(/<[^>]+>/g, ""),
          disable_web_page_preview: true,
        }),
      });
      allOk = allOk && fallbackResp.ok;
      await fallbackResp.body?.cancel();
    } else {
      await resp.body?.cancel();
    }
  }

  return allOk;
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
    `📊 汇总：成功 <b>${succeeded.length}</b> / 共 <b>${batch.items.length}</b> 项（总历时 ${formatDurationSeconds(batchSpanSec)}）`,
  ];

  if (failed.length > 0) {
    lines.push("", `❌ <b>异常任务（${failed.length}）</b>`);
    for (const item of failed) {
      const retryBadge = item.retryCount > 0 ? ` · 已重试 ${item.retryCount} 次` : "";
      const nameHtml = item.htmlUrl
        ? `<a href="${escapeHtml(item.htmlUrl)}"><b>${escapeHtml(item.jobName)}</b></a>`
        : `<b>${escapeHtml(item.jobName)}</b>`;
      lines.push(`• ❌ ${nameHtml} — <code>${describeFailureReason(item)}${retryBadge}</code>`);

      const detail = (item.logSummary || item.errorDetail || "").trim();
      if (detail) {
        const clipped = detail.slice(-420);
        lines.push(`<pre>${escapeHtml(clipped)}</pre>`);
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
          lines.push(`   <code>${escapeHtml(sLine.slice(0, 120))}</code>`);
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

export async function processTelegramCommand(
  commandText: string,
  chatId: string,
  env: AppEnv,
  nowMs = Date.now(),
): Promise<void> {
  const parts = commandText.trim().split(/\s+/);
  const rawCmd = (parts[0] ?? "").toLowerCase();
  const cmd = rawCmd.split("@")[0] ?? "";
  const args = parts.slice(1);

  const config = await loadHubConfig(env);
  const defaultTz = config.timezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai";

  if (cmd === "/start" || cmd === "/help") {
    const jobIds = config.jobs.map((j) => `<code>${escapeHtml(j.id)}</code>`).join(", ");
    const helpHtml = [
      `🤖 <b>action-cron-hub 交互控制台</b>`,
      "",
      `<b>可用命令：</b>`,
      `• /status — 查看所有任务实时状态与最近结果`,
      `• /run <code>&lt;id|all&gt; [k=v]</code> — 立即手动触发指定或全部任务`,
      `• /logs <code>&lt;id&gt; [行数]</code> — 拉取最近一次运行的末尾日志`,
      `• /pause <code>&lt;id&gt;</code> — 临时暂停某任务的定时调度`,
      `• /resume <code>&lt;id&gt;</code> — 恢复某任务的定时调度`,
      `• /keepalive — 立即巡检并唤醒 60 天休眠工作流`,
      "",
      `📦 已托管任务（${config.jobs.length}）：${jobIds || "暂无"}`,
    ].join("\n");
    await sendTelegramHtml(env, helpHtml, chatId);
    return;
  }

  if (cmd === "/status") {
    const state = await loadHubState(env);
    const pausedSet = new Set(state.pausedJobs);
    const runningIds = new Set<string>();
    for (const batch of state.activeBatches) {
      for (const item of batch.items) {
        if (item.status === "dispatched" || item.status === "running") {
          runningIds.add(item.jobId);
        }
      }
    }

    const lines: string[] = [
      `📊 <b>任务总览（${config.jobs.length} 项）</b>`,
      `🕒 当前时间：<code>${formatLocalDateTime(nowMs, defaultTz)} (${escapeHtml(defaultTz)})</code>`,
      "",
    ];

    for (const job of config.jobs) {
      const isPaused = !job.enabled || pausedSet.has(job.id);
      const isRunning = runningIds.has(job.id);
      const latest = state.latestRuns[job.id];

      let icon = "⚪";
      let statusLabel = "尚无记录";
      if (isRunning) {
        icon = "⏳";
        statusLabel = "正在运行中...";
      } else if (isPaused) {
        icon = "⏸️";
        statusLabel = "已暂停定时";
      } else if (latest) {
        const timeStr = formatLocalDateTime(Date.parse(latest.finishedAt), defaultTz);
        if (latest.status === "completed" && latest.conclusion === "success") {
          icon = "✅";
          statusLabel = `${timeStr} (${formatDurationSeconds(latest.durationSeconds)})`;
        } else {
          icon = "❌";
          statusLabel = `${timeStr} (${latest.conclusion || latest.status})`;
        }
      }

      const titleHtml = latest?.htmlUrl
        ? `<a href="${escapeHtml(latest.htmlUrl)}"><b>${escapeHtml(job.name)}</b></a>`
        : `<b>${escapeHtml(job.name)}</b>`;

      lines.push(
        `${icon} ${titleHtml} [<code>${escapeHtml(job.id)}</code>]\n   ⏱ <code>${escapeHtml(job.cron)}</code> · ${escapeHtml(statusLabel)}`,
      );
    }

    await sendTelegramHtml(env, lines.join("\n"), chatId);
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
        `❌ 未找到任务 <code>${escapeHtml(targetId)}</code>。发送 /status 查看有效任务 ID。`,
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
        `⚠️ 用法：<code>/run &lt;任务ID | all&gt; [key=value ...]</code>`,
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
        `❌ 未找到任务 <code>${escapeHtml(targetArg)}</code>。发送 /status 查看所有任务 ID。`,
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

    if (!env.GITHUB_PAT) {
      await sendTelegramHtml(env, `❌ 未配置 <code>GITHUB_PAT</code> Secret。`, chatId);
      return;
    }

    const requestedLines = Number(args[1] ?? 20);
    const maxLines = Number.isInteger(requestedLines)
      ? Math.min(Math.max(requestedLines, 5), 50)
      : 20;

    const latestRun = await getLatestWorkflowRun({
      pat: env.GITHUB_PAT,
      repo: job.repo,
      workflow: job.workflow,
    });

    if (!latestRun) {
      await sendTelegramHtml(
        env,
        `ℹ️ <b>${escapeHtml(job.name)}</b> 暂无 GitHub Actions 运行记录。`,
        chatId,
      );
      return;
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

    const timeStr = formatLocalDateTime(Date.parse(latestRun.created_at), defaultTz);
    const bodyText = (logTail || "（暂无可提取的标准输出日志）").slice(-3200);

    const msg = [
      `📜 <b>${escapeHtml(job.name)}</b> 最近日志`,
      `🔗 <a href="${escapeHtml(latestRun.html_url)}">Run #${latestRun.id}</a> · <code>${escapeHtml(statusBadge)}</code> · <code>${timeStr}</code>`,
      `<pre>${escapeHtml(bodyText)}</pre>`,
    ].join("\n");

    await sendTelegramHtml(env, msg, chatId);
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
    `🤔 未知命令 <code>${escapeHtml(cmd)}</code>，发送 /help 查看支持的指令。`,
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

  const update = (await request.json()) as TelegramUpdate;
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

  // Acknowledge webhook fast and execute GitHub/Telegram API work in background
  ctx.waitUntil(
    processTelegramCommand(message.text, incomingChatId, env).catch((err: unknown) => {
      console.error(
        JSON.stringify({
          event: "telegram_command_error",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }),
  );

  return Response.json({ ok: true });
}
