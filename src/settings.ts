import { verifyGitHubPat } from "./github";
import type {
  AppEnv,
  DynamicHubSettings,
  StoredEncryptedSecret,
  WizardSessionState,
} from "./types";

export const HUB_SETTINGS_KV_KEY = "hub:settings";
export const WIZARD_SESSION_KV_KEY = "hub:wizard";

export const HUB_BOT_COMMANDS = [
  { command: "panel", description: "🎛️ 打开可视化按钮总控面板（查日志/单跑/开关）" },
  { command: "setup", description: "🧭 一站式配置向导（绑PAT/自动扫库纳管/设时区）" },
  { command: "ai", description: "🤖 AI 自然语言改配置（也可直接发文字消息）" },
  { command: "digest", description: "📊 立即拉取全部仓库最新结果生成 N合1 战报" },
  { command: "explore", description: "🌟 浏览精选高星 Check-in Actions 推荐库" },
  { command: "run", description: "⚡ 手动触发任务：/run <任务ID|all> [k=v]" },
  { command: "logs", description: "📜 查看最近一次运行日志：/logs <任务ID> [行数]" },
  { command: "export", description: "📤 导出全部任务 JSON 备份配置" },
  { command: "help", description: "🤖 查看三模式配置与完整指令集" },
];

export function generateRandomHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function deriveAesKey(env: AppEnv): Promise<CryptoKey | null> {
  const seed =
    env.TRIGGER_SECRET || env.TG_WEBHOOK_SECRET || env.TG_BOT_TOKEN || "";
  if (!seed) return null;

  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`action-cron-hub:v1:${seed}`),
  );
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptSecretValue(
  env: AppEnv,
  plaintext: string,
): Promise<StoredEncryptedSecret> {
  const key = await deriveAesKey(env);
  if (!key) {
    throw new Error("缺少基础加密种子（TRIGGER_SECRET 或 TG_BOT_TOKEN）");
  }
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  return {
    iv: toBase64(iv),
    cipher: toBase64(new Uint8Array(cipherBuf)),
  };
}

export async function decryptSecretValue(
  env: AppEnv,
  blob: StoredEncryptedSecret | undefined,
): Promise<string | undefined> {
  if (!blob?.iv || !blob?.cipher) return undefined;
  const key = await deriveAesKey(env);
  if (!key) return undefined;

  try {
    const iv = fromBase64(blob.iv);
    const cipherBytes = fromBase64(blob.cipher);
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as Uint8Array<ArrayBuffer> },
      key,
      cipherBytes as Uint8Array<ArrayBuffer>,
    );
    return new TextDecoder("utf-8").decode(plainBuf);
  } catch {
    return undefined;
  }
}

export async function loadDynamicSettings(env: AppEnv): Promise<DynamicHubSettings> {
  const raw = await env.STATE_KV.get<DynamicHubSettings>(HUB_SETTINGS_KV_KEY, "json");
  return raw ?? {};
}

export async function saveDynamicSettings(
  env: AppEnv,
  settings: DynamicHubSettings,
): Promise<void> {
  await env.STATE_KV.put(HUB_SETTINGS_KV_KEY, JSON.stringify(settings));
}

export interface BootstrapStatusInfo {
  initialized: boolean;
  hasBot: boolean;
  hasOwner: boolean;
  hasPat: boolean;
  githubLogin?: string;
  botUsername?: string;
  needsBootstrap: boolean;
  awaitingOwnerClaim: boolean;
}

