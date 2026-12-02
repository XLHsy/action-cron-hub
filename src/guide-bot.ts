import { parseNaturalTimeToCron } from "./ai-config";
import { CATALOG_CATEGORIES, RECOMMENDED_ACTIONS } from "./catalog";
import { verifySecretToken } from "./crypto";
import { buildSafePreBlock, escapeHtml, sendTelegramHtml } from "./telegram";
import type {
  AppEnv,
  TelegramCallbackQuery,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
  TelegramUpdate,
} from "./types";

const DEFAULT_PUBLIC_REPO = "https://github.com/XLHsy/action-cron-hub";

export const GUIDE_BOT_COMMANDS = [
  { command: "start", description: "🚀 打开 3 分钟零命令行部署引导" },
  { command: "deploy", description: "⚡ 一键部署到 Cloudflare Workers 教程" },
  { command: "explore", description: "🌟 逛逛精选高星 Check-in Actions 推荐库" },
  { command: "cron", description: "⏱️ 中文自然语言转 Cron 表达式小工具" },
  { command: "check", description: "🩺 体检我刚部署好的 Worker 网址" },
];

function getRepoUrl(env: AppEnv): string {
  return (env.PUBLIC_REPO_URL?.trim() || DEFAULT_PUBLIC_REPO).replace(/\/+$/, "");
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

async function deleteMsgSafe(env: AppEnv, chatId: string, messageId: number): Promise<void> {
  if (!env.TG_BOT_TOKEN) return;
  try {
    const resp = await fetch(
      `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/deleteMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
      },
    );
    await resp.body?.cancel();
  } catch {
    // Ignore if Telegram forbids deletion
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

function isSensitiveSecretInput(text: string): boolean {
  const t = text.trim();
  return (
    /^github_pat_[A-Za-z0-9_]{20,}$/.test(t) ||
    /^gh[pousr]_[A-Za-z0-9]{20,}$/.test(t) ||
    /^\d{6,}:[A-Za-z0-9_-]{25,}$/.test(t) ||
    /^sk-[A-Za-z0-9_-]{20,}$/.test(t)
  );
}

function isSafePublicProbeUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return null;
    if (parsed.port && parsed.port !== "443") return null;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
      host.includes(":")
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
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
      "🎉 <b>第 3/3 步：打开网页 1 次填完 → 复选框一键批量纳管（30 秒）</b>",
      "",
      "1. 用浏览器打开第 2 步生成的 <code>https://action-cron-hub.xxx.workers.dev</code>；",
      "2. 在同一张初始化页粘贴你的 <b>GitHub PAT</b>（仅勾 <code>Actions: Read and write</code>）和可选的 <b>Bot Token</b>，点 <b>「⚡ 一键激活并扫描仓库」</b>；",
      "3. 页面会自动弹出你所有的 GitHub Actions 仓库（默认已勾选），点一下 <b>「🚀 一键批量纳管」</b> 立即完工！（若绑定了 TG Bot，点页面提示条回 TG 点 <code>Start</code> 即可每天收汇总早报，在 TG <code>/setup</code> 里也支持一键批量纳管。）",
      "",
      "💡 <i>不确定第 2 步是否部署成功？直接把你的 <code>https://...workers.dev</code> 网址发给我，我立刻帮你做连通性体检！</i>",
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
  const lines = [
    `${item.icon} <b>${escapeHtml(item.name)}</b> · <code>${escapeHtml(item.stars)}</code>`,
    `📦 上游仓库：<a href="${escapeHtml(item.repoUrl)}">${escapeHtml(item.upstreamRepo)}</a>`,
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
        [{ text: "🔗 打开 GitHub 仓库（去 Fork）", url: item.repoUrl }],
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
  try {
    const [healthResp, bootResp] = await Promise.all([
      fetch(`${origin}/health`, { signal: AbortSignal.timeout(5000) }),
      fetch(`${origin}/api/bootstrap/status`, { signal: AbortSignal.timeout(5000) }),
    ]);

    if (!healthResp.ok) {
      await healthResp.body?.cancel();
      await bootResp.body?.cancel();
      return {
        html: `❌ <b>未检测到 action-cron-hub 服务</b>\n访问 <code>${escapeHtml(origin)}/health</code> 返回 HTTP ${healthResp.status}，请确认 Cloudflare 部署是否完成。`,
        markup: { inline_keyboard: [[{ text: "🚀 查看部署教程", callback_data: "guide:step:2" }]] },
      };
    }

    const health = (await healthResp.json()) as {
      ok?: boolean;
      service?: string;
      version?: string;
    };
    const boot = bootResp.ok
      ? ((await bootResp.json()) as {
          initialized?: boolean;
          hasBot?: boolean;
          hasOwner?: boolean;
          botUsername?: string;
        })
      : null;

    if (health.service !== "action-cron-hub") {
      return {
        html: `⚠️ <code>${escapeHtml(origin)}</code> 在线，但返回的不是 <code>action-cron-hub</code> 服务。`,
        markup: { inline_keyboard: [[{ text: "🏠 返回引导首页", callback_data: "guide:home" }]] },
      };
    }

    const statusLine = !boot
      ? "ℹ️ 已上线（旧版本）"
      : boot.initialized
        ? `✅ 已完成初始化并绑定管理员${boot.botUsername ? ` (@${escapeHtml(boot.botUsername)})` : ""}`
        : boot.hasBot
          ? "⏳ 已绑定 Bot，请打开网页点击专属认主链接在 TG 点 Start！"
          : "🟡 服务已就绪，尚未激活——请点击下方按钮打开网页粘贴你的 Bot Token 即可一键激活！";

    return {
      html: [
        "🩺 <b>Worker 部署体检通过！</b>",
        `• 🌐 实例地址：<code>${escapeHtml(origin)}</code>`,
        `• 📦 服务版本：<code>v${escapeHtml(health.version || "1.x")}</code>`,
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
    await deleteMsgSafe(env, chatId, messageId);
    await sendTelegramHtml(
      env,
      [
        "🛡️ <b>安全警告：已立即撤回销毁你刚才发送的密钥！</b>",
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

  const update = (await request.json()) as TelegramUpdate;
  if (update.callback_query) {
    ctx.waitUntil(
      processGuideCallback(update.callback_query, env).catch((err) => {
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
  if (!msg?.text || !msg.chat) return Response.json({ ok: true });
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
