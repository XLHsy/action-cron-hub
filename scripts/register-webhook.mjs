#!/usr/bin/env node
/**
 * Registers the Telegram Bot Webhook (`X-Telegram-Bot-Api-Secret-Token`)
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
  { command: "status", description: "查看所有定时任务状态与最近运行结果" },
  { command: "run", description: "手动触发任务：/run <任务ID|all> [k=v]" },
  { command: "logs", description: "查看最近一次运行日志：/logs <任务ID> [行数]" },
  { command: "pause", description: "暂停指定任务的定时触发：/pause <任务ID>" },
  { command: "resume", description: "恢复指定任务的定时触发：/resume <任务ID>" },
  { command: "keepalive", description: "立即巡检并唤醒 60 天无提交休眠工作流" },
  { command: "help", description: "显示帮助与已托管任务列表" },
];

const setWebhookResp = await fetch(`${tgBase}/setWebhook`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    url: webhookEndpoint,
    secret_token: webhookSecret,
    allowed_updates: ["message"],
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

console.log(`✅ Webhook registered: ${webhookEndpoint}`);
console.log(`✅ Registered ${commands.length} Telegram bot menu commands.`);