export function computeBootstrapStatus(
  rawEnv: AppEnv,
  dyn: DynamicHubSettings,
): BootstrapStatusInfo {
  const hasBot = Boolean(rawEnv.TG_BOT_TOKEN || dyn.encryptedBotToken);
  const hasOwner = Boolean(rawEnv.TG_CHAT_ID || dyn.ownerChatId);
  const hasPat = Boolean(rawEnv.GITHUB_PAT || dyn.encryptedGithubPat);
  const initialized = Boolean(
    dyn.initialized || rawEnv.GITHUB_PAT || (rawEnv.TG_BOT_TOKEN && rawEnv.TG_CHAT_ID),
  );
  return {
    initialized,
    hasBot,
    hasOwner,
    hasPat,
    githubLogin: dyn.githubLogin,
    botUsername: dyn.botUsername,
    needsBootstrap: !initialized && !hasOwner,
    awaitingOwnerClaim:
      hasBot &&
      !hasOwner &&
      Boolean(dyn.pendingClaimCode) &&
      (!dyn.pendingClaimExpiresAtMs || Date.now() < dyn.pendingClaimExpiresAtMs),
  };
}

/**
 * Resolves effective runtime configuration by layering dynamic Telegram/Web settings
 * stored in KV (AES-256-GCM encrypted) on top of static Wrangler secrets/vars.
 */
export async function resolveEffectiveEnv(env: AppEnv): Promise<AppEnv> {
  const dyn = await loadDynamicSettings(env);

  const seedEnv: AppEnv = {
    ...env,
    TRIGGER_SECRET: env.TRIGGER_SECRET || dyn.bootstrapTriggerSecret,
    TG_WEBHOOK_SECRET: env.TG_WEBHOOK_SECRET || dyn.bootstrapWebhookSecret,
    TG_CHAT_ID: env.TG_CHAT_ID || dyn.ownerChatId,
  };

  const [kvBotToken, kvPat, kvAiKey] = await Promise.all([
    env.TG_BOT_TOKEN ? Promise.resolve(undefined) : decryptSecretValue(seedEnv, dyn.encryptedBotToken),
    decryptSecretValue(seedEnv, dyn.encryptedGithubPat),
    decryptSecretValue(seedEnv, dyn.encryptedAiApiKey),
  ]);

  return {
    ...seedEnv,
    TG_BOT_TOKEN: env.TG_BOT_TOKEN || kvBotToken,
    GITHUB_PAT: kvPat || env.GITHUB_PAT,
    DEFAULT_TIMEZONE: dyn.defaultTimezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai",
    PAT_EXPIRES_AT: dyn.patExpiresAt !== undefined ? dyn.patExpiresAt : env.PAT_EXPIRES_AT,
    AI_API_KEY: kvAiKey || env.AI_API_KEY,
    AI_BASE_URL: dyn.aiBaseUrl || env.AI_BASE_URL,
    AI_MODEL: dyn.aiModel || env.AI_MODEL,
  };
}

