import { parseNaturalTimeToCron } from "./ai-config";
import { CATALOG_CATEGORIES, RECOMMENDED_ACTIONS } from "./catalog";
import {
  isSensitiveSecretInput,
  readJsonBody,
  sanitizeHttpsUrl,
  verifySecretToken,
} from "./crypto";
import { buildSafePreBlock, escapeHtml, sendTelegramHtml } from "./telegram";
import type {
  AppEnv,
  TelegramCallbackQuery,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
  TelegramUpdate,
} from "./types";

const DEFAULT_PUBLIC_REPO = "https://github.com/XLHsy/action-cron-hub";
const MAX_PROBE_RESPONSE_BYTES = 16 * 1024;
const MAX_HEALTH_VERSION_LENGTH = 32;

export const GUIDE_BOT_COMMANDS = [
  { command: "start", description: "🚀 打开 3 分钟零命令行部署引导" },
  { command: "deploy", description: "⚡ 一键部署到 Cloudflare Workers 教程" },
  { command: "explore", description: "🌟 逛逛精选高星 Check-in Actions 推荐库" },
  { command: "cron", description: "⏱️ 中文自然语言转 Cron 表达式小工具" },
  { command: "check", description: "🩺 体检我刚部署好的 Worker 网址" },
];

function getRepoUrl(env: AppEnv): string {
  const safe = sanitizeHttpsUrl(env.PUBLIC_REPO_URL);
  return (safe || DEFAULT_PUBLIC_REPO).replace(/\/+$/, "");
}

function getDeployButtonUrl(env: AppEnv): string {
  return `https://deploy.workers.cloudflare.com/?url=${encodeURIComponent(getRepoUrl(env))}`;
}

function chunkRows(
  buttons: TelegramInlineKeyboardButton[],
  cols = 2,
): TelegramInlineKeyboardButton[][] {
  const rows: TelegramInlineKeyboardButton[][] = [];
  for (let i = 0; i < buttons.length; i += cols) {
    rows.push(buttons.slice(i, i + cols));
  }
  return rows;
}

async function deleteMsgSafe(env: AppEnv, chatId: string, messageId: number): Promise<boolean> {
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

async function answerCb(
  env: AppEnv,
  callbackQueryId: string,
  text?: string,
): Promise<void> {
  if (!env.TG_BOT_TOKEN) return;
  const resp = await fetch(
    `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/answerCallbackQuery`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: callbackQueryId, text }),
    },
  );
  await resp.body?.cancel();
}

async function editOrSend(params: {
  env: AppEnv;
  chatId: string;
  messageId?: number;
  html: string;
  markup: TelegramInlineKeyboardMarkup;
}): Promise<void> {
  if (params.env.TG_BOT_TOKEN && params.messageId && params.html.length <= 3800) {
    const resp = await fetch(
      `https://api.telegram.org/bot${params.env.TG_BOT_TOKEN}/editMessageText`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: params.chatId,
          message_id: params.messageId,
          text: params.html,
          parse_mode: "HTML",
          disable_web_page_preview: true,
          reply_markup: params.markup,
        }),
      },
    );
    if (resp.ok) {
      await resp.body?.cancel();
      return;
    }
    const errText = await resp.text();
    if (errText.includes("message is not modified")) return;
  }
  await sendTelegramHtml(params.env, params.html, params.chatId, params.markup);
}

function isSafePublicProbeUrl(rawUrl: string): { origin: string } | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== "443") return null;

    // Reject trailing-dot hostnames outright (e.g. `127.0.0.1.`, `localhost.`, `example.workers.dev.`)
    // as well as single-label, loopback, private, and numeric IP hostnames.
    const host = parsed.hostname.toLowerCase();
    if (!host || host.endsWith(".") || !host.includes(".")) return null;
    if (host.split(".").some((label) => !label)) return null;
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.endsWith(".home.arpa") ||
      host.endsWith(".lan") ||
      host.includes(":") ||
      /^(?:0x[0-9a-f]+|0[0-7]*|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]*|\d+)){1,3}$/i.test(host)
    ) {
      return null;
    }
    return { origin: `https://${host}` };
  } catch {
    return null;
  }
}

async function cancelBodySafely(resp: Response): Promise<void> {
  if (resp.body && !resp.bodyUsed) {
    await resp.body.cancel().catch(() => {});
  }
}

