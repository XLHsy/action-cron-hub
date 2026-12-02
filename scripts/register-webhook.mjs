#!/usr/bin/env node
/**
 * Registers the Telegram Bot Webhook (`X-Telegram-Bot-Api-Secret-Token` + `callback_query`)
 * and configures the native Telegram `/` command autocomplete menu.
 *
 * Usage:
 *   TG_BOT_TOKEN="123:ABC" TG_WEBHOOK_SECRET="my_secret" WORKER_URL="https://action-cron-hub.<subdomain>.workers.dev" npm run register-webhook
 */

const botToken = process.env.TG_BOT_TOKEN?.trim();
const webhookSecret = process.env.TG_WEBHOOK_SECRET?.trim();
const workerUrl = process.env.WORKER_URL?.trim()?.replace(/\/+$/, "");

if (!botToken || !webhookSecret || !workerUrl) {
  console.error(
    "Missing required environment variables: TG_BOT_TOKEN, TG_WEBHOOK_SECRET, WORKER_URL",
  );
  process.exit(1);
}

const webhookEndpoint = `${workerUrl}/telegram/webhook`;
const tgBase = `https://api.telegram.org/bot${botToken}`;

const commands = [
  { command: "panel", description: "🎛️ 打开可视化按钮总控面板（查日志/单跑/开关）" },
  { command: "digest", description: "📊 立即拉取全部仓库最新结果生成 N合1 战报" },
  { command: "explore", description: "🌟 浏览精选高星 Check-in Actions 推荐库" },
  { command: "status", description: "📈 查看所有定时任务状态总览" },
  { command: "run", description: "⚡ 手动触发任务：/run <任务ID|all> [k=v]" },
  { command: "logs", description: "📜 查看最近一次运行日志：/logs <任务ID> [行数]" },
  { command: "add", description: "➕ 动态纳管新任务：/add <id> <名> <库> <yml>" },
  { command: "keepalive", description: "🛡️ 巡检并唤醒 60 天无提交休眠工作流" },
  { command: "help", description: "🤖 查看完整命令说明" },
];

const setWebhookResp = await fetch(`${tgBase}/setWebhook`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    url: webhookEndpoint,
    secret_token: webhookSecret,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  }),
});
const webhookJson = await setWebhookResp.json();
if (!setWebhookResp.ok || !webhookJson.ok) {
  console.error("Failed to setWebhook:", webhookJson);
  process.exit(1);
}

const setCommandsResp = await fetch(`${tgBase}/setMyCommands`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ commands }),
});
const commandsJson = await setCommandsResp.json();
if (!setCommandsResp.ok || !commandsJson.ok) {
  console.error("Failed to setMyCommands:", commandsJson);
  process.exit(1);
}

console.log(`✅ Webhook registered (message + callback_query): ${webhookEndpoint}`);
console.log(`✅ Registered ${commands.length} Telegram bot menu commands.`);
