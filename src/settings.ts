import { verifySecretToken } from "./crypto";
import { verifyGitHubPat } from "./github";
import type {
  AppEnv,
  DynamicHubSettings as BaseDynamicHubSettings,
  RuntimeSecrets,
  StoredEncryptedSecret,
  WizardSessionState,
} from "./types";

type DynamicHubSettings = BaseDynamicHubSettings & { botId?: string };

export const HUB_SETTINGS_KV_KEY = "hub:settings";
export const BOOTSTRAP_SETUP_TOKEN_KV_KEY = "hub:bootstrap_setup_token";
export const WIZARD_SESSION_KV_KEY = "hub:wizard";

/** Marks runtime secrets populated from KV so they are NEVER accepted as encryption seeds. */
const KV_BACKED_KEYS = Symbol("kvBackedKeys");

type TrackedEnv = AppEnv & {
  [KV_BACKED_KEYS]?: Set<keyof RuntimeSecrets>;
};

const MIN_ADMIN_KEY_LENGTH = 16;
const MAX_ADMIN_KEY_LENGTH = 256;
const VISIBLE_ASCII_ADMIN_KEY_RE = /^[\x21-\x7E]{16,256}$/;
const AUTO_SECRET_BYTES = 24;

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

function isValidEncryptedBlobShape(blob: unknown): blob is StoredEncryptedSecret {
  if (!blob || typeof blob !== "object" || Array.isArray(blob)) {
    return false;
  }
  const rec = blob as Record<string, unknown>;
  return (
    typeof rec.iv === "string" &&
    rec.iv.length > 0 &&
    typeof rec.cipher === "string" &&
    rec.cipher.length > 0
  );
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function decryptSecretValue(
  env: AppEnv,
  blob: StoredEncryptedSecret | null | undefined,
): Promise<string | undefined> {
  if (!isValidEncryptedBlobShape(blob)) return undefined;
  for (const candidate of collectWranglerDecryptCandidates(env, blob)) {
    const plain = await decryptWithSeed(candidate.seed, candidate.version, blob);
    if (plain !== undefined) return plain;
  }
  return undefined;
}

export async function loadDynamicSettingsRaw(env: AppEnv): Promise<DynamicHubSettings> {
  const raw = await env.STATE_KV.get<unknown>(HUB_SETTINGS_KV_KEY, "json");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return raw as DynamicHubSettings;
}

async function loadBootstrapSetupToken(env: AppEnv): Promise<string | undefined> {
  const raw = await env.STATE_KV.get(BOOTSTRAP_SETUP_TOKEN_KV_KEY);
  return readNonEmptyString(raw);
}

export async function deleteBootstrapSetupTokenBestEffort(env: AppEnv): Promise<void> {
  if (typeof env.STATE_KV.delete === "function") {
    await env.STATE_KV.delete(BOOTSTRAP_SETUP_TOKEN_KV_KEY).catch(() => {});
  }
}

export async function loadDynamicSettings(env: AppEnv): Promise<DynamicHubSettings> {
  const dyn = await loadDynamicSettingsRaw(env);
  if (!dyn.initialized && !readNonEmptyString(dyn.setupToken) && !env.SETUP_TOKEN?.trim()) {
    const dedicated = await loadBootstrapSetupToken(env);
    if (dedicated) {
      return { ...dyn, setupToken: dedicated };
    }
  }
  return dyn;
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
  hasStaticTriggerSecret: boolean;
  needsBootstrap: boolean;
  awaitingOwnerClaim: boolean;
}

export function computeBootstrapStatus(
  rawEnv: AppEnv,
  dyn: DynamicHubSettings,
): BootstrapStatusInfo {
  const hasBot = Boolean(
    rawEnv.TG_BOT_TOKEN?.trim() || isValidEncryptedBlobShape(dyn.encryptedBotToken),
  );
  const hasOwner = Boolean(rawEnv.TG_CHAT_ID?.trim() || readNonEmptyString(dyn.ownerChatId));
  const hasPat = Boolean(
    rawEnv.GITHUB_PAT?.trim() || isValidEncryptedBlobShape(dyn.encryptedGithubPat),
  );
  const initialized = Boolean(
    dyn.initialized ||
      rawEnv.GITHUB_PAT?.trim() ||
      (rawEnv.TG_BOT_TOKEN?.trim() && rawEnv.TG_CHAT_ID?.trim()),
  );
  const pendingClaimCode = readNonEmptyString(dyn.pendingClaimCode);
  return {
    initialized,
    hasBot,
    hasOwner,
    hasPat,
    hasEncryptionKey: hasWranglerEncryptionKey(rawEnv),
    hasStaticTriggerSecret: Boolean(rawEnv.TRIGGER_SECRET?.trim()),
    needsBootstrap: !initialized && !hasOwner,
    awaitingOwnerClaim:
      hasBot &&
      !hasOwner &&
      Boolean(pendingClaimCode) &&
      (!dyn.pendingClaimExpiresAtMs || Date.now() < dyn.pendingClaimExpiresAtMs),
  };
}

interface DecryptedBlobInfo {
  present: boolean;
  value?: string;
  needsReencrypt: boolean;
  usedLegacyKvSeed: boolean;
  failed: boolean;
}

interface DecryptedDynamicSecrets {
  trigger: DecryptedBlobInfo;
  webhook: DecryptedBlobInfo;
  bot: DecryptedBlobInfo;
  pat: DecryptedBlobInfo;
  aiKey: DecryptedBlobInfo;
  kvTriggerSecret?: string;
  kvWebhookSecret?: string;
  kvBotToken?: string;
  kvPat?: string;
  kvAiKey?: string;
  hasLegacyPlaintext: boolean;
}

type EncryptedSettingField =
  | "encryptedTriggerSecret"
  | "encryptedWebhookSecret"
  | "encryptedBotToken"
  | "encryptedGithubPat"
  | "encryptedAiApiKey";

async function decryptDynamicSecrets(
  env: AppEnv,
  dyn: DynamicHubSettings,
): Promise<DecryptedDynamicSecrets> {
  const encKey = env.ENC_KEY?.trim();
  const legacyTriggerPlain = readNonEmptyString(dyn.bootstrapTriggerSecret);
  const legacyWebhookPlain = readNonEmptyString(dyn.bootstrapWebhookSecret);
  const legacyKvSeeds: string[] = [];
  if (legacyTriggerPlain) {
    legacyKvSeeds.push(legacyTriggerPlain);
  }
  if (legacyWebhookPlain && !legacyKvSeeds.includes(legacyWebhookPlain)) {
    legacyKvSeeds.push(legacyWebhookPlain);
  }

  const decryptBlob = async (
    blob: unknown,
    allowLegacyKvSeed: boolean,
  ): Promise<DecryptedBlobInfo> => {
    if (blob === undefined || blob === null) {
      return {
        present: false,
        value: undefined,
        needsReencrypt: false,
        usedLegacyKvSeed: false,
        failed: false,
      };
    }
    if (!isValidEncryptedBlobShape(blob)) {
      return {
        present: true,
        value: undefined,
        needsReencrypt: false,
        usedLegacyKvSeed: false,
        failed: true,
      };
    }
    for (const cand of collectWranglerDecryptCandidates(env, blob)) {
      const plain = await decryptWithSeed(cand.seed, cand.version, blob);
      if (plain !== undefined) {
        return {
          present: true,
          value: plain,
          needsReencrypt: Boolean(encKey && cand.version !== 2),
          usedLegacyKvSeed: false,
          failed: false,
        };
      }
    }
    if (allowLegacyKvSeed && blob.v !== 2) {
      for (const seed of legacyKvSeeds) {
        const plain = await decryptWithSeed(seed, 1, blob);
        if (plain !== undefined) {
          return {
            present: true,
            value: plain,
            needsReencrypt: Boolean(encKey),
            usedLegacyKvSeed: true,
            failed: false,
          };
        }
      }
    }
    return {
      present: true,
      value: undefined,
      needsReencrypt: false,
      usedLegacyKvSeed: false,
      failed: true,
    };
  };

  // Always decrypt ALL stored dynamic ciphertexts — even when shadowed by static env vars —
  // so legacy KV-seed migration never drops or orphans a shadowed ciphertext.
  const [trigger, webhook, bot, pat, aiKey] = await Promise.all([
    decryptBlob(dyn.encryptedTriggerSecret, true),
    decryptBlob(dyn.encryptedWebhookSecret, true),
    decryptBlob(dyn.encryptedBotToken, true),
    decryptBlob(dyn.encryptedGithubPat, true),
    decryptBlob(dyn.encryptedAiApiKey, true),
  ]);

  return {
    trigger,
    webhook,
    bot,
    pat,
    aiKey,
    kvTriggerSecret: trigger.value ?? legacyTriggerPlain,
    kvWebhookSecret: webhook.value ?? legacyWebhookPlain,
    kvBotToken: bot.value,
    kvPat: pat.value,
    kvAiKey: aiKey.value,
    hasLegacyPlaintext: Boolean(legacyTriggerPlain || legacyWebhookPlain),
  };
}

function hasAnyFailedLegacyBlob(
  dyn: DynamicHubSettings,
  decrypted: DecryptedDynamicSecrets,
  skipFields?: ReadonlySet<EncryptedSettingField>,
): boolean {
  const checks: Array<[EncryptedSettingField, DecryptedBlobInfo, unknown]> = [
    ["encryptedTriggerSecret", decrypted.trigger, dyn.encryptedTriggerSecret],
    ["encryptedWebhookSecret", decrypted.webhook, dyn.encryptedWebhookSecret],
    ["encryptedBotToken", decrypted.bot, dyn.encryptedBotToken],
    ["encryptedGithubPat", decrypted.pat, dyn.encryptedGithubPat],
    ["encryptedAiApiKey", decrypted.aiKey, dyn.encryptedAiApiKey],
  ];
  for (const [field, info, blob] of checks) {
    if (skipFields?.has(field)) continue;
    const version = isValidEncryptedBlobShape(blob) ? blob.v : undefined;
    if (info.failed && version !== 2) {
      return true;
    }
  }
  return false;
}

function needsTriggerCipherReplacement(
  dyn: DynamicHubSettings,
  decrypted: DecryptedDynamicSecrets,
  skipFields?: ReadonlySet<EncryptedSettingField>,
): boolean {
  if (skipFields?.has("encryptedTriggerSecret")) return false;
  if (!decrypted.kvTriggerSecret) return false;
  return (
    decrypted.trigger.needsReencrypt ||
    !isValidEncryptedBlobShape(dyn.encryptedTriggerSecret) ||
    decrypted.trigger.failed
  );
}

function needsWebhookCipherReplacement(
  dyn: DynamicHubSettings,
  decrypted: DecryptedDynamicSecrets,
  skipFields?: ReadonlySet<EncryptedSettingField>,
): boolean {
  if (skipFields?.has("encryptedWebhookSecret")) return false;
  if (!decrypted.kvWebhookSecret) return false;
  return (
    decrypted.webhook.needsReencrypt ||
    !isValidEncryptedBlobShape(dyn.encryptedWebhookSecret) ||
    decrypted.webhook.failed
  );
}

function checkMigrationNeeded(
  env: AppEnv,
  dyn: DynamicHubSettings,
  decrypted: DecryptedDynamicSecrets,
  skipFields?: ReadonlySet<EncryptedSettingField>,
): boolean {
  const encKey = env.ENC_KEY?.trim();
  if (!encKey) return false;
  const anyLegacyBlobFailed = hasAnyFailedLegacyBlob(dyn, decrypted, skipFields);
  const legacyTriggerPlain = readNonEmptyString(dyn.bootstrapTriggerSecret);
  const legacyWebhookPlain = readNonEmptyString(dyn.bootstrapWebhookSecret);
  const triggerReplace = needsTriggerCipherReplacement(dyn, decrypted, skipFields);
  const webhookReplace = needsWebhookCipherReplacement(dyn, decrypted, skipFields);

  const canClearTriggerSeed =
    !anyLegacyBlobFailed &&
    Boolean(legacyTriggerPlain) &&
    (Boolean(skipFields?.has("encryptedTriggerSecret")) ||
      Boolean(decrypted.trigger.value) ||
      triggerReplace);
  const canClearWebhookSeed =
    !anyLegacyBlobFailed &&
    Boolean(legacyWebhookPlain) &&
    (Boolean(skipFields?.has("encryptedWebhookSecret")) ||
      Boolean(decrypted.webhook.value) ||
      webhookReplace);

  return (
    canClearTriggerSeed ||
    canClearWebhookSeed ||
    triggerReplace ||
    webhookReplace ||
    (!skipFields?.has("encryptedBotToken") &&
      Boolean(decrypted.kvBotToken) &&
      decrypted.bot.needsReencrypt) ||
    (!skipFields?.has("encryptedGithubPat") &&
      Boolean(decrypted.kvPat) &&
      decrypted.pat.needsReencrypt) ||
    (!skipFields?.has("encryptedAiApiKey") &&
      Boolean(decrypted.kvAiKey) &&
      decrypted.aiKey.needsReencrypt)
  );
}

async function buildMigratedDynamicSettings(
  env: AppEnv,
  dyn: DynamicHubSettings,
  decrypted: DecryptedDynamicSecrets,
  skipFields?: ReadonlySet<EncryptedSettingField>,
): Promise<{
  migrated: DynamicHubSettings;
  changed: boolean;
  anyLegacyBlobFailed: boolean;
}> {
  const encKey = env.ENC_KEY?.trim();
  if (!encKey) {
    return { migrated: { ...dyn }, changed: false, anyLegacyBlobFailed: false };
  }

  const anyLegacyBlobFailed = hasAnyFailedLegacyBlob(dyn, decrypted, skipFields);
  const migrated: DynamicHubSettings = { ...dyn };
  let changed = false;

  // Track whether each fallback secret has a verified v2 replacement ciphertext before clearing plaintext.
  let triggerCipherReady =
    Boolean(skipFields?.has("encryptedTriggerSecret")) || Boolean(decrypted.trigger.value);
  let webhookCipherReady =
    Boolean(skipFields?.has("encryptedWebhookSecret")) || Boolean(decrypted.webhook.value);

  if (needsTriggerCipherReplacement(dyn, decrypted, skipFields) && decrypted.kvTriggerSecret) {
    migrated.encryptedTriggerSecret = await encryptWithSeed(encKey, 2, decrypted.kvTriggerSecret);
    triggerCipherReady = true;
    changed = true;
  }
  if (needsWebhookCipherReplacement(dyn, decrypted, skipFields) && decrypted.kvWebhookSecret) {
    migrated.encryptedWebhookSecret = await encryptWithSeed(encKey, 2, decrypted.kvWebhookSecret);
    webhookCipherReady = true;
    changed = true;
  }
  if (
    !skipFields?.has("encryptedBotToken") &&
    decrypted.kvBotToken &&
    decrypted.bot.needsReencrypt
  ) {
    migrated.encryptedBotToken = await encryptWithSeed(encKey, 2, decrypted.kvBotToken);
    changed = true;
  }
  if (
    !skipFields?.has("encryptedGithubPat") &&
    decrypted.kvPat &&
    decrypted.pat.needsReencrypt
  ) {
    migrated.encryptedGithubPat = await encryptWithSeed(encKey, 2, decrypted.kvPat);
    changed = true;
  }
  if (
    !skipFields?.has("encryptedAiApiKey") &&
    decrypted.kvAiKey &&
    decrypted.aiKey.needsReencrypt
  ) {
    migrated.encryptedAiApiKey = await encryptWithSeed(encKey, 2, decrypted.kvAiKey);
    changed = true;
  }

  // Clear each legacy plaintext seed ONLY AFTER all dependent v1 ciphertexts migrated
  // AND the fallback secret itself is backed by a valid encrypted ciphertext (or overwritten).
  const hasTriggerPlain = readNonEmptyString(dyn.bootstrapTriggerSecret) !== undefined;
  const hasWebhookPlain = readNonEmptyString(dyn.bootstrapWebhookSecret) !== undefined;

  if (!anyLegacyBlobFailed) {
    if (dyn.bootstrapTriggerSecret !== undefined && (!hasTriggerPlain || triggerCipherReady)) {
      migrated.bootstrapTriggerSecret = undefined;
      changed = true;
    }
    if (dyn.bootstrapWebhookSecret !== undefined && (!hasWebhookPlain || webhookCipherReady)) {
      migrated.bootstrapWebhookSecret = undefined;
      changed = true;
    }
  } else if (decrypted.hasLegacyPlaintext) {
    console.warn(
      JSON.stringify({
        event: "settings_migration_preserved_legacy_seed",
        reason: "One or more legacy ciphertexts failed to decrypt; preserving legacy KV seeds.",
      }),
    );
  }

  return { migrated, changed, anyLegacyBlobFailed };
}

export interface ResolveEffectiveEnvOptions {
  /**
   * When `false`, read paths skip legacy migration KV writes to avoid KV 429 rate limits
   * and stale-snapshot races on HTTP, webhook, and scheduled paths. Defaults to `true`.
   */
  allowMigration?: boolean;
}

/**
 * Applies any pending legacy encryption migration in memory so an explicit `hub:settings`
 * mutation path folds re-encryption into its own single `saveDynamicSettings` KV write.
 */
export async function applyPendingLegacyMigration(
  rawEnv: AppEnv,
  dyn: DynamicHubSettings,
  skipFields?: ReadonlySet<EncryptedSettingField>,
): Promise<DynamicHubSettings> {
  if (!rawEnv.ENC_KEY?.trim()) {
    return { ...dyn };
  }
  const decrypted = await decryptDynamicSecrets(rawEnv, dyn);
  if (!checkMigrationNeeded(rawEnv, dyn, decrypted, skipFields)) {
    return { ...dyn };
  }
  const { migrated } = await buildMigratedDynamicSettings(rawEnv, dyn, decrypted, skipFields);
  return migrated;
}

/**
 * Resolves effective runtime configuration by layering dynamic Telegram/Web settings
 * stored in KV (AES-256-GCM encrypted with Wrangler secrets) on top of static Wrangler secrets/vars.
 *
 * Production HTTP/webhook/cron entry points pass `{ allowMigration: false }` so read paths
 * remain 100% write-free and migration folds cleanly into explicit `hub:settings` mutations.
 */
export async function resolveEffectiveEnv(
  env: AppEnv,
  options: ResolveEffectiveEnvOptions = {},
): Promise<AppEnv> {
  const dyn = await loadDynamicSettingsRaw(env);
  const decrypted = await decryptDynamicSecrets(env, dyn);
  const encKey = env.ENC_KEY?.trim();
  const migrationNeeded = checkMigrationNeeded(env, dyn, decrypted);
  const allowMigration = options.allowMigration !== false;

  if (migrationNeeded && allowMigration) {
    try {
      const { migrated, changed, anyLegacyBlobFailed } = await buildMigratedDynamicSettings(
        env,
        dyn,
        decrypted,
      );
      if (changed) {
        await saveDynamicSettings(env, migrated);
        console.log(
          JSON.stringify({
            event: anyLegacyBlobFailed
              ? "settings_migrated_partial_to_enc_key"
              : "settings_migrated_to_enc_key",
          }),
        );
      }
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
    (decrypted.hasLegacyPlaintext ||
      decrypted.bot.usedLegacyKvSeed ||
      decrypted.pat.usedLegacyKvSeed ||
      decrypted.aiKey.usedLegacyKvSeed)
  ) {
    console.warn(
      JSON.stringify({
        event: "legacy_kv_seed_in_use",
        hint: "Set ENC_KEY Wrangler secret so KV-stored secrets are re-encrypted off legacy KV seeds.",
      }),
    );
  }

  const kvBackedKeys = new Set<keyof RuntimeSecrets>();
  if (!env.TRIGGER_SECRET && decrypted.kvTriggerSecret) kvBackedKeys.add("TRIGGER_SECRET");
  if (!env.TG_WEBHOOK_SECRET && decrypted.kvWebhookSecret) kvBackedKeys.add("TG_WEBHOOK_SECRET");
  if (!env.TG_BOT_TOKEN && decrypted.kvBotToken) kvBackedKeys.add("TG_BOT_TOKEN");

  const resolved: TrackedEnv = {
    ...env,
    TRIGGER_SECRET: env.TRIGGER_SECRET || decrypted.kvTriggerSecret,
    TG_WEBHOOK_SECRET: env.TG_WEBHOOK_SECRET || decrypted.kvWebhookSecret,
    TG_CHAT_ID: env.TG_CHAT_ID || readNonEmptyString(dyn.ownerChatId),
    TG_BOT_TOKEN: env.TG_BOT_TOKEN || decrypted.kvBotToken,
    GITHUB_PAT: decrypted.kvPat || env.GITHUB_PAT,
    DEFAULT_TIMEZONE: readNonEmptyString(dyn.defaultTimezone) || env.DEFAULT_TIMEZONE || "Asia/Shanghai",
    PAT_EXPIRES_AT: dyn.patExpiresAt !== undefined ? dyn.patExpiresAt : env.PAT_EXPIRES_AT,
    AI_API_KEY: decrypted.kvAiKey || env.AI_API_KEY,
    AI_BASE_URL: readNonEmptyString(dyn.aiBaseUrl) || env.AI_BASE_URL,
    AI_MODEL: readNonEmptyString(dyn.aiModel) || env.AI_MODEL,
  };
  if (kvBackedKeys.size > 0) {
    resolved[KV_BACKED_KEYS] = kvBackedKeys;
  }
  return resolved;
}

async function deleteTelegramWebhookBestEffort(botToken: string): Promise<boolean> {
  try {
    const resp = await fetch(`https://api.telegram.org/bot${botToken}/deleteWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ drop_pending_updates: false }),
    });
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

function extractTelegramBotIdFromToken(botToken: string | undefined): string | undefined {
  if (!botToken) return undefined;
  const m = /^(\d{6,}):/.exec(botToken.trim());
  return m?.[1];
}

async function verifyTelegramBotToken(
  botToken: string,
): Promise<
  | { ok: true; botUsername: string; botId: string }
  | { ok: false; error: string }
> {
  const token = botToken.trim();
  const tokenBotId = /^(\d{6,}):[A-Za-z0-9_-]{20,}$/.exec(token)?.[1];
  if (!tokenBotId) {
    return {
      ok: false,
      error: "Bot Token 格式不正确（应类似 123456789:AAH...，请从 @BotFather 复制）",
    };
  }

  const tgBase = `https://api.telegram.org/bot${token}`;
  let meResp: Response;
  try {
    meResp = await fetch(`${tgBase}/getMe`);
  } catch (err) {
    return {
      ok: false,
      error: `无法连接 Telegram API 验证 Bot Token：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!meResp.ok) {
    await meResp.body?.cancel().catch(() => {});
    return { ok: false, error: `Telegram Bot Token 无效（HTTP ${meResp.status}）` };
  }
  let meJson: { ok?: boolean; result?: { id?: unknown; username?: string } };
  try {
    meJson = (await meResp.json()) as {
      ok?: boolean;
      result?: { id?: unknown; username?: string };
    };
  } catch {
    return { ok: false, error: "Telegram getMe 返回了无效 JSON，请稍后重试" };
  }
  const botUsername = meJson.result?.username;
  if (!meJson.ok || !botUsername) {
    return { ok: false, error: "未能获取 Bot 用户名，请确认 Token 是否有效" };
  }

  const rawId = meJson.result?.id;
  const botId =
    typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : tokenBotId;

  return { ok: true, botUsername, botId };
}

async function registerTelegramBotWebhook(params: {
  botToken: string;
  workerOrigin: string;
  webhookSecret: string;
  dropPendingUpdates: boolean;
}): Promise<{ ok: true; commandsSynced: boolean } | { ok: false; error: string }> {
  const tgBase = `https://api.telegram.org/bot${params.botToken.trim()}`;
  const webhookUrl = `${params.workerOrigin.replace(/\/+$/, "")}/telegram/webhook`;

  let whResp: Response;
  try {
    whResp = await fetch(`${tgBase}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: webhookUrl,
        secret_token: params.webhookSecret,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: params.dropPendingUpdates,
      }),
    });
  } catch (err) {
    return {
      ok: false,
      error: `注册 Telegram Webhook 网络失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let whJson: { ok?: boolean; description?: string } = {};
  try {
    whJson = (await whResp.json()) as { ok?: boolean; description?: string };
  } catch {
    if (!whResp.ok) {
      return { ok: false, error: `注册 Telegram Webhook 失败：HTTP ${whResp.status}` };
    }
  }
  if (!whResp.ok || !whJson.ok) {
    return {
      ok: false,
      error: `注册 Telegram Webhook 失败：${whJson.description || `HTTP ${whResp.status}`}`,
    };
  }

  // `setMyCommands` is cosmetic; never abort bot registration or throw an unhandled rejection if it fails.
  let commandsSynced = true;
  try {
    const cmdResp = await fetch(`${tgBase}/setMyCommands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commands: HUB_BOT_COMMANDS }),
    });
    if (!cmdResp.ok) {
      commandsSynced = false;
      await cmdResp.body?.cancel().catch(() => {});
      console.warn(
        JSON.stringify({
          event: "telegram_set_my_commands_failed",
          status: cmdResp.status,
        }),
      );
    } else {
      try {
        const cmdJson = (await cmdResp.json()) as { ok?: boolean; description?: string };
        if (cmdJson && cmdJson.ok === false) {
          commandsSynced = false;
          console.warn(
            JSON.stringify({
              event: "telegram_set_my_commands_failed",
              description: cmdJson.description,
            }),
          );
        }
      } catch {
        // Non-JSON 200 response: treat as best-effort success
      }
    }
  } catch (err) {
    commandsSynced = false;
    console.warn(
      JSON.stringify({
        event: "telegram_set_my_commands_error",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  return { ok: true, commandsSynced };
}

function classifyBotBindMode(params: {
  oldBotToken: string | undefined;
  storedBotId: string | undefined;
  hasExistingBotBlob: boolean;
  nextBotToken: string;
  nextBotId: string;
  confirmBotReplace?: boolean;
}): { mode: BotBindMode; isConfirmedCrossBot: boolean } {
  const { oldBotToken, hasExistingBotBlob, nextBotToken, nextBotId } = params;
  const storedBotId = readNonEmptyString(params.storedBotId);
  const oldBotId =
    storedBotId && /^[1-9]\d*$/.test(storedBotId)
      ? storedBotId
      : extractTelegramBotIdFromToken(oldBotToken);

  if (!oldBotToken && !oldBotId && !hasExistingBotBlob) {
    return { mode: "first_bind", isConfirmedCrossBot: false };
  }
  if (oldBotToken === nextBotToken || oldBotId === nextBotId) {
    return { mode: "same_bot_update", isConfirmedCrossBot: false };
  }
  if (oldBotId) {
    return { mode: "cross_bot_rotation", isConfirmedCrossBot: true };
  }
  return {
    mode: params.confirmBotReplace === true ? "cross_bot_rotation" : "unknown",
    isConfirmedCrossBot: false,
  };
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
  usingStaticOwner?: boolean;
  triggerSecret?: string;
  commandsSynced?: boolean;
  oldWebhookDeleted?: boolean;
}

/** Where the deployer can find the one-time setup token (never the token itself). */
export type SetupTokenSource = "secret" | "logs";

export function getSetupTokenSource(rawEnv: AppEnv): SetupTokenSource {
  return rawEnv.SETUP_TOKEN?.trim() ? "secret" : "logs";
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

async function deriveBootstrapSetupToken(seed: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(seed),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode("action-cron-hub:bootstrap-setup-token:v1"),
  );
  const hex = Array.from(new Uint8Array(digest, 0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `setup_${hex}`;
}

/**
 * Reuses a stored setup token and stores newly issued tokens on the dedicated KV key.
 * Requests that see the same KV miss derive the same token from a Wrangler secret.
 */
async function ensureDedicatedSetupToken(
  rawEnv: AppEnv,
  rawDyn: DynamicHubSettings,
  logOnCreate: boolean,
): Promise<string | undefined> {
  const legacyInSettings = readNonEmptyString(rawDyn.setupToken);
  if (legacyInSettings) {
    return legacyInSettings;
  }
  const existing = await loadBootstrapSetupToken(rawEnv);
  if (existing) {
    return existing;
  }

  const seed = getWranglerEncryptionSeed(rawEnv);
  let token = seed
    ? await deriveBootstrapSetupToken(seed.seed)
    : `setup_${generateRandomHex(16)}`;
  try {
    await rawEnv.STATE_KV.put(BOOTSTRAP_SETUP_TOKEN_KV_KEY, token);
  } catch {
    let storedToken: string | undefined;
    try {
      storedToken = await loadBootstrapSetupToken(rawEnv);
    } catch {
      // A later request can retry issuance.
    }
    if (storedToken) {
      token = storedToken;
    } else if (!seed) {
      return undefined;
    }
  }
  if (logOnCreate) {
    logSetupTokenHint(rawEnv, token);
  }
  return token;
}

/**
 * Ensures first-time zero-CLI setups without a `SETUP_TOKEN` Wrangler secret never deadlock:
 * when the setup page queries `/api/bootstrap/status` before initialization, issues the
 * one-time fallback token onto `hub:bootstrap_setup_token` (never writing `hub:settings`)
 * and prints it to Worker Logs.
 */
export async function ensureBootstrapSetupTokenIssued(
  rawEnv: AppEnv,
  rawDyn: DynamicHubSettings,
): Promise<void> {
  const status = computeBootstrapStatus(rawEnv, rawDyn);
  if (
    status.initialized ||
    getSetupTokenSource(rawEnv) !== "logs" ||
    readNonEmptyString(rawDyn.setupToken)
  ) {
    return;
  }
  await ensureDedicatedSetupToken(rawEnv, rawDyn, true);
}

/**
 * Returns the one-time setup token guarding `POST /api/bootstrap`.
 *
 * - Preferred: a `SETUP_TOKEN` Wrangler secret chosen at deploy time.
 * - Fallback (no secret set): checks legacy `dyn.setupToken` and dedicated
 *   `hub:bootstrap_setup_token`, issuing a fallback when both are absent.
 */
async function resolveSetupToken(
  rawEnv: AppEnv,
  rawDyn: DynamicHubSettings,
): Promise<string | undefined> {
  const fromSecret = rawEnv.SETUP_TOKEN?.trim();
  if (fromSecret) return fromSecret;
  return ensureDedicatedSetupToken(rawEnv, rawDyn, false);
}

function validateCustomAdminKey(customAdminKey: string): string | null {
  if (
    customAdminKey.length < MIN_ADMIN_KEY_LENGTH ||
    customAdminKey.length > MAX_ADMIN_KEY_LENGTH
  ) {
    return `自定义网页管理密钥长度需在 ${MIN_ADMIN_KEY_LENGTH} 到 ${MAX_ADMIN_KEY_LENGTH} 个可见 ASCII 字符之间，请修改或留空自动生成。`;
  }
  if (!VISIBLE_ASCII_ADMIN_KEY_RE.test(customAdminKey)) {
    return "自定义网页管理密钥仅支持可见 ASCII 字符（不能包含中文、空格或控制字符），以便浏览器在 Authorization 请求头中安全发送。";
  }
  return null;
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
  confirmBotReplace?: boolean;
  nowMs?: number;
}): Promise<BootstrapResult> {
  const nowMs = params.nowMs ?? Date.now();
  const dyn = await loadDynamicSettingsRaw(params.rawEnv);
  const status = computeBootstrapStatus(params.rawEnv, dyn);

  if (status.initialized) {
    return {
      ok: false,
      error: "实例已完成初始化并锁定，无法重复执行初始化。",
    };
  }

  const expectedSetupToken = await resolveSetupToken(params.rawEnv, dyn);
  if (!(await verifySecretToken(params.setupToken?.trim(), expectedSetupToken))) {
    if (expectedSetupToken) {
      logSetupTokenHint(params.rawEnv, expectedSetupToken);
    }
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
  const customAdminKey = params.customAdminKey?.trim() || "";
  const staticTriggerSecret = params.rawEnv.TRIGGER_SECRET?.trim() || "";
  const staticBotToken = params.rawEnv.TG_BOT_TOKEN?.trim() || "";
  const staticWebhookSecret = params.rawEnv.TG_WEBHOOK_SECRET?.trim() || "";
  const hasStaticOwner = Boolean(params.rawEnv.TG_CHAT_ID?.trim());

  if (!patInput && !botInput) {
    return {
      ok: false,
      error: "请至少填写 GitHub PAT（推荐）或 Telegram Bot Token 其中一项。",
    };
  }

  // Validate static-env conflicts and custom admin key constraints BEFORE any PAT or Webhook side effects!
  if (staticTriggerSecret && customAdminKey) {
    return {
      ok: false,
      error:
        "当前实例已通过环境变量静态配置 TRIGGER_SECRET，初始化时请将「自定义网页管理密钥」留空，激活后请使用预配置的 TRIGGER_SECRET 解锁控制台。",
    };
  }

  if (customAdminKey) {
    const keyErr = validateCustomAdminKey(customAdminKey);
    if (keyErr) {
      return { ok: false, error: keyErr };
    }
  }

  if (staticBotToken && botInput) {
    return {
      ok: false,
      error:
        "当前实例已通过 Wrangler Secret / 环境变量静态配置 TG_BOT_TOKEN，请移除该静态 Secret 或使用 `npx wrangler secret put TG_BOT_TOKEN` 更新。",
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

  const decryptedPrev = await decryptDynamicSecrets(params.rawEnv, dyn);
  const oldBotToken = decryptedPrev.kvBotToken;

  const dynamicTriggerSecret = staticTriggerSecret
    ? undefined
    : customAdminKey || decryptedPrev.kvTriggerSecret || generateRandomHex(AUTO_SECRET_BYTES);

  let botUsername: string | undefined;
  let botId: string | undefined;
  let claimCode: string | undefined;
  let commandsSynced: boolean | undefined;
  let webhookSecretForNewBot: string | undefined;
  let isConfirmedCrossBot = false;
  let botMode: BotBindMode | undefined;

  if (botInput) {
    const verifiedBot = await verifyTelegramBotToken(botInput);
    if (!verifiedBot.ok) {
      return { ok: false, error: verifiedBot.error };
    }
    const classification = classifyBotBindMode({
      oldBotToken,
      storedBotId: dyn.botId,
      hasExistingBotBlob: decryptedPrev.bot.present,
      nextBotToken: botInput,
      nextBotId: verifiedBot.botId,
      confirmBotReplace: params.confirmBotReplace,
    });
    botMode = classification.mode;
    isConfirmedCrossBot = classification.isConfirmedCrossBot;

    const existingWebhookSecret = decryptedPrev.kvWebhookSecret || "";
    webhookSecretForNewBot =
      staticWebhookSecret ||
      (botMode === "cross_bot_rotation"
        ? generateRandomHex(AUTO_SECRET_BYTES)
        : existingWebhookSecret || generateRandomHex(AUTO_SECRET_BYTES));

    const reg = await registerTelegramBotWebhook({
      botToken: botInput,
      workerOrigin: params.workerOrigin,
      webhookSecret: webhookSecretForNewBot,
      dropPendingUpdates: botMode === "first_bind" || botMode === "cross_bot_rotation",
    });
    if (!reg.ok) {
      return { ok: false, error: reg.error };
    }
    botUsername = verifiedBot.botUsername;
    botId = verifiedBot.botId;
    commandsSynced = reg.commandsSynced;
    if (!hasStaticOwner && (!readNonEmptyString(dyn.ownerChatId) || botMode === "cross_bot_rotation")) {
      claimCode = `claim_${generateRandomHex(12)}`;
    }
  }

  // Fold pending legacy migration cleanly into this write, preserving legacy seeds for any
  // retained ciphertext that cannot be decrypted, and never clobbering an existing Bot's
  // webhook secret or pending claim when completing bootstrap with PAT only!
  const overwrittenFields = new Set<EncryptedSettingField>();
  if (patInput) overwrittenFields.add("encryptedGithubPat");
  if (botInput) {
    overwrittenFields.add("encryptedBotToken");
    if (!staticWebhookSecret) {
      overwrittenFields.add("encryptedWebhookSecret");
    }
  }
  if (!staticTriggerSecret) {
    overwrittenFields.add("encryptedTriggerSecret");
  }

  const nextDyn = await applyPendingLegacyMigration(params.rawEnv, dyn, overwrittenFields);

  if (patInput) {
    nextDyn.encryptedGithubPat = await encryptSecretValue(params.rawEnv, patInput);
    nextDyn.githubLogin = githubLogin || nextDyn.githubLogin;
    nextDyn.initialized = true;
    nextDyn.setupToken = undefined;
  } else if (botInput && hasStaticOwner) {
    nextDyn.initialized = true;
    nextDyn.setupToken = undefined;
  } else {
    nextDyn.initialized = Boolean(nextDyn.initialized);
  }

  if (dynamicTriggerSecret) {
    nextDyn.encryptedTriggerSecret = await encryptSecretValue(params.rawEnv, dynamicTriggerSecret);
  }

  if (botInput && botUsername) {
    nextDyn.botUsername = botUsername;
    nextDyn.botId = botId;
    nextDyn.encryptedBotToken = await encryptSecretValue(params.rawEnv, botInput);
    if (!staticWebhookSecret && webhookSecretForNewBot) {
      nextDyn.encryptedWebhookSecret = await encryptSecretValue(
        params.rawEnv,
        webhookSecretForNewBot,
      );
    }
    if (botMode === "cross_bot_rotation") {
      nextDyn.ownerChatId = undefined;
    }
    nextDyn.pendingClaimCode = claimCode;
    nextDyn.pendingClaimExpiresAtMs = claimCode ? nowMs + 20 * 60_000 : undefined;
  }

  await saveDynamicSettings(params.rawEnv, nextDyn);

  if (nextDyn.initialized) {
    await deleteBootstrapSetupTokenBestEffort(params.rawEnv);
  }

  let oldWebhookDeleted: boolean | undefined;
  if (botInput && isConfirmedCrossBot && oldBotToken) {
    oldWebhookDeleted = await deleteTelegramWebhookBestEffort(oldBotToken);
  }

  return {
    ok: true,
    githubLogin,
    botUsername,
    claimUrl:
      botUsername && claimCode && !hasStaticOwner
        ? `https://t.me/${botUsername}?start=${claimCode}`
        : undefined,
    ...(botInput && hasStaticOwner ? { usingStaticOwner: true } : {}),
    // NEVER echo/return static TRIGGER_SECRET in HTTP responses!
    triggerSecret: dynamicTriggerSecret,
    ...(commandsSynced !== undefined ? { commandsSynced } : {}),
    ...(oldWebhookDeleted !== undefined ? { oldWebhookDeleted } : {}),
  };
}

export type BotBindMode = "first_bind" | "same_bot_update" | "cross_bot_rotation" | "unknown";

export interface BindTelegramBotResult {
  ok: boolean;
  error?: string;
  botUsername?: string;
  claimUrl?: string;
  usingStaticOwner?: boolean;
  mode?: BotBindMode;
  oldWebhookDeleted?: boolean;
  commandsSynced?: boolean;
  warning?: string;
}

/**
 * Allows an already-authenticated Web Console owner who initially skipped Telegram
 * to bind, refresh, or rotate their Telegram Bot in 1 click!
 */
export async function bindOrRotateTelegramBot(params: {
  rawEnv: AppEnv;
  effectiveEnv: AppEnv;
  workerOrigin: string;
  botToken: string;
  confirmBotReplace?: boolean;
  nowMs?: number;
}): Promise<BindTelegramBotResult> {
  if (params.rawEnv.TG_BOT_TOKEN?.trim()) {
    return {
      ok: false,
      error:
        "当前实例已通过 Wrangler Secret / 环境变量静态配置 TG_BOT_TOKEN（优先级高于网页动态绑定），请使用 `npx wrangler secret put TG_BOT_TOKEN` 或在 Cloudflare 控制台更新/移除该静态 Secret。",
    };
  }

  if (!hasWranglerEncryptionKey(params.rawEnv)) {
    return { ok: false, error: MISSING_ENC_KEY_ERROR };
  }

  const nextBotToken = params.botToken.trim();
  const nowMs = params.nowMs ?? Date.now();
  const verifiedBot = await verifyTelegramBotToken(nextBotToken);
  if (!verifiedBot.ok) {
    return { ok: false, error: verifiedBot.error };
  }

  const dyn = await loadDynamicSettingsRaw(params.rawEnv);
  const decrypted = await decryptDynamicSecrets(params.rawEnv, dyn);
  const oldBotToken = decrypted.kvBotToken;

  const { mode, isConfirmedCrossBot } = classifyBotBindMode({
    oldBotToken,
    storedBotId: dyn.botId,
    hasExistingBotBlob: decrypted.bot.present,
    nextBotToken,
    nextBotId: verifiedBot.botId,
    confirmBotReplace: params.confirmBotReplace,
  });

  const staticWebhookSecret = params.rawEnv.TG_WEBHOOK_SECRET?.trim() || "";
  const existingDynamicWebhookSecret =
    decrypted.kvWebhookSecret || params.effectiveEnv.TG_WEBHOOK_SECRET?.trim() || "";
  const webhookSecret =
    staticWebhookSecret ||
    (mode === "cross_bot_rotation"
      ? generateRandomHex(AUTO_SECRET_BYTES)
      : existingDynamicWebhookSecret || generateRandomHex(AUTO_SECRET_BYTES));

  const reg = await registerTelegramBotWebhook({
    botToken: nextBotToken,
    workerOrigin: params.workerOrigin,
    webhookSecret,
    dropPendingUpdates: mode === "first_bind" || mode === "cross_bot_rotation",
  });
  if (!reg.ok) {
    return { ok: false, error: reg.error };
  }

  const overwrittenFields = new Set<EncryptedSettingField>(["encryptedBotToken"]);
  if (!staticWebhookSecret) {
    overwrittenFields.add("encryptedWebhookSecret");
  }
  const nextDyn = await applyPendingLegacyMigration(params.rawEnv, dyn, overwrittenFields);

  nextDyn.botUsername = verifiedBot.botUsername;
  nextDyn.botId = verifiedBot.botId;
  nextDyn.encryptedBotToken = await encryptSecretValue(params.rawEnv, nextBotToken);
  if (!staticWebhookSecret) {
    nextDyn.encryptedWebhookSecret = await encryptSecretValue(params.rawEnv, webhookSecret);
  }

  const hasStaticOwner = Boolean(params.rawEnv.TG_CHAT_ID?.trim());
  let claimUrl: string | undefined;

  if (hasStaticOwner) {
    // Static TG_CHAT_ID governs ownership; `/start claim_...` is inactive, so never emit an unusable claim link.
    if (mode === "cross_bot_rotation") {
      nextDyn.ownerChatId = undefined;
    }
    nextDyn.pendingClaimCode = undefined;
    nextDyn.pendingClaimExpiresAtMs = undefined;
  } else if (mode === "cross_bot_rotation") {
    nextDyn.ownerChatId = undefined;
    const claimCode = `claim_${generateRandomHex(12)}`;
    nextDyn.pendingClaimCode = claimCode;
    nextDyn.pendingClaimExpiresAtMs = nowMs + 20 * 60_000;
    claimUrl = `https://t.me/${verifiedBot.botUsername}?start=${claimCode}`;
  } else if (
    (mode === "same_bot_update" || mode === "unknown") &&
    readNonEmptyString(nextDyn.ownerChatId)
  ) {
    // Clear leftover claim data when preserving the existing owner.
    nextDyn.pendingClaimCode = undefined;
    nextDyn.pendingClaimExpiresAtMs = undefined;
  } else {
    const claimCode = `claim_${generateRandomHex(12)}`;
    nextDyn.pendingClaimCode = claimCode;
    nextDyn.pendingClaimExpiresAtMs = nowMs + 20 * 60_000;
    claimUrl = `https://t.me/${verifiedBot.botUsername}?start=${claimCode}`;
  }

  const closesBootstrap = hasStaticOwner && nextDyn.initialized !== true;
  if (closesBootstrap) {
    nextDyn.initialized = true;
    nextDyn.setupToken = undefined;
  }
  await saveDynamicSettings(params.rawEnv, nextDyn);
  if (closesBootstrap) {
    await deleteBootstrapSetupTokenBestEffort(params.rawEnv);
  }

  // Only delete the old bot's webhook AFTER KV persistence succeeds AND Bot ID confirmedly changed.
  const warnings: string[] = [];
  let oldWebhookDeleted: boolean | undefined;
  if (isConfirmedCrossBot && oldBotToken) {
    oldWebhookDeleted = await deleteTelegramWebhookBestEffort(oldBotToken);
    if (!oldWebhookDeleted && staticWebhookSecret) {
      warnings.push(
        "新 Bot 已生效，但未能自动撤销旧 Bot 的 Webhook；由于当前使用静态 TG_WEBHOOK_SECRET，请手动吊销旧 Bot 的 Webhook。",
      );
    }
  }
  if (!reg.commandsSynced) {
    warnings.push("Bot Webhook 已注册成功，但同步快捷指令菜单（setMyCommands）失败，可稍后重试。");
  }

  return {
    ok: true,
    botUsername: verifiedBot.botUsername,
    ...(claimUrl ? { claimUrl } : {}),
    ...(hasStaticOwner ? { usingStaticOwner: true } : {}),
    mode,
    commandsSynced: reg.commandsSynced,
    ...(oldWebhookDeleted !== undefined ? { oldWebhookDeleted } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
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
  const dyn = await loadDynamicSettingsRaw(params.rawEnv);
  const nextDyn = await applyPendingLegacyMigration(
    params.rawEnv,
    dyn,
    new Set<EncryptedSettingField>(["encryptedGithubPat"]),
  );
  nextDyn.encryptedGithubPat = await encryptSecretValue(params.rawEnv, pat);
  nextDyn.githubLogin = check.login;
  nextDyn.initialized = true;
  nextDyn.setupToken = undefined;
  await saveDynamicSettings(params.rawEnv, nextDyn);
  await deleteBootstrapSetupTokenBestEffort(params.rawEnv);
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