async function readBoundedJsonObject(
  resp: Response,
  maxBytes: number,
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; reason: "too_large" | "invalid_json" }
> {
  const contentLength = resp.headers.get("Content-Length");
  if (contentLength !== null) {
    const trimmed = contentLength.trim();
    if (/^\d+$/.test(trimmed) && Number(trimmed) > maxBytes) {
      await cancelBodySafely(resp);
      return { ok: false, reason: "too_large" };
    }
  }

  let rawBytes: Uint8Array;
  if (resp.body) {
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: "too_large" };
        }
        chunks.push(value);
      }
    } catch {
      return { ok: false, reason: "invalid_json" };
    } finally {
      reader.releaseLock();
    }
    rawBytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      rawBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    rawBytes = new Uint8Array(0);
  }

  try {
    const parsed = JSON.parse(new TextDecoder("utf-8").decode(rawBytes)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "invalid_json" };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
}

function renderGuideHome(env: AppEnv): {
  html: string;
  markup: TelegramInlineKeyboardMarkup;
} {
  const repoUrl = getRepoUrl(env);
  const deployUrl = getDeployButtonUrl(env);
  return {
    html: [
      "👋 <b>欢迎来到 action-cron-hub 开源部署引导助手！</b>",
      "",
      "<code>action-cron-hub</code> 是一款 <b>100% 跑在 Cloudflare 免费额度</b> 的 GitHub Actions 定时任务管家，帮你解决：",
      "• ⏰ 告别原生 <code>schedule</code> 早高峰晚点与漏跑",
      "• 📰 N 个签到/备份仓库合并为 <b>1 条早报</b>（以后写脚本无需再写推送代码）",
      "• 🛡️ 60 天无提交仓库自动保活防休眠 + 失败自动重跑",
      "• 🤖 手机 TG 内自动扫库纳管 & AI 一句话改定时",
      "",
      "🔒 <i>隐私承诺：本引导机器人绝不索要你的任何 GitHub PAT 或 Cloudflare 密钥，所有配置均由你自己独立部署的免费 Worker 独占保管！</i>",
    ].join("\n"),
    markup: {
      inline_keyboard: [
        [
          { text: "🚀 3 分钟零命令行部署教程", callback_data: "guide:step:1" },
          { text: "🌟 逛逛精选签到库", callback_data: "guide:cat:all" },
        ],
        [
          { text: "🩺 体检我刚部署的网址", callback_data: "guide:probe_tip" },
          { text: "⏱️ 中文转 Cron 小工具", callback_data: "guide:cron_tip" },
        ],
        [{ text: "⚡ 一键部署到 Cloudflare Workers", url: deployUrl }],
        [{ text: "📦 访问 GitHub 开源仓库 (点个 Star ⭐)", url: repoUrl }],
      ],
    },
  };
}

