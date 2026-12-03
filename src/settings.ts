import { verifySecretToken } from "./crypto";
import { verifyGitHubPat } from "./github";
import type {
  AppEnv,
  DynamicHubSettings,
  RuntimeSecrets,
  StoredEncryptedSecret,
  WizardSessionState,
} from "./types";

export const HUB_SETTINGS_KV_KEY = "hub:settings";
export const WIZARD_SESSION_KV_KEY = "hub:wizard";

/** Marks runtime secrets populated from KV so they are NEVER accepted as encryption seeds. */
const KV_BACKED_KEYS = Symbol("kvBackedKeys");
type TrackedEnv = AppEnv & { [KV_BACKED_KEYS]?: Set<keyof RuntimeSecrets> };

export const MISSING_ENC_KEY_ERROR =
  "缺少独立加密密钥 ENC_KEY（Wrangler Secret）：为防止加密种子与密文同时存入 KV，请先在 Cloudflare 控制台 → Workers → Settings → Variables and Secrets 添加类型为 Secret 的 ENC_KEY（或运行 `npx wrangler secret put ENC_KEY`）。";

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

interface SeedCandidate {
  seed: string;
  version: 1 | 2;
}

/**
 * Selects the encryption seed exclusively from Wrangler Secrets (never from KV).
 * Priority: dedicated `ENC_KEY` (v2, immune to `TRIGGER_SECRET` rotation) ->
 * static Wrangler secrets `TRIGGER_SECRET` / `TG_WEBHOOK_SECRET` / `TG_BOT_TOKEN` (v1).
 */
function getWranglerEncryptionSeed(env: AppEnv): SeedCandidate | null {
  const encKey = env.ENC_KEY?.trim();
  if (encKey) {
    return { seed: encKey, version: 2 };
  }

  const kvBacked = (env as TrackedEnv)[KV_BACKED_KEYS];
  const staticFallbacks: Array<keyof RuntimeSecrets> = [
    "TRIGGER_SECRET",
    "TG_WEBHOOK_SECRET",
    "TG_BOT_TOKEN",
  ];
  for (const key of staticFallbacks) {
    if (kvBacked?.has(key)) continue;
    const val = env[key]?.trim();
    if (val) {
      return { seed: val, version: 1 };
    }
  }
  return null;
}

export function hasWranglerEncryptionKey(env: AppEnv): boolean {
  return getWranglerEncryptionSeed(env) !== null;
}

async function deriveAesKeyFromSeed(
  seed: string,
  version: 1 | 2,
): Promise<CryptoKey> {
  const domain =
    version === 2 ? `action-cron-hub:enc:v2:${seed}` : `action-cron-hub:v1:${seed}`;
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(domain),
  );
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

async function encryptWithSeed(
  seed: string,
  version: 1 | 2,
  plaintext: string,
): Promise<StoredEncryptedSecret> {
  const key = await deriveAesKeyFromSeed(seed, version);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  return {
    v: version,
    iv: toBase64(iv),
    cipher: toBase64(new Uint8Array(cipherBuf)),
  };
}