async function verifyAndRegisterTelegramBot(params: {
  botToken: string;
  workerOrigin: string;
  webhookSecret: string;
}): Promise<{ ok: true; botUsername: string } | { ok: false; error: string }> {
  const token = params.botToken.trim();
  if (!/^\d{6,}:[A-Za-z0-9_-]{20,}$/.test(token)) {
    return {
      ok: false,
      error: "Bot Token 格式不正确（应类似 123456789:AAH...，请从 @BotFather 复制）",
    };
  }

  const tgBase = `https://api.telegram.org/bot${token}`;
  const meResp = await fetch(`${tgBase}/getMe`);
  if (!meResp.ok) {
    await meResp.body?.cancel();
    return { ok: false, error: `Telegram Bot Token 无效（HTTP ${meResp.status}）` };
  }
  const meJson = (await meResp.json()) as {
    ok?: boolean;
    result?: { username?: string };
  };
  const botUsername = meJson.result?.username;
  if (!meJson.ok || !botUsername) {
    return { ok: false, error: "未能获取 Bot 用户名，请确认 Token 是否有效" };
  }

  const webhookUrl = `${params.workerOrigin.replace(/\/+$/, "")}/telegram/webhook`;
  const whResp = await fetch(`${tgBase}/setWebhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: webhookUrl,
      secret_token: params.webhookSecret,
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: true,
    }),
  });
  const whJson = (await whResp.json()) as { ok?: boolean; description?: string };
  if (!whResp.ok || !whJson.ok) {
    return {
      ok: false,
      error: `注册 Telegram Webhook 失败：${whJson.description || `HTTP ${whResp.status}`}`,
    };
  }

  const cmdResp = await fetch(`${tgBase}/setMyCommands`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ commands: HUB_BOT_COMMANDS }),
  });
  await cmdResp.body?.cancel();

  return { ok: true, botUsername };
}

export interface BootstrapResult {
  ok: boolean;
  error?: string;
  githubLogin?: string;
  botUsername?: string;
  claimUrl?: string;
  triggerSecret?: string;
}

/**
 * All-in-one Zero-CLI first-run bootstrap:
 * Supports PAT-only (Web-first, Telegram optional), Bot-only (Telegram-first),
 * or PAT + Bot together in a single step!
 */
export async function bootstrapHubInstance(params: {
  rawEnv: AppEnv;
  workerOrigin: string;
  githubPat?: string;
  botToken?: string;
  customAdminKey?: string;
  nowMs?: number;
}): Promise<BootstrapResult> {
  const nowMs = params.nowMs ?? Date.now();
  const dyn = await loadDynamicSettings(params.rawEnv);
  const status = computeBootstrapStatus(params.rawEnv, dyn);

  if (status.initialized) {
    return {
      ok: false,
      error: "实例已完成初始化并锁定，无法重复执行初始化。",
    };
  }

  const patInput = params.githubPat?.trim() || "";
  const botInput = params.botToken?.trim() || "";

  if (!patInput && !botInput) {
    return {
      ok: false,
      error: "请至少填写 GitHub PAT（推荐）或 Telegram Bot Token 其中一项。",
    };
  }

  let githubLogin: string | undefined;
  if (patInput) {
    const patCheck = await verifyGitHubPat(patInput);
    if (!patCheck.ok) {
      return {
        ok: false,
        error: `GitHub PAT 验证失败：${patCheck.error || "无效 Token（需勾选 Actions: Read and write）"}`,
      };
    }
    githubLogin = patCheck.login;
  }

  const triggerSecret =
    params.customAdminKey?.trim() ||
    params.rawEnv.TRIGGER_SECRET ||
    generateRandomHex(20);
  const webhookSecret =
    params.rawEnv.TG_WEBHOOK_SECRET || generateRandomHex(20);

  let botUsername: string | undefined;
  let claimCode: string | undefined;

  if (botInput) {
    const botCheck = await verifyAndRegisterTelegramBot({
      botToken: botInput,
      workerOrigin: params.workerOrigin,
      webhookSecret,
    });
    if (!botCheck.ok) {
      return { ok: false, error: botCheck.error };
    }
    botUsername = botCheck.botUsername;
    claimCode = `claim_${generateRandomHex(12)}`;
  }

  const tempEnv: AppEnv = {
    ...params.rawEnv,
    TRIGGER_SECRET: triggerSecret,
    TG_WEBHOOK_SECRET: webhookSecret,
  };

  const encryptedGithubPat = patInput
    ? await encryptSecretValue(tempEnv, patInput)
    : dyn.encryptedGithubPat;
  const encryptedBotToken = botInput
    ? await encryptSecretValue(tempEnv, botInput)
    : dyn.encryptedBotToken;

  const nextDyn: DynamicHubSettings = {
    ...dyn,
    // Lock bootstrap immediately once GitHub PAT is configured on Web;
    // for Bot-only setup, lock upon Telegram `/start claim_...` so typos can be fixed before claiming.
    initialized: Boolean(patInput),
    githubLogin: githubLogin || dyn.githubLogin,
    botUsername: botUsername || dyn.botUsername,
    bootstrapTriggerSecret: params.rawEnv.TRIGGER_SECRET ? undefined : triggerSecret,
    bootstrapWebhookSecret: params.rawEnv.TG_WEBHOOK_SECRET ? undefined : webhookSecret,
    encryptedGithubPat,
    encryptedBotToken,
    pendingClaimCode: claimCode,
    pendingClaimExpiresAtMs: claimCode ? nowMs + 20 * 60_000 : undefined,
  };
  await saveDynamicSettings(params.rawEnv, nextDyn);

  return {
    ok: true,
    githubLogin,
    botUsername,
    claimUrl: botUsername && claimCode ? `https://t.me/${botUsername}?start=${claimCode}` : undefined,
    triggerSecret,
  };
}