function renderGuideStep(
  step: number,
  env: AppEnv,
): { html: string; markup: TelegramInlineKeyboardMarkup } {
  const deployUrl = getDeployButtonUrl(env);

  if (step === 1) {
    return {
      html: [
        "🧭 <b>第 1/3 步：申请你的专属 Telegram 机器人（30 秒）</b>",
        "",
        "1. 点击下方按钮打开官方 <b>@BotFather</b>；",
        "2. 发送 <code>/newbot</code>，给机器人起个名字（如 <i>我的签到管家</i>）和英文用户名（必须以 <code>bot</code> 结尾）；",
        "3. 复制生成的 <b>Bot Token</b>（形如 <code>123456789:AAH...</code>）备用。",
        "",
        "⚠️ <i>请妥善保管该 Token，千万不要发到本公共引导机器人里，等第 3 步填到你自己部署好的网页里即可！</i>",
      ].join("\n"),
      markup: {
        inline_keyboard: [
          [{ text: "🤖 打开 @BotFather 创建机器人", url: "https://t.me/BotFather" }],
          [
            { text: "⬅️ 返回首页", callback_data: "guide:home" },
            { text: "下一步：一键部署 Cloudflare ➡️", callback_data: "guide:step:2" },
          ],
        ],
      },
    };
  }

  if (step === 2) {
    return {
      html: [
        "⚡ <b>第 2/3 步：一键部署到你的免费 Cloudflare 账号（1 分钟）</b>",
        "",
        "完全<b>不需要安装 Node.js 或敲任何命令行</b>：",
        "1. 点击下方 <b>「⚡ 一键部署到 Cloudflare」</b>；",
        "2. 登录你的 GitHub 与 Cloudflare 账号，Cloudflare 会自动帮你克隆仓库、创建 <code>STATE_KV</code> 存储并部署上线；",
        "3. 部署完成后记下你自己的专属网址（形如 <code>https://action-cron-hub.你的名字.workers.dev</code>）。",
      ].join("\n"),
      markup: {
        inline_keyboard: [
          [{ text: "⚡ 一键部署到 Cloudflare Workers", url: deployUrl }],
          [
            { text: "⬅️ 上一步", callback_data: "guide:step:1" },
            { text: "下一步：网页 1 键激活并认主 ➡️", callback_data: "guide:step:3" },
          ],
        ],
      },
    };
  }

  return {
    html: [
      "🎉 <b>第 3/3 步：同页 1 次激活并批量勾选仓库（30 秒）</b>",
      "",
      "1. 用浏览器打开第 2 步生成的 <code>https://action-cron-hub.xxx.workers.dev</code>；",
      "2. 在初始化页粘贴 <b>GitHub Fine-grained PAT</b>（和可选的 <b>Bot Token</b>），点击 <b>「⚡ 一键激活并自动扫描仓库」</b>；",
      "3. 当页会自动列出你所有的工作流并默认勾好日常任务，点 <b>「🚀 一键批量纳管」</b> 即可一次全部导入（若绑定了 Bot，顺手点绿色链接回 TG 点 Start 认主即可，或在 TG 发 <code>/setup</code> 一键批量纳管）！",
      "",
      "💡 <i>也可以直接把仓库链接丢给 Antigravity / Codex / Claude Code 一句话自动部署；不确定是否上线成功？把你的 <code>https://...workers.dev</code> 发给我秒做体检！</i>",
    ].join("\n"),
    markup: {
      inline_keyboard: [
        [
          { text: "⬅️ 上一步", callback_data: "guide:step:2" },
          { text: "🌟 去挑几个签到项目", callback_data: "guide:cat:all" },
        ],
        [{ text: "🏠 返回引导首页", callback_data: "guide:home" }],
      ],
    },
  };
}

function renderGuideCatalog(catKey: string): {
  html: string;
  markup: TelegramInlineKeyboardMarkup;
} {
  const items =
    catKey === "all"
      ? RECOMMENDED_ACTIONS
      : RECOMMENDED_ACTIONS.filter((a) => a.category === catKey);

  const catTabs: TelegramInlineKeyboardButton[] = CATALOG_CATEGORIES.map((c) => ({
    text: c.key === catKey ? `• ${c.label} •` : c.label,
    callback_data: `guide:cat:${c.key}`,
  }));
  const itemBtns: TelegramInlineKeyboardButton[] = items.map((it) => ({
    text: `${it.icon} ${it.name.split("（")[0]}`,
    callback_data: `guide:item:${it.id}`,
  }));

  return {
    html: [
      "🌟 <b>精选高星 Check-in & 自动化 Actions 推荐库</b>",
      "部署完 <code>action-cron-hub</code> 后，以下开源项目 Fork 即可秒级纳管：",
      "",
      ...items.map(
        (it) =>
          `${it.icon} <b>${escapeHtml(it.name)}</b> (<code>${escapeHtml(it.stars)}</code>)\n   └ ${escapeHtml(it.description.slice(0, 52))}...`,
      ),
    ].join("\n"),
    markup: {
      inline_keyboard: [
        ...chunkRows(catTabs, 3),
        ...chunkRows(itemBtns, 2),
        [{ text: "🏠 返回引导首页", callback_data: "guide:home" }],
      ],
    },
  };
}

