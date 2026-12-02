import type {
  AppEnv,
  DynamicHubSettings,
  StoredEncryptedSecret,
  WizardSessionState,
} from "./types";

export const HUB_SETTINGS_KV_KEY = "hub:settings";
export const WIZARD_SESSION_KV_KEY = "hub:wizard";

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

/**
 * Resolves effective runtime configuration by layering dynamic Telegram/Web settings
 * stored in KV (AES-256-GCM encrypted) on top of static Wrangler secrets/vars.
 */
export async function resolveEffectiveEnv(env: AppEnv): Promise<AppEnv> {
  const dyn = await loadDynamicSettings(env);
  const [kvPat, kvAiKey] = await Promise.all([
    decryptSecretValue(env, dyn.encryptedGithubPat),
    decryptSecretValue(env, dyn.encryptedAiApiKey),
  ]);

  return {
    ...env,
    GITHUB_PAT: kvPat || env.GITHUB_PAT,
    DEFAULT_TIMEZONE: dyn.defaultTimezone || env.DEFAULT_TIMEZONE || "Asia/Shanghai",
    PAT_EXPIRES_AT: dyn.patExpiresAt !== undefined ? dyn.patExpiresAt : env.PAT_EXPIRES_AT,
    AI_API_KEY: kvAiKey || env.AI_API_KEY,
    AI_BASE_URL: dyn.aiBaseUrl || env.AI_BASE_URL,
    AI_MODEL: dyn.aiModel || env.AI_MODEL,
  };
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