/**
 * Allows an already-authenticated Web Console owner who initially skipped Telegram
 * to bind or replace their Telegram Bot later in 1 click!
 */
export async function bindOrRotateTelegramBot(params: {
  rawEnv: AppEnv;
  effectiveEnv: AppEnv;
  workerOrigin: string;
  botToken: string;
  nowMs?: number;
}): Promise<{ ok: boolean; error?: string; botUsername?: string; claimUrl?: string }> {
  const nowMs = params.nowMs ?? Date.now();
  const dyn = await loadDynamicSettings(params.rawEnv);
  const webhookSecret =
    params.rawEnv.TG_WEBHOOK_SECRET ||
    dyn.bootstrapWebhookSecret ||
    generateRandomHex(20);

  const check = await verifyAndRegisterTelegramBot({
    botToken: params.botToken,
    workerOrigin: params.workerOrigin,
    webhookSecret,
  });
  if (!check.ok) return { ok: false, error: check.error };

  const seedEnv: AppEnv = {
    ...params.effectiveEnv,
    TG_WEBHOOK_SECRET: webhookSecret,
  };
  const encryptedBotToken = await encryptSecretValue(seedEnv, params.botToken.trim());
  const claimCode = `claim_${generateRandomHex(12)}`;

  dyn.botUsername = check.botUsername;
  if (!params.rawEnv.TG_WEBHOOK_SECRET) {
    dyn.bootstrapWebhookSecret = webhookSecret;
  }
  dyn.encryptedBotToken = encryptedBotToken;
  dyn.pendingClaimCode = claimCode;
  dyn.pendingClaimExpiresAtMs = nowMs + 20 * 60_000;
  await saveDynamicSettings(params.rawEnv, dyn);

  return {
    ok: true,
    botUsername: check.botUsername,
    claimUrl: `https://t.me/${check.botUsername}?start=${claimCode}`,
  };
}

export async function bindOrRotateGitHubPat(params: {
  rawEnv: AppEnv;
  effectiveEnv: AppEnv;
  githubPat: string;
}): Promise<{ ok: boolean; error?: string; githubLogin?: string }> {
  const pat = params.githubPat.trim();
  const check = await verifyGitHubPat(pat);
  if (!check.ok) {
    return { ok: false, error: check.error || "无效的 GitHub PAT" };
  }
  const dyn = await loadDynamicSettings(params.rawEnv);
  dyn.encryptedGithubPat = await encryptSecretValue(params.effectiveEnv, pat);
  dyn.githubLogin = check.login;
  dyn.initialized = true;
  await saveDynamicSettings(params.rawEnv, dyn);
  return { ok: true, githubLogin: check.login };
}

export async function loadWizardSession(env: AppEnv): Promise<WizardSessionState> {
  const session = await env.STATE_KV.get<WizardSessionState>(WIZARD_SESSION_KV_KEY, "json");
  if (!session) return {};
  if (session.expiresAtMs && Date.now() > session.expiresAtMs) {
    return {
      scanCandidates: session.scanCandidates,
      pendingAiPlan: session.pendingAiPlan,
    };
  }
  return session;
}

export async function saveWizardSession(
  env: AppEnv,
  session: WizardSessionState,
): Promise<void> {
  await env.STATE_KV.put(WIZARD_SESSION_KV_KEY, JSON.stringify(session), {
    expirationTtl: 3600,
  });
}