function renderGuideCatalogItem(
  itemId: string,
  env: AppEnv,
): { html: string; markup: TelegramInlineKeyboardMarkup } {
  const item =
    RECOMMENDED_ACTIONS.find((a) => a.id === itemId) ?? RECOMMENDED_ACTIONS[0]!;
  const safeRepoUrl = sanitizeHttpsUrl(item.repoUrl);
  const lines = [
    `${item.icon} <b>${escapeHtml(item.name)}</b> · <code>${escapeHtml(item.stars)}</code>`,
    `📦 上游仓库：${safeRepoUrl ? `<a href="${escapeHtml(safeRepoUrl)}">${escapeHtml(item.upstreamRepo)}</a>` : escapeHtml(item.upstreamRepo)}`,
    `⏱ 推荐定时：<code>${escapeHtml(item.suggestedCron)}</code> (Asia/Shanghai)`,
    `🔑 所需 Secret：${item.secretsNeeded.map((s) => `<code>${escapeHtml(s)}</code>`).join(", ")}`,
    "",
    `📝 <b>简介</b>：${escapeHtml(item.description)}`,
    `💡 <b>用法</b>：${escapeHtml(item.setupTip)}`,
  ];
  if (item.starterYaml) {
    lines.push("", "📄 <b>免写推送 Workflow 模板：</b>", buildSafePreBlock(item.starterYaml, 1200));
  }
  return {
    html: lines.join("\n"),
    markup: {
      inline_keyboard: [
        ...(safeRepoUrl ? [[{ text: "🔗 打开 GitHub 仓库（去 Fork）", url: safeRepoUrl }]] : []),
        [{ text: "⚡ 一键部署我的专属调度管家", url: getDeployButtonUrl(env) }],
        [
          { text: "⬅️ 返回精选库", callback_data: `guide:cat:${item.category}` },
          { text: "🏠 引导首页", callback_data: "guide:home" },
        ],
      ],
    },
  };
}