async function decryptWithSeed(
  seed: string,
  version: 1 | 2,
  blob: StoredEncryptedSecret,
): Promise<string | undefined> {
  try {
    const key = await deriveAesKeyFromSeed(seed, version);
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

function collectWranglerDecryptCandidates(
  env: AppEnv,
  blob: StoredEncryptedSecret,
): SeedCandidate[] {
  const candidates: SeedCandidate[] = [];
  const encKey = env.ENC_KEY?.trim();
  if (encKey) {
    candidates.push({ seed: encKey, version: 2 });
  }
  if (blob.v === 2) {
    return candidates;
  }

  const kvBacked = (env as TrackedEnv)[KV_BACKED_KEYS];
  const seenV1 = new Set<string>();
  const legacyKeys: Array<keyof RuntimeSecrets> = [
    "TRIGGER_SECRET",
    "TG_WEBHOOK_SECRET",
    "TG_BOT_TOKEN",
  ];
  for (const key of legacyKeys) {
    if (kvBacked?.has(key)) continue;
    const val = env[key]?.trim();
    if (val && !seenV1.has(val)) {
      seenV1.add(val);
      candidates.push({ seed: val, version: 1 });
    }
  }
  return candidates;
}

export async function encryptSecretValue(
  env: AppEnv,
  plaintext: string,
): Promise<StoredEncryptedSecret> {
  const selected = getWranglerEncryptionSeed(env);
  if (!selected) {
    throw new Error(MISSING_ENC_KEY_ERROR);
  }
  return encryptWithSeed(selected.seed, selected.version, plaintext);
}

export async function decryptSecretValue(
  env: AppEnv,
  blob: StoredEncryptedSecret | undefined,
): Promise<string | undefined> {
  if (!blob?.iv || !blob?.cipher) return undefined;
  for (const candidate of collectWranglerDecryptCandidates(env, blob)) {
    const plain = await decryptWithSeed(candidate.seed, candidate.version, blob);
    if (plain !== undefined) return plain;
  }
  return undefined;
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
  hasEncryptionKey: boolean;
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
    hasEncryptionKey: hasWranglerEncryptionKey(rawEnv),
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
 * stored in KV (AES-256-GCM encrypted with Wrangler secrets) on top of static Wrangler secrets/vars.
 *
 * When a dedicated `ENC_KEY` Wrangler secret is present and legacy KV settings are detected
 * (v1 ciphertexts or legacy plaintext `bootstrap*Secret`), transparently re-encrypts them
 * under `ENC_KEY` (v2) and strips the legacy plaintext fields from KV.
 */
export async function resolveEffectiveEnv(env: AppEnv): Promise<AppEnv> {
  const dyn = await loadDynamicSettings(env);

  const encKey = env.ENC_KEY?.trim();
  const legacyKvSeeds: string[] = [];
  if (dyn.bootstrapTriggerSecret?.trim()) legacyKvSeeds.push(dyn.bootstrapTriggerSecret.trim());
  if (
    dyn.bootstrapWebhookSecret?.trim() &&
    !legacyKvSeeds.includes(dyn.bootstrapWebhookSecret.trim())
  ) {
    legacyKvSeeds.push(dyn.bootstrapWebhookSecret.trim());
  }

  const decryptBlob = async (
    blob: StoredEncryptedSecret | undefined,
    allowLegacyKvSeed: boolean,
  ): Promise<{ value?: string; needsReencrypt: boolean; usedLegacyKvSeed: boolean }> => {
    if (!blob?.iv || !blob?.cipher) {
      return { value: undefined, needsReencrypt: false, usedLegacyKvSeed: false };
    }
    for (const cand of collectWranglerDecryptCandidates(env, blob)) {
      const plain = await decryptWithSeed(cand.seed, cand.version, blob);
      if (plain !== undefined) {
        return {
          value: plain,
          needsReencrypt: Boolean(encKey && cand.version !== 2),
          usedLegacyKvSeed: false,
        };
      }
    }
    if (allowLegacyKvSeed && blob.v !== 2) {
      for (const seed of legacyKvSeeds) {
        const plain = await decryptWithSeed(seed, 1, blob);
        if (plain !== undefined) {
          return {
            value: plain,
            needsReencrypt: Boolean(encKey),
            usedLegacyKvSeed: true,
          };
        }
      }
    }
    return { value: undefined, needsReencrypt: false, usedLegacyKvSeed: false };
  };

  const [decTrigger, decWebhook, decBot, decPat, decAiKey] = await Promise.all([
    env.TRIGGER_SECRET
      ? Promise.resolve({ value: undefined, needsReencrypt: false, usedLegacyKvSeed: false })
      : decryptBlob(dyn.encryptedTriggerSecret, false),
    env.TG_WEBHOOK_SECRET
      ? Promise.resolve({ value: undefined, needsReencrypt: false, usedLegacyKvSeed: false })
      : decryptBlob(dyn.encryptedWebhookSecret, false),
    env.TG_BOT_TOKEN
      ? Promise.resolve({ value: undefined, needsReencrypt: false, usedLegacyKvSeed: false })
      : decryptBlob(dyn.encryptedBotToken, true),
    decryptBlob(dyn.encryptedGithubPat, true),
    decryptBlob(dyn.encryptedAiApiKey, true),
  ]);

  const kvTriggerSecret = decTrigger.value ?? dyn.bootstrapTriggerSecret;
  const kvWebhookSecret = decWebhook.value ?? dyn.bootstrapWebhookSecret;
  const kvBotToken = decBot.value;
  const kvPat = decPat.value;
  const kvAiKey = decAiKey.value;

  const hasLegacyPlaintext = Boolean(dyn.bootstrapTriggerSecret || dyn.bootstrapWebhookSecret);
  const anyNeedsMigration =
    Boolean(encKey) &&
    (hasLegacyPlaintext ||
      decTrigger.needsReencrypt ||
      decWebhook.needsReencrypt ||
      decBot.needsReencrypt ||
      decPat.needsReencrypt ||
      decAiKey.needsReencrypt);

  if (anyNeedsMigration && encKey) {
    try {
      const migrated: DynamicHubSettings = {
        ...dyn,
        bootstrapTriggerSecret: undefined,
        bootstrapWebhookSecret: undefined,
      };
      if (!env.TRIGGER_SECRET && kvTriggerSecret) {
        migrated.encryptedTriggerSecret = await encryptWithSeed(encKey, 2, kvTriggerSecret);
      }
      if (!env.TG_WEBHOOK_SECRET && kvWebhookSecret) {
        migrated.encryptedWebhookSecret = await encryptWithSeed(encKey, 2, kvWebhookSecret);
      }
      if (kvBotToken && (decBot.needsReencrypt || !dyn.encryptedBotToken)) {
        migrated.encryptedBotToken = await encryptWithSeed(encKey, 2, kvBotToken);
      }
      if (kvPat && decPat.needsReencrypt) {
        migrated.encryptedGithubPat = await encryptWithSeed(encKey, 2, kvPat);
      }
      if (kvAiKey && decAiKey.needsReencrypt) {
        migrated.encryptedAiApiKey = await encryptWithSeed(encKey, 2, kvAiKey);
      }
      await saveDynamicSettings(env, migrated);
      console.log(JSON.stringify({ event: "settings_migrated_to_enc_key" }));
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: "settings_migration_failed",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  } else if (
    !encKey &&
    (hasLegacyPlaintext || decBot.usedLegacyKvSeed || decPat.usedLegacyKvSeed || decAiKey.usedLegacyKvSeed)
  ) {
    console.warn(
      JSON.stringify({
        event: "legacy_kv_seed_in_use",
        hint: "Set ENC_KEY Wrangler secret so KV-stored secrets are re-encrypted off legacy KV seeds.",
      }),
    );
  }

  const kvBackedKeys = new Set<keyof RuntimeSecrets>();
  if (!env.TRIGGER_SECRET && kvTriggerSecret) kvBackedKeys.add("TRIGGER_SECRET");
  if (!env.TG_WEBHOOK_SECRET && kvWebhookSecret) kvBackedKeys.add("TG_WEBHOOK_SECRET");
  if (!env.TG_BOT_TOKEN && kvBotToken) kvBackedKeys.add("TG_BOT_TOKEN");

  const resolved: TrackedEnv = {
    ...env,
    TRIGGER_SECRET: env.TRIGGER_SECRET || kvTriggerSecret,
    TG_WEBHOOK_SECRET: env.TG_WEBHOOK_SECRET || kvWebhookSecret,
    TG_CHAT_ID: env.TG_CHAT_ID || dyn.ownerChatId,
    TG_BOT_TOKEN: env.TG_BOT_TOKEN || kvBotToken,
    GITHUB_PAT: kvPat || env.GITHUB_PAT,
    DEFAULT_TIMEZONE: dyn.defaultTimezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai",
    PAT_EXPIRES_AT: dyn.patExpiresAt !== undefined ? dyn.patExpiresAt : env.PAT_EXPIRES_AT,
    AI_API_KEY: kvAiKey || env.AI_API_KEY,
    AI_BASE_URL: dyn.aiBaseUrl || env.AI_BASE_URL,
    AI_MODEL: dyn.aiModel || env.AI_MODEL,
  };
  if (kvBackedKeys.size > 0) {
    resolved[KV_BACKED_KEYS] = kvBackedKeys;
  }
  return resolved;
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
  /** True when the request was rejected because the one-time setup token was missing/wrong. */
  setupTokenRequired?: boolean;
  /** True when the request was rejected because no Wrangler encryption key (`ENC_KEY`) is configured. */
  encKeyRequired?: boolean;
  githubLogin?: string;
  botUsername?: string;
  claimUrl?: string;
  triggerSecret?: string;
}

/** Where the deployer can find the one-time setup token (never the token itself). */
export type SetupTokenSource = "secret" | "logs";

export function getSetupTokenSource(rawEnv: AppEnv): SetupTokenSource {
  return rawEnv.SETUP_TOKEN?.trim() ? "secret" : "logs";
}

/**
 * Returns the one-time setup token guarding `POST /api/bootstrap`.
 *
 * - Preferred: a `SETUP_TOKEN` Wrangler secret chosen at deploy time (prompted by the
 *   Deploy button via `.dev.vars.example`, or generated by the AGENTS.md runbook).
 * - Fallback (no secret set): a random token is generated once, kept in KV and printed
 *   to the Worker's own logs (`wrangler tail` / Dashboard → Workers Logs), which only the
 *   Cloudflare account owner can read. Mutates `dyn` and persists it when newly issued.
 */
async function resolveSetupToken(rawEnv: AppEnv, dyn: DynamicHubSettings): Promise<string> {
  const fromSecret = rawEnv.SETUP_TOKEN?.trim();
  if (fromSecret) return fromSecret;

  if (!dyn.setupToken) {
    dyn.setupToken = `setup_${generateRandomHex(16)}`;
    await saveDynamicSettings(rawEnv, dyn);
  }
  return dyn.setupToken;
}

function logSetupTokenHint(rawEnv: AppEnv, token: string): void {
  if (getSetupTokenSource(rawEnv) === "secret") {
    console.warn(
      JSON.stringify({
        event: "bootstrap_rejected_bad_setup_token",
        hint: "Use the SETUP_TOKEN secret you set at deploy time.",
      }),
    );
    return;
  }
  // Only reachable before the instance is initialized; the token is single-use and is
  // wiped from KV as soon as bootstrap locks the instance.
  console.log(
    JSON.stringify({
      event: "setup_token",
      setupToken: token,
      hint: "Paste this into the setup page of your Worker to finish initialization.",
    }),
  );
}

/**
 * All-in-one Zero-CLI first-run bootstrap:
 * Supports PAT-only (Web-first, Telegram optional), Bot-only (Telegram-first),
 * or PAT + Bot together in a single step!
 *
 * Requires the one-time setup token so a freshly deployed public `workers.dev` URL
 * cannot be claimed by whoever finds it first.
 */
export async function bootstrapHubInstance(params: {
  rawEnv: AppEnv;
  workerOrigin: string;
  setupToken?: string;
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

  const expectedSetupToken = await resolveSetupToken(params.rawEnv, dyn);
  if (!(await verifySecretToken(params.setupToken?.trim(), expectedSetupToken))) {
    logSetupTokenHint(params.rawEnv, expectedSetupToken);
    return {
      ok: false,
      setupTokenRequired: true,
      error:
        getSetupTokenSource(params.rawEnv) === "secret"
          ? "初始化令牌不正确：请填写部署时设置的 SETUP_TOKEN。"
          : "初始化令牌不正确：请在 Cloudflare 控制台 → Workers → 本 Worker → Logs（或 `npx wrangler tail`）中查找 `setup_token` 日志并复制令牌。",
    };
  }

  if (!hasWranglerEncryptionKey(params.rawEnv)) {
    return {
      ok: false,
      encKeyRequired: true,
      error: MISSING_ENC_KEY_ERROR,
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

  const encryptedGithubPat = patInput
    ? await encryptSecretValue(params.rawEnv, patInput)
    : dyn.encryptedGithubPat;
  const encryptedBotToken = botInput
    ? await encryptSecretValue(params.rawEnv, botInput)
    : dyn.encryptedBotToken;
  const encryptedTriggerSecret = params.rawEnv.TRIGGER_SECRET
    ? undefined
    : await encryptSecretValue(params.rawEnv, triggerSecret);
  const encryptedWebhookSecret = params.rawEnv.TG_WEBHOOK_SECRET
    ? undefined
    : await encryptSecretValue(params.rawEnv, webhookSecret);

  const nextDyn: DynamicHubSettings = {
    ...dyn,
    // Lock bootstrap immediately once GitHub PAT is configured on Web;
    // for Bot-only setup, lock upon Telegram `/start claim_...` so typos can be fixed before claiming.
    initialized: Boolean(patInput),
    githubLogin: githubLogin || dyn.githubLogin,
    botUsername: botUsername || dyn.botUsername,
    // Never write plaintext seeds into KV; store generated secrets encrypted under Wrangler secrets.
    bootstrapTriggerSecret: undefined,
    bootstrapWebhookSecret: undefined,
    encryptedTriggerSecret,
    encryptedWebhookSecret,
    encryptedGithubPat,
    encryptedBotToken,
    pendingClaimCode: claimCode,
    pendingClaimExpiresAtMs: claimCode ? nowMs + 20 * 60_000 : undefined,
    // Single-use: wipe once the instance locks. Bot-only setups keep it until the
    // Telegram claim so a typo'd Bot Token can still be corrected (with the token).
    setupToken: patInput ? undefined : dyn.setupToken,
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
  if (!hasWranglerEncryptionKey(params.rawEnv)) {
    return { ok: false, error: MISSING_ENC_KEY_ERROR };
  }

  const nowMs = params.nowMs ?? Date.now();
  const dyn = await loadDynamicSettings(params.rawEnv);
  const webhookSecret =
    params.rawEnv.TG_WEBHOOK_SECRET ||
    params.effectiveEnv.TG_WEBHOOK_SECRET ||
    generateRandomHex(20);

  const check = await verifyAndRegisterTelegramBot({
    botToken: params.botToken,
    workerOrigin: params.workerOrigin,
    webhookSecret,
  });
  if (!check.ok) return { ok: false, error: check.error };

  const encryptedBotToken = await encryptSecretValue(params.rawEnv, params.botToken.trim());
  const claimCode = `claim_${generateRandomHex(12)}`;

  dyn.botUsername = check.botUsername;
  dyn.bootstrapWebhookSecret = undefined;
  if (!params.rawEnv.TG_WEBHOOK_SECRET) {
    dyn.encryptedWebhookSecret = await encryptSecretValue(params.rawEnv, webhookSecret);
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
  if (!hasWranglerEncryptionKey(params.rawEnv)) {
    return { ok: false, error: MISSING_ENC_KEY_ERROR };
  }

  const pat = params.githubPat.trim();
  const check = await verifyGitHubPat(pat);
  if (!check.ok) {
    return { ok: false, error: check.error || "无效的 GitHub PAT" };
  }
  const dyn = await loadDynamicSettings(params.rawEnv);
  dyn.encryptedGithubPat = await encryptSecretValue(params.rawEnv, pat);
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