async function probeDeployedWorker(rawUrl: string): Promise<{
  html: string;
  markup: TelegramInlineKeyboardMarkup;
}> {
  const parsed = isSafePublicProbeUrl(rawUrl);
  if (!parsed) {
    return {
      html: "⚠️ 仅支持检测公网 <code>https://</code> 域名（例如 <code>https://action-cron-hub.xxx.workers.dev</code>）。",
      markup: { inline_keyboard: [[{ text: "🏠 返回引导首页", callback_data: "guide:home" }]] },
    };
  }

  const origin = parsed.origin;
  let healthResp: Response | undefined;
  let bootResp: Response | undefined;
  try {
    [healthResp, bootResp] = await Promise.all([
      fetch(`${origin}/health`, { redirect: "manual", signal: AbortSignal.timeout(5000) }),
      fetch(`${origin}/api/bootstrap/status`, { redirect: "manual", signal: AbortSignal.timeout(5000) }),
    ]);

    if (!healthResp.ok) {
      await cancelBodySafely(healthResp);
      await cancelBodySafely(bootResp);
      return {
        html: `❌ <b>未检测到 action-cron-hub 服务</b>\n访问 <code>${escapeHtml(origin)}/health</code> 返回 HTTP ${healthResp.status}，请确认 Cloudflare 部署是否完成。`,
        markup: { inline_keyboard: [[{ text: "🚀 查看部署教程", callback_data: "guide:step:2" }]] },
      };
    }

    const healthParsed = await readBoundedJsonObject(healthResp, MAX_PROBE_RESPONSE_BYTES);
    if (!healthParsed.ok) {
      await cancelBodySafely(bootResp);
      return {
        html:
          healthParsed.reason === "too_large"
            ? `⚠️ <code>${escapeHtml(origin)}/health</code> 响应体超出安全大小上限，疑似非 <code>action-cron-hub</code> 实例。`
            : `⚠️ <code>${escapeHtml(origin)}/health</code> 返回了无效 JSON，疑似非 <code>action-cron-hub</code> 实例。`,
        markup: { inline_keyboard: [[{ text: "🏠 返回引导首页", callback_data: "guide:home" }]] },
      };
    }

    const health = healthParsed.data;
    if (health.service !== "action-cron-hub") {
      await cancelBodySafely(bootResp);
      return {
        html: `⚠️ <code>${escapeHtml(origin)}</code> 在线，但返回的不是 <code>action-cron-hub</code> 服务。`,
        markup: { inline_keyboard: [[{ text: "🏠 返回引导首页", callback_data: "guide:home" }]] },
      };
    }

    if (health.ok !== true) {
      await cancelBodySafely(bootResp);
      return {
        html: `❌ <b>action-cron-hub 健康检查未通过</b>\n访问 <code>${escapeHtml(origin)}/health</code> 返回 <code>ok !== true</code>，请检查 Worker 日志与配置。`,
        markup: { inline_keyboard: [[{ text: "🚀 查看部署教程", callback_data: "guide:step:2" }]] },
      };
    }

    let boot: { initialized: boolean; hasBot: boolean; hasOwner: boolean } | null = null;
    let bootStatusInvalid = false;
    if (bootResp.ok) {
      const bootParsed = await readBoundedJsonObject(bootResp, MAX_PROBE_RESPONSE_BYTES);
      if (
        bootParsed.ok &&
        typeof bootParsed.data.initialized === "boolean" &&
        typeof bootParsed.data.hasBot === "boolean" &&
        typeof bootParsed.data.hasOwner === "boolean"
      ) {
        boot = {
          initialized: bootParsed.data.initialized,
          hasBot: bootParsed.data.hasBot,
          hasOwner: bootParsed.data.hasOwner,
        };
      } else {
        bootStatusInvalid = true;
      }
    } else {
      await cancelBodySafely(bootResp);
    }

    const rawVersion = health.version;
    const trimmedVersion = typeof rawVersion === "string" ? rawVersion.trim() : "";
    const safeVersion =
      trimmedVersion.length > 0 &&
      trimmedVersion.length <= MAX_HEALTH_VERSION_LENGTH &&
      /^[A-Za-z0-9._+-]+$/.test(trimmedVersion)
        ? trimmedVersion
        : "1.x";

    const statusLine = bootStatusInvalid
      ? "⚠️ 引导状态接口返回了非预期格式，未能确认初始化状态"
      : !boot
        ? "ℹ️ 已上线（旧版本或未返回引导状态）"
        : boot.initialized && boot.hasOwner
          ? "✅ 已完成初始化并绑定 Telegram 管理员"
          : boot.initialized && boot.hasBot && !boot.hasOwner
            ? "✅ 已完成初始化（PAT 已就绪，Telegram Bot 待认主：请在网页点击认主链接回 TG 点 Start）"
            : boot.initialized && !boot.hasBot
              ? "✅ 已完成初始化（纯网页 PAT 模式，尚未绑定 Telegram Bot，可随时在控制台补绑）"
              : !boot.initialized && boot.hasBot && !boot.hasOwner
                ? "⏳ 已绑定 Bot，等待管理员认主——请打开网页点击专属认主链接在 TG 点 Start！"
                : !boot.initialized && boot.hasOwner
                  ? "✅ 已绑定管理员（待完成 PAT 配置）"
                  : "🟡 服务已就绪，尚未激活——请点击下方按钮打开网页完成初始化！";

    return {
      html: [
        "🩺 <b>Worker 部署体检通过！</b>",
        `• 🌐 实例地址：<code>${escapeHtml(origin)}</code>`,
        `• 📦 服务版本：<code>v${escapeHtml(safeVersion)}</code>`,
        `• 🚦 当前状态：${statusLine}`,
      ].join("\n"),
      markup: {
        inline_keyboard: [
          [{ text: "🌐 打开我的实例控制台 / 激活页", url: origin }],
          [{ text: "🏠 返回引导首页", callback_data: "guide:home" }],
        ],
      },
    };
  } catch (err) {
    if (healthResp) await cancelBodySafely(healthResp);
    if (bootResp) await cancelBodySafely(bootResp);
    return {
      html: `❌ <b>连接超时或无法访问</b> <code>${escapeHtml(origin)}</code>\n原因：<code>${escapeHtml(err instanceof Error ? err.message : String(err))}</code>`,
      markup: { inline_keyboard: [[{ text: "🚀 查看部署教程", callback_data: "guide:step:2" }]] },
    };
  }
}

async function processGuideCallback(
  cb: TelegramCallbackQuery,
  env: AppEnv,
): Promise<void> {
  const data = cb.data ?? "";
  const chatId = cb.message?.chat ? String(cb.message.chat.id) : "";
  const messageId = cb.message?.message_id;
  if (!chatId) return;

  await answerCb(env, cb.id);

  if (data === "guide:home") {
    const view = renderGuideHome(env);
    await editOrSend({ env, chatId, messageId, ...view });
    return;
  }
  if (data.startsWith("guide:step:")) {
    const step = Number(data.slice(11)) || 1;
    const view = renderGuideStep(step, env);
    await editOrSend({ env, chatId, messageId, ...view });
    return;
  }
  if (data.startsWith("guide:cat:")) {
    const view = renderGuideCatalog(data.slice(10));
    await editOrSend({ env, chatId, messageId, ...view });
    return;
  }
  if (data.startsWith("guide:item:")) {
    const view = renderGuideCatalogItem(data.slice(11), env);
    await editOrSend({ env, chatId, messageId, ...view });
    return;
  }
  if (data === "guide:probe_tip") {
    await editOrSend({
      env,
      chatId,
      messageId,
      html: [
        "🩺 <b>Worker 部署健康体检</b>",
        "直接把你刚部署好的 Cloudflare Worker 网址发给我（例如 <code>https://action-cron-hub.xxx.workers.dev</code>），我会帮你检测：",
        "• 是否部署成功及版本号",
        "• Webhook 与管理员认主状态",
        "• 直接生成进入你专属初始化页面的快捷按钮",
      ].join("\n"),
      markup: { inline_keyboard: [[{ text: "🏠 返回引导首页", callback_data: "guide:home" }]] },
    });
    return;
  }
  if (data === "guide:cron_tip") {
    await editOrSend({
      env,
      chatId,
      messageId,
      html: [
        "⏱️ <b>中文自然语言 → Cron 表达式小工具</b>",
        "直接发一句中文时间给我，我立刻帮你翻译成 5 段标准 Cron：",
        "• <code>每天早上 8 点半</code> → <code>30 8 * * *</code>",
        "• <code>工作日早上 9 点 15</code> → <code>15 9 * * 1-5</code>",
        "• <code>每周日晚上 10 点</code> → <code>0 22 * * 0</code>",
        "• <code>每 15 分钟</code> → <code>*/15 * * * *</code>",
      ].join("\n"),
      markup: { inline_keyboard: [[{ text: "🏠 返回引导首页", callback_data: "guide:home" }]] },
    });
  }
}

export async function processGuideMessage(params: {
  text: string;
  messageId: number;
  chatId: string;
  env: AppEnv;
}): Promise<void> {
  const { text, messageId, chatId, env } = params;
  const trimmed = text.trim();

  // Safety guardrail: immediately destroy accidentally pasted PATs/Bot tokens!
  if (isSensitiveSecretInput(trimmed)) {
    const deleted = await deleteMsgSafe(env, chatId, messageId);
    const headline = deleted
      ? "🛡️ <b>安全警告：已立即撤回销毁你刚才发送的密钥！</b>"
      : "🛡️ <b>安全警告：检测到你发送了敏感密钥，但机器人未能自动删除该消息！</b>\n⚠️ 请<b>立即手动删除刚才那条消息</b>，并尽快吊销/重置已暴露的密钥。";
    await sendTelegramHtml(
      env,
      [
        headline,
        "",
        "本机器人是公开的「部署引导助手」，<b>绝不收集任何用户的 Bot Token、GitHub PAT 或 API Key</b>。",
        "请只把密钥填到<b>你自己部署的专属 Worker 页面或专属机器人</b>中！",
      ].join("\n"),
      chatId,
      { inline_keyboard: [[{ text: "🚀 查看如何部署自己的专属实例", callback_data: "guide:step:1" }]] },
    );
    return;
  }

  const lowerCmd = trimmed.split(/\s+/)[0]?.toLowerCase().split("@")[0] ?? "";
  if (lowerCmd === "/start" || lowerCmd === "/help") {
    const view = renderGuideHome(env);
    await sendTelegramHtml(env, view.html, chatId, view.markup);
    return;
  }
  if (lowerCmd === "/deploy") {
    const view = renderGuideStep(1, env);
    await sendTelegramHtml(env, view.html, chatId, view.markup);
    return;
  }
  if (lowerCmd === "/explore") {
    const view = renderGuideCatalog("all");
    await sendTelegramHtml(env, view.html, chatId, view.markup);
    return;
  }
  if (lowerCmd === "/cron") {
    const rest = trimmed.slice(lowerCmd.length).trim();
    if (rest) {
      const cron = parseNaturalTimeToCron(rest);
      await sendTelegramHtml(
        env,
        cron
          ? `⏱️ 「${escapeHtml(rest)}」对应的标准 Cron 表达式：\n<code>${escapeHtml(cron)}</code>（配合 <code>Asia/Shanghai</code> 时区直接使用，无需减 8 小时！）`
          : `🤔 未能从「${escapeHtml(rest)}」识别出时间，试试发送 <code>工作日早上8点半</code> 或 <code>每晚10点15</code>。`,
        chatId,
      );
      return;
    }
    await sendTelegramHtml(
      env,
      "⏱️ 请直接发送中文时间（如 <code>工作日早上 8 点半</code> 或 <code>每 15 分钟</code>），我帮你转成标准 Cron 表达式！",
      chatId,
    );
    return;
  }
  if (lowerCmd === "/check") {
    const targetUrl = trimmed.split(/\s+/)[1]?.trim();
    if (targetUrl) {
      const res = await probeDeployedWorker(targetUrl);
      await sendTelegramHtml(env, res.html, chatId, res.markup);
      return;
    }
    await sendTelegramHtml(
      env,
      "🩺 请发送 <code>/check https://action-cron-hub.你的名字.workers.dev</code>，或直接把网址发给我即可体检！",
      chatId,
    );
    return;
  }

  // Direct URL message -> probe their deployed Worker
  const urlMatch = /https:\/\/[^\s]+/i.exec(trimmed);
  if (urlMatch?.[0]) {
    const res = await probeDeployedWorker(urlMatch[0]);
    await sendTelegramHtml(env, res.html, chatId, res.markup);
    return;
  }

  // Natural language time -> translate to Cron
  const cron = parseNaturalTimeToCron(trimmed);
  if (cron) {
    await sendTelegramHtml(
      env,
      [
        `⏱️ <b>Cron 表达式生成结果</b>`,
        `• 输入：<i>${escapeHtml(trimmed)}</i>`,
        `• 结果：<code>${escapeHtml(cron)}</code>`,
        "",
        "💡 <i>提示：在 action-cron-hub 里直接按北京时间使用即可，无需手动减 8 小时换算 UTC！</i>",
      ].join("\n"),
      chatId,
      { inline_keyboard: [[{ text: "🚀 部署我的专属定时管家", callback_data: "guide:step:1" }]] },
    );
    return;
  }

  // Keyword match against recommended check-in catalog
  const hit = RECOMMENDED_ACTIONS.find((item) => {
    const hay = `${item.name} ${item.upstreamRepo} ${item.description}`.toLowerCase();
    return trimmed
      .toLowerCase()
      .split(/[\s,，。？?！!]+/)
      .some((tok) => tok.length >= 2 && hay.includes(tok));
  });
  if (hit) {
    const view = renderGuideCatalogItem(hit.id, env);
    await sendTelegramHtml(env, view.html, chatId, view.markup);
    return;
  }

  const home = renderGuideHome(env);
  await sendTelegramHtml(env, home.html, chatId, home.markup);
}

export async function handleGuideBotWebhook(
  request: Request,
  env: AppEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!(await verifySecretToken(headerSecret, env.TG_WEBHOOK_SECRET))) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const bodyRes = await readJsonBody(request, { maxBytes: 128 * 1024 });
  if (!bodyRes.ok) {
    return bodyRes.response;
  }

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
    ctx.waitUntil(
      processGuideCallback(cb, env).catch((err) => {
        console.error(
          JSON.stringify({
            event: "guide_bot_callback_error",
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }),
    );
    return Response.json({ ok: true });
  }

  const msg = update.message;
  if (
    !msg ||
    typeof msg !== "object" ||
    Array.isArray(msg) ||
    typeof msg.text !== "string" ||
    !msg.chat ||
    typeof msg.chat !== "object"
  ) {
    return Response.json({ ok: true });
  }
  const chatId = String(msg.chat.id);
  ctx.waitUntil(
    processGuideMessage({
      text: msg.text,
      messageId: msg.message_id,
      chatId,
      env,
    }).catch((err) => {
      console.error(
        JSON.stringify({
          event: "guide_bot_message_error",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }),
  );
  return Response.json({ ok: true });
}
