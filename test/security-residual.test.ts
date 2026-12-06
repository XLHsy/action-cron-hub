import { afterEach, describe, expect, it, vi } from "vitest";
import { DYNAMIC_JOBS_KV_KEY, HUB_STATE_KV_KEY } from "../src/config";
import { isSensitiveSecretInput, sanitizeHttpsUrl } from "../src/crypto";
import { handleGuideBotWebhook, processGuideMessage } from "../src/guide-bot";
import worker from "../src/index";
import {
  bindOrRotateGitHubPat,
  bindOrRotateTelegramBot,
  BOOTSTRAP_SETUP_TOKEN_KV_KEY,
  bootstrapHubInstance,
  computeBootstrapStatus,
  decryptSecretValue,
  encryptSecretValue,
  HUB_SETTINGS_KV_KEY,
  loadDynamicSettings,
  loadDynamicSettingsRaw,
  resolveEffectiveEnv,
  saveWizardSession,
} from "../src/settings";
import {
  formatBatchDigestHtml,
  handleTelegramWebhook,
  processTelegramCallback,
  processTelegramCommand,
} from "../src/telegram";
import type { ActiveBatch, AppEnv, DynamicHubSettings, HubConfig, HubPersistedState } from "../src/types";
import { renderWebAppHtml } from "../src/ui";

class CountingMemoryKV {
  public store = new Map<string, string>();
  public getCount = 0;
  public putCount = 0;
  public putKeys: string[] = [];
  public failNextPutKey: string | null = null;
  public staleReadsForKey: Map<string, { raw: string; remaining: number }> = new Map();

  async get(key: string, type?: string): Promise<unknown> {
    this.getCount += 1;
    const stale = this.staleReadsForKey.get(key);
    let raw: string | undefined;
    if (stale && stale.remaining > 0) {
      stale.remaining -= 1;
      raw = stale.raw;
    } else {
      raw = this.store.get(key);
    }
    if (raw === undefined) return null;
    if (type === "json") return JSON.parse(raw) as unknown;
    return raw;
  }

  async put(key: string, value: string): Promise<void> {
    if (this.failNextPutKey === key) {
      this.failNextPutKey = null;
      throw new Error(`Simulated KV write failure on ${key}`);
    }
    this.putCount += 1;
    this.putKeys.push(key);
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  asNamespace(): KVNamespace {
    return this as unknown as KVNamespace;
  }
}

function createStrictCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const queue: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(p: Promise<unknown>) {
        queue.push(p);
      },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext,
    async flush() {
      for (let rounds = 0; queue.length > 0; ) {
        if (++rounds > 50) throw new Error("waitUntil drain exceeded 50 rounds");
        await Promise.all(queue.splice(0, queue.length));
      }
    },
  };
}

function makeStreamBody(payload: string, chunkSize = 1024): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(payload);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength)));
      offset += chunkSize;
    },
  });
}

describe("PR #3 Area 1: Encryption migration safety & KV 429 avoidance on read paths", () => {
  afterEach(() => vi.restoreAllMocks());

  it("re-encrypts shadowed encryptedBotToken (and all legacy ciphertexts) under ENC_KEY before clearing legacy seeds", async () => {
    const kv = new CountingMemoryKV();
    const legacySeed = "legacy_kv_seed_trigger_0123456789abcdef";
    const legacyWebhookSeed = "legacy_kv_seed_webhook_0123456789abcdef";
    const dynamicBotToken = "123456789:AAHshadowedDynamicBotTokenValue12345678";
    const dynamicPat = "github_pat_11AAABBBCCCDDD1234567890_legacy";
    const dynamicAiKey = "sk-proj-LegacyAiKey1234567890ABCDEF";

    const seedEnv: AppEnv = { STATE_KV: kv.asNamespace(), TRIGGER_SECRET: legacySeed };
    const [botBlob, patBlob, aiBlob] = await Promise.all([
      encryptSecretValue(seedEnv, dynamicBotToken),
      encryptSecretValue(seedEnv, dynamicPat),
      encryptSecretValue(seedEnv, dynamicAiKey),
    ]);

    const legacyDyn: DynamicHubSettings = {
      initialized: true,
      bootstrapTriggerSecret: legacySeed,
      bootstrapWebhookSecret: legacyWebhookSeed,
      encryptedBotToken: { iv: botBlob.iv, cipher: botBlob.cipher },
      encryptedGithubPat: { iv: patBlob.iv, cipher: patBlob.cipher },
      encryptedAiApiKey: { iv: aiBlob.iv, cipher: aiBlob.cipher },
      ownerChatId: "777",
    };
    await kv.put(HUB_SETTINGS_KV_KEY, JSON.stringify(legacyDyn));
    kv.putCount = 0;

    vi.spyOn(console, "log").mockImplementation(() => {});
    const encKey = "dedicated_wrangler_enc_key_0123456789abcdef";

    // Static TG_BOT_TOKEN temporarily shadows the dynamically stored bot token during migration!
    const migratedWithShadow = await resolveEffectiveEnv({
      STATE_KV: kv.asNamespace(),
      ENC_KEY: encKey,
      TG_BOT_TOKEN: "999999999:AAHstaticShadowingBotTokenValue99999999",
    });
    expect(migratedWithShadow.TG_BOT_TOKEN).toBe("999999999:AAHstaticShadowingBotTokenValue99999999");
    expect(migratedWithShadow.GITHUB_PAT).toBe(dynamicPat);
    expect(migratedWithShadow.AI_API_KEY).toBe(dynamicAiKey);
    expect(kv.putCount).toBe(1);

    const storedAfter = await loadDynamicSettings({ STATE_KV: kv.asNamespace() });
    expect(storedAfter.bootstrapTriggerSecret).toBeUndefined();
    expect(storedAfter.bootstrapWebhookSecret).toBeUndefined();
    expect(storedAfter.encryptedBotToken?.v).toBe(2);
    expect(storedAfter.encryptedGithubPat?.v).toBe(2);
    expect(storedAfter.encryptedAiApiKey?.v).toBe(2);
    expect(storedAfter.encryptedTriggerSecret?.v).toBe(2);
    expect(storedAfter.encryptedWebhookSecret?.v).toBe(2);

    // Once the static TG_BOT_TOKEN override is removed, the migrated dynamic bot token decrypts cleanly!
    const afterStaticRemoved = await resolveEffectiveEnv({
      STATE_KV: kv.asNamespace(),
      ENC_KEY: encKey,
    });
    expect(afterStaticRemoved.TG_BOT_TOKEN).toBe(dynamicBotToken);
    expect(afterStaticRemoved.TRIGGER_SECRET).toBe(legacySeed);
    expect(afterStaticRemoved.TG_WEBHOOK_SECRET).toBe(legacyWebhookSeed);
  });

  it("preserves legacy KV seeds when any dependent legacy ciphertext fails to decrypt", async () => {
    const kv = new CountingMemoryKV();
    const legacySeed = "legacy_seed_must_stay_when_pat_fails";
    const dynamicBotToken = "123456789:AAHgoodBotTokenValue123456789012345678";
    const seedEnv: AppEnv = { STATE_KV: kv.asNamespace(), TRIGGER_SECRET: legacySeed };
    const goodBotBlob = await encryptSecretValue(seedEnv, dynamicBotToken);
    const badPatBlob = await encryptSecretValue(
      { STATE_KV: kv.asNamespace(), TRIGGER_SECRET: "different_unknown_seed" },
      "github_pat_11AAABBBCCCDDD1234567890_unknown",
    );

    const legacyDyn: DynamicHubSettings = {
      initialized: true,
      bootstrapTriggerSecret: legacySeed,
      encryptedBotToken: { iv: goodBotBlob.iv, cipher: goodBotBlob.cipher },
      encryptedGithubPat: { iv: badPatBlob.iv, cipher: badPatBlob.cipher },
    };
    await kv.put(HUB_SETTINGS_KV_KEY, JSON.stringify(legacyDyn));
    kv.putCount = 0;

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const encKey = "new_enc_key_partial_failure_test_012345";

    const env1 = await resolveEffectiveEnv({ STATE_KV: kv.asNamespace(), ENC_KEY: encKey });
    expect(env1.TG_BOT_TOKEN).toBe(dynamicBotToken);
    expect(env1.GITHUB_PAT).toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();

    const stored = await loadDynamicSettings({ STATE_KV: kv.asNamespace() });
    // Legacy seed MUST be preserved because encryptedGithubPat failed migration!
    expect(stored.bootstrapTriggerSecret).toBe(legacySeed);
    expect(stored.encryptedBotToken?.v).toBe(2);
    expect(stored.encryptedGithubPat).toEqual({ iv: badPatBlob.iv, cipher: badPatBlob.cipher });

    // Subsequent calls perform 0 extra KV writes because nothing else can migrate.
    const putsAfterPartial = kv.putCount;
    await resolveEffectiveEnv({ STATE_KV: kv.asNamespace(), ENC_KEY: encKey });
    expect(kv.putCount).toBe(putsAfterPartial);
  });

  it("avoids KV writes on HTTP reads, webhooks, non-settings mutations & cron, and folds migration into settings writes (P1-4 & P2-6)", async () => {
    const kv = new CountingMemoryKV();
    const legacySeed = "legacy_read_path_seed_0123456789abcdef";
    const encKey = "enc_key_for_429_avoidance_0123456789";
    const seedEnv: AppEnv = { STATE_KV: kv.asNamespace(), TRIGGER_SECRET: legacySeed };
    const patBlob = await encryptSecretValue(seedEnv, "github_pat_11AAABBBCCCDDD1234567890_read");

    const legacyDyn: DynamicHubSettings = {
      initialized: true,
      bootstrapTriggerSecret: legacySeed,
      encryptedGithubPat: { iv: patBlob.iv, cipher: patBlob.cipher },
    };
    const legacyRaw = JSON.stringify(legacyDyn);
    await kv.put(HUB_SETTINGS_KV_KEY, legacyRaw);
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [{ id: "demo", name: "Demo", repo: "octo/demo", workflow: "daily.yml", cron: "0 8 * * *" }],
      }),
    );
    kv.putCount = 0;
    kv.putKeys = [];

    let dispatchCompleted = false;
    const env: AppEnv = { STATE_KV: kv.asNamespace(), ENC_KEY: encKey };
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/user") return Response.json({ login: "octo" });
      if (url.includes("/user/repos")) return Response.json([]);
      if (url.includes("/actions/workflows/daily.yml/runs")) return Response.json({ workflow_runs: [] });
      if (url.endsWith("/dispatches")) {
        dispatchCompleted = true;
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 1. Authorized GET read endpoints MUST perform 0 KV writes!
    for (const path of ["/api/dashboard", "/api/discover", "/api/logs?jobId=demo"]) {
      const resp = await worker.fetch(
        new Request(`https://hub.example.workers.dev${path}`, {
          headers: { Authorization: `Bearer ${legacySeed}` },
        }),
        env,
        createStrictCtx().ctx,
      );
      expect(resp.status).toBe(200);
    }
    expect(kv.putCount).toBe(0);

    // 2. Unauthorized requests MUST perform 0 KV writes!
    const unauthResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/dashboard", {
        headers: { Authorization: "Bearer wrong_key" },
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(unauthResp.status).toBe(401);
    expect(kv.putCount).toBe(0);

    // 3. Non-settings mutations (/api/toggle, /api/trigger) MUST NOT write hub:settings (no stale-snapshot race & P2-6)!
    const toggleResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/toggle", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${legacySeed}`,
        },
        body: JSON.stringify({ jobId: "demo" }),
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(toggleResp.status).toBe(200);
    expect(kv.putKeys).not.toContain(HUB_SETTINGS_KV_KEY);

    // P2-6: /api/trigger returns 200 and never reads/writes hub:settings after dispatch!
    dispatchCompleted = false;
    const triggerEnv: AppEnv = {
      ...env,
      STATE_KV: {
        async get(key: string, type?: string) {
          if (dispatchCompleted && key === HUB_SETTINGS_KV_KEY) {
            throw new Error("Unexpected post-dispatch hub:settings KV read");
          }
          return kv.get(key, type);
        },
        put: kv.put.bind(kv),
        delete: kv.delete.bind(kv),
      } as unknown as KVNamespace,
    };
    const triggerResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/trigger", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${legacySeed}`,
        },
        body: JSON.stringify({ jobId: "demo" }),
      }),
      triggerEnv,
      createStrictCtx().ctx,
    );
    expect(triggerResp.status).toBe(200);
    expect(dispatchCompleted).toBe(true);
    expect(kv.putKeys).not.toContain(HUB_SETTINGS_KV_KEY);

    // Scheduled tick also performs 0 writes to hub:settings!
    const { ctx: schedCtx, flush: flushSched } = createStrictCtx();
    await worker.scheduled(
      { cron: "*/5 * * * *", scheduledTime: Date.parse("2026-12-05T01:00:00Z") } as ScheduledController,
      env,
      schedCtx,
    );
    await flushSched();
    expect(kv.putKeys).not.toContain(HUB_SETTINGS_KV_KEY);

    // 4. Explicit authorized settings mutation (POST /api/settings/pat) folds migration into ONE hub:settings write!
    const kv2 = new CountingMemoryKV();
    await kv2.put(HUB_SETTINGS_KV_KEY, legacyRaw);
    kv2.putCount = 0;
    kv2.putKeys = [];
    const patResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/settings/pat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${legacySeed}`,
        },
        body: JSON.stringify({ githubPat: "github_pat_11AAABBBCCCDDD1234567890_newpat" }),
      }),
      { STATE_KV: kv2.asNamespace(), ENC_KEY: encKey },
      createStrictCtx().ctx,
    );
    expect(patResp.status).toBe(200);
    expect(kv2.putKeys).toEqual([HUB_SETTINGS_KV_KEY]);
    const dyn2 = await loadDynamicSettings({ STATE_KV: kv2.asNamespace() });
    expect(dyn2.bootstrapTriggerSecret).toBeUndefined();
    expect(dyn2.encryptedGithubPat?.v).toBe(2);
    expect(dyn2.encryptedTriggerSecret?.v).toBe(2);
  });

  it("re-encrypts plaintext bootstrap secrets when existing v2 trigger/webhook ciphertexts fail decryption (P1-2)", async () => {
    const kv = new CountingMemoryKV();
    const oldEncKey = "old_rotated_enc_key_0123456789abcdef";
    const newEncKey = "new_current_enc_key_fedcba9876543210";
    const workingTrigger = "working_plaintext_trigger_fallback_1234";
    const workingWebhook = "working_plaintext_webhook_fallback_5678";

    // Build v2 ciphertexts under an OLD ENC_KEY so they fail decryption under newEncKey!
    const badV2Trigger = await encryptSecretValue(
      { STATE_KV: kv.asNamespace(), ENC_KEY: oldEncKey },
      "unreachable_old_trigger",
    );
    const badV2Webhook = await encryptSecretValue(
      { STATE_KV: kv.asNamespace(), ENC_KEY: oldEncKey },
      "unreachable_old_webhook",
    );
    expect(badV2Trigger.v).toBe(2);
    expect(badV2Webhook.v).toBe(2);

    const mixedDyn: DynamicHubSettings = {
      initialized: true,
      bootstrapTriggerSecret: workingTrigger,
      bootstrapWebhookSecret: workingWebhook,
      encryptedTriggerSecret: badV2Trigger,
      encryptedWebhookSecret: badV2Webhook,
    };
    await kv.put(HUB_SETTINGS_KV_KEY, JSON.stringify(mixedDyn));

    vi.spyOn(console, "log").mockImplementation(() => {});
    const firstEnv = await resolveEffectiveEnv({
      STATE_KV: kv.asNamespace(),
      ENC_KEY: newEncKey,
    });
    expect(firstEnv.TRIGGER_SECRET).toBe(workingTrigger);
    expect(firstEnv.TG_WEBHOOK_SECRET).toBe(workingWebhook);

    // Next request MUST STILL authenticate (valid v2 replacements written before clearing plaintext fallbacks!)
    const storedAfter = await loadDynamicSettingsRaw({ STATE_KV: kv.asNamespace() });
    expect(storedAfter.bootstrapTriggerSecret).toBeUndefined();
    expect(storedAfter.bootstrapWebhookSecret).toBeUndefined();
    expect(storedAfter.encryptedTriggerSecret?.v).toBe(2);
    expect(storedAfter.encryptedWebhookSecret?.v).toBe(2);

    const secondEnv = await resolveEffectiveEnv({
      STATE_KV: kv.asNamespace(),
      ENC_KEY: newEncKey,
    });
    expect(secondEnv.TRIGGER_SECRET).toBe(workingTrigger);
    expect(secondEnv.TG_WEBHOOK_SECRET).toBe(workingWebhook);
  });

  it("preserves the bearer when PAT bootstrap replaces an unreadable trigger ciphertext", async () => {
    const kv = new CountingMemoryKV();
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      ENC_KEY: "current_bootstrap_encryption_key",
      SETUP_TOKEN: "setup_pat_completion",
    };
    const workingTrigger = "existing_bootstrap_bearer";
    const encryptedTriggerSecret = await encryptSecretValue(
      { ...env, ENC_KEY: "previous_bootstrap_encryption_key" },
      "previous_ciphertext_bearer",
    );
    const encryptedBotToken = await encryptSecretValue(
      env,
      "123456789:AAHbootstrapFixtureToken1234567890",
    );
    await kv.put(HUB_SETTINGS_KV_KEY, JSON.stringify({
      initialized: false,
      encryptedBotToken,
      encryptedTriggerSecret,
      bootstrapTriggerSecret: workingTrigger,
    } satisfies DynamicHubSettings));

    expect(await decryptSecretValue(env, encryptedTriggerSecret)).toBeUndefined();
    expect((await resolveEffectiveEnv(env, { allowMigration: false })).TRIGGER_SECRET)
      .toBe(workingTrigger);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "https://api.github.com/user") {
        return Response.json({ login: "bootstrap-fixture" });
      }
      throw new Error("Unexpected upstream request");
    });

    const result = await bootstrapHubInstance({
      rawEnv: env,
      workerOrigin: "https://hub.example.workers.dev",
      setupToken: env.SETUP_TOKEN,
      githubPat: "github_pat_11AAABBBCCCDDD1234567890_fixture",
    });
    expect(result.ok).toBe(true);
    expect(result.triggerSecret).toBe(workingTrigger);

    const saved = await loadDynamicSettingsRaw(env);
    expect(saved.bootstrapTriggerSecret).toBeUndefined();
    expect(saved.encryptedTriggerSecret?.v).toBe(2);
    expect(await decryptSecretValue(env, saved.encryptedTriggerSecret)).toBe(workingTrigger);

    const dashboard = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/dashboard", {
        headers: { Authorization: `Bearer ${workingTrigger}` },
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(dashboard.status).toBe(200);
  });

  it("tolerates persisted null and malformed ciphertext fields without crashing settings resolution (P1-3)", async () => {
    const kv = new CountingMemoryKV();
    await kv.put(
      HUB_SETTINGS_KV_KEY,
      JSON.stringify({
        initialized: false,
        encryptedBotToken: null,
        encryptedGithubPat: null,
        encryptedTriggerSecret: null,
        encryptedWebhookSecret: null,
        encryptedAiApiKey: "corrupted-string-instead-of-object",
      }),
    );

    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      ENC_KEY: "enc_key_null_tolerance_0123456789",
      GITHUB_PAT: "github_pat_static_fallback_ok",
      TRIGGER_SECRET: "static_trigger_secret_ok",
    };

    const resolved = await resolveEffectiveEnv(env, { allowMigration: false });
    expect(resolved.GITHUB_PAT).toBe("github_pat_static_fallback_ok");
    expect(resolved.TRIGGER_SECRET).toBe("static_trigger_secret_ok");
    expect(resolved.TG_BOT_TOKEN).toBeUndefined();
    expect(resolved.AI_API_KEY).toBeUndefined();

    const rawDyn = await loadDynamicSettingsRaw(env);
    const status = computeBootstrapStatus(env, rawDyn);
    expect(status.hasBot).toBe(false);
    expect(status.hasPat).toBe(true);
    expect(await decryptSecretValue(env, null as unknown as undefined)).toBeUndefined();
  });

  it("preserves existing Bot, webhook secret, and pending claim when completing legacy Bot-only bootstrap with PAT only (P1-1)", async () => {
    const kv = new CountingMemoryKV();
    const legacySeed = "legacy_bot_only_seed_0123456789abcdef";
    const legacyWebhook = "legacy_bot_only_webhook_secret_abcdef";
    const existingBotToken = "123456789:AAHexistingBotTokenFromLegacyBoot123456";
    const encKey = "new_enc_key_for_legacy_pat_completion";

    const botBlob = await encryptSecretValue(
      { STATE_KV: kv.asNamespace(), TRIGGER_SECRET: legacySeed },
      existingBotToken,
    );
    const claimExpiry = Date.now() + 15 * 60_000;
    const legacyBotOnlyDyn: DynamicHubSettings = {
      initialized: false,
      botUsername: "legacy_bot",
      bootstrapTriggerSecret: legacySeed,
      bootstrapWebhookSecret: legacyWebhook,
      encryptedBotToken: { iv: botBlob.iv, cipher: botBlob.cipher },
      pendingClaimCode: "claim_existing_pending_code",
      pendingClaimExpiresAtMs: claimExpiry,
      setupToken: "setup_legacy_bot_only_token",
    };
    await kv.put(HUB_SETTINGS_KV_KEY, JSON.stringify(legacyBotOnlyDyn));

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "https://api.github.com/user") {
        return Response.json({ login: "pat-completer" });
      }
      throw new Error(`Unexpected fetch (must NOT re-register webhook when no botToken passed): ${String(input)}`);
    });

    const res = await bootstrapHubInstance({
      rawEnv: { STATE_KV: kv.asNamespace(), ENC_KEY: encKey },
      workerOrigin: "https://hub.example.workers.dev",
      setupToken: "setup_legacy_bot_only_token",
      githubPat: "github_pat_11AAABBBCCCDDD1234567890_complete",
    });
    expect(res.ok).toBe(true);
    expect(res.githubLogin).toBe("pat-completer");

    const afterDyn = await loadDynamicSettingsRaw({ STATE_KV: kv.asNamespace() });
    expect(afterDyn.initialized).toBe(true);
    expect(afterDyn.setupToken).toBeUndefined();
    // Existing Bot migrated to v2 under ENC_KEY, legacy seeds cleanly cleared!
    expect(afterDyn.bootstrapTriggerSecret).toBeUndefined();
    expect(afterDyn.bootstrapWebhookSecret).toBeUndefined();
    expect(afterDyn.encryptedBotToken?.v).toBe(2);
    // Existing Bot's webhook secret AND pending claim code are PRESERVED!
    expect(afterDyn.pendingClaimCode).toBe("claim_existing_pending_code");
    expect(afterDyn.pendingClaimExpiresAtMs).toBe(claimExpiry);

    const eff = await resolveEffectiveEnv({ STATE_KV: kv.asNamespace(), ENC_KEY: encKey }, { allowMigration: false });
    expect(eff.TG_BOT_TOKEN).toBe(existingBotToken);
    expect(eff.TG_WEBHOOK_SECRET).toBe(legacyWebhook);
    expect(eff.GITHUB_PAT).toBe("github_pat_11AAABBBCCCDDD1234567890_complete");

    // Also verify: if retained encryptedBotToken is unreadable, PAT-only bootstrap preserves legacy seed!
    const kvUnreadable = new CountingMemoryKV();
    const unreadableBotBlob = await encryptSecretValue(
      { STATE_KV: kvUnreadable.asNamespace(), TRIGGER_SECRET: "unknown_other_seed" },
      existingBotToken,
    );
    await kvUnreadable.put(
      HUB_SETTINGS_KV_KEY,
      JSON.stringify({
        initialized: false,
        bootstrapTriggerSecret: legacySeed,
        bootstrapWebhookSecret: legacyWebhook,
        encryptedBotToken: { iv: unreadableBotBlob.iv, cipher: unreadableBotBlob.cipher },
        pendingClaimCode: "claim_keep_me",
        setupToken: "setup_unreadable_test",
      } satisfies DynamicHubSettings),
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const resUnreadable = await bootstrapHubInstance({
      rawEnv: { STATE_KV: kvUnreadable.asNamespace(), ENC_KEY: encKey },
      workerOrigin: "https://hub.example.workers.dev",
      setupToken: "setup_unreadable_test",
      githubPat: "github_pat_11AAABBBCCCDDD1234567890_complete",
    });
    expect(resUnreadable.ok).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
    const afterUnreadable = await loadDynamicSettingsRaw({ STATE_KV: kvUnreadable.asNamespace() });
    expect(afterUnreadable.bootstrapTriggerSecret).toBe(legacySeed);
    expect(afterUnreadable.bootstrapWebhookSecret).toBe(legacyWebhook);
    expect(afterUnreadable.pendingClaimCode).toBe("claim_keep_me");
  });
});

describe("PR #3 Area 2: Bootstrap closure, zero-CLI setupToken deadlock fix & static TRIGGER_SECRET compatibility", () => {
  afterEach(() => vi.restoreAllMocks());

  it("issues and logs setup_token once on GET /api/bootstrap/status when SETUP_TOKEN is unset (fixes zero-CLI deadlock)", async () => {
    const kv = new CountingMemoryKV();
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      ENC_KEY: "enc_key_zero_cli_deadlock_0123456789",
    };
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "https://api.github.com/user") {
        return Response.json({ login: "zero-cli-owner" });
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    });

    // GET /api/bootstrap/status writes ONLY to dedicated hub:bootstrap_setup_token (NEVER hub:settings!)
    const resp1 = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap/status"),
      env,
      createStrictCtx().ctx,
    );
    expect(resp1.status).toBe(200);
    expect(resp1.headers.get("Cache-Control")).toBe("no-store");

    const body1 = (await resp1.json()) as Record<string, unknown>;
    expect(body1.needsBootstrap).toBe(true);
    expect(body1.setupTokenFrom).toBe("logs");
    expect(body1.hasStaticTriggerSecret).toBe(false);
    expect(kv.putKeys).toEqual([BOOTSTRAP_SETUP_TOKEN_KV_KEY]);
    expect(kv.store.has(HUB_SETTINGS_KV_KEY)).toBe(false);

    const setupLog = logs
      .map((l) => JSON.parse(l) as { event?: string; setupToken?: string })
      .find((entry) => entry.event === "setup_token");
    expect(setupLog?.setupToken).toMatch(/^setup_[0-9a-f]{32}$/);
    // Never leak setupToken in the HTTP status response!
    expect(JSON.stringify(body1)).not.toContain(setupLog!.setupToken!);

    // Another GET /api/bootstrap/status must perform 0 KV writes and keep the exact same token.
    const resp3 = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap/status"),
      env,
      createStrictCtx().ctx,
    );
    expect(resp3.status).toBe(200);
    expect(kv.putCount).toBe(1);

    // Submitting that logged setupToken completes bootstrap with a 24-byte (48-hex-char) generated admin key
    // AND deletes the dedicated hub:bootstrap_setup_token key!
    const bootResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          setupToken: setupLog!.setupToken,
          githubPat: "github_pat_11AAABBBCCCDDD1234567890_zero",
        }),
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(bootResp.status).toBe(200);
    const bootBody = (await bootResp.json()) as { ok: boolean; triggerSecret?: string };
    expect(bootBody.ok).toBe(true);
    expect(bootBody.triggerSecret).toMatch(/^[0-9a-f]{48}$/);
    expect(kv.store.has(BOOTSTRAP_SETUP_TOKEN_KV_KEY)).toBe(false);

    // P1-4 race check: delayed GET /api/bootstrap/status writing setup token can NEVER overwrite completed hub:settings!
    const kvRace = new CountingMemoryKV();
    const envRace: AppEnv = {
      STATE_KV: kvRace.asNamespace(),
      ENC_KEY: "enc_key_race_check_0123456789abcdef",
    };
    await kvRace.put(BOOTSTRAP_SETUP_TOKEN_KV_KEY, "setup_race_initial_token");
    kvRace.putKeys = [];
    // Simulate bootstrap completing first
    const raceBoot = await bootstrapHubInstance({
      rawEnv: envRace,
      workerOrigin: "https://hub.example.workers.dev",
      setupToken: "setup_race_initial_token",
      githubPat: "github_pat_11AAABBBCCCDDD1234567890_race",
    });
    expect(raceBoot.ok).toBe(true);
    // Even if a status check runs right after, hub:settings remains initialized & untouched!
    await worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap/status"),
      envRace,
      createStrictCtx().ctx,
    );
    expect((await loadDynamicSettingsRaw(envRace)).initialized).toBe(true);
  });

  it("issues one consistent setup token across concurrent status requests with rate-limited writes", async () => {
    const kv = new CountingMemoryKV();
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      ENC_KEY: "setup_token_derivation_fixture_key",
    };
    const put = kv.put.bind(kv);
    const attemptedTokens: string[] = [];
    vi.spyOn(kv, "put").mockImplementation(async (key, value) => {
      if (key === BOOTSTRAP_SETUP_TOKEN_KV_KEY) {
        attemptedTokens.push(value);
        throw new Error("429 Too Many Requests");
      }
      await put(key, value);
    });
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "https://api.github.com/user") {
        return Response.json({ login: "setup-fixture" });
      }
      throw new Error("Unexpected upstream request");
    });

    const responses = await Promise.all([1, 2].map(() =>
      worker.fetch(
        new Request("https://hub.example.workers.dev/api/bootstrap/status"),
        env,
        createStrictCtx().ctx,
      ),
    ));
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const token = attemptedTokens[0]!;
    expect(token).toMatch(/^setup_[0-9a-f]{32}$/);
    expect(attemptedTokens).toEqual([token, token]);
    const setupLogs = logs.mock.calls
      .map(([entry]) => String(entry))
      .filter((entry) => entry.includes('"event":"setup_token"'))
      .map((entry) => (JSON.parse(entry) as { setupToken?: string }).setupToken);
    expect(setupLogs).toEqual([token, token]);
    expect(kv.store.has(BOOTSTRAP_SETUP_TOKEN_KV_KEY)).toBe(false);

    const response = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          setupToken: token,
          githubPat: "github_pat_11AAABBBCCCDDD1234567890_fixture",
        }),
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(response.status).toBe(200);
    expect((await loadDynamicSettingsRaw(env)).initialized).toBe(true);
  });

  it("uses the stored setup token when a rate-limited write follows a stale miss", async () => {
    const kv = new CountingMemoryKV();
    const storedToken = "setup_stored_token_fixture";
    kv.store.set(BOOTSTRAP_SETUP_TOKEN_KV_KEY, storedToken);
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      ENC_KEY: "setup_token_reread_fixture_key",
    };

    const get = kv.get.bind(kv);
    let setupTokenReads = 0;
    vi.spyOn(kv, "get").mockImplementation(async (key, type) => {
      if (key === BOOTSTRAP_SETUP_TOKEN_KV_KEY && ++setupTokenReads === 1) {
        return null;
      }
      return get(key, type);
    });
    const put = vi.spyOn(kv, "put").mockRejectedValueOnce(new Error("429 Too Many Requests"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "https://api.github.com/user") {
        return Response.json({ login: "setup-fixture" });
      }
      throw new Error("Unexpected upstream request");
    });

    const status = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap/status"),
      env,
      createStrictCtx().ctx,
    );
    expect(status.status).toBe(200);
    expect(setupTokenReads).toBe(2);
    expect(put).toHaveBeenCalledWith(
      BOOTSTRAP_SETUP_TOKEN_KV_KEY,
      expect.stringMatching(/^setup_[0-9a-f]{32}$/),
    );
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`"setupToken":"${storedToken}"`));

    const bootstrap = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          setupToken: storedToken,
          githubPat: "github_pat_11AAABBBCCCDDD1234567890_fixture",
        }),
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(bootstrap.status).toBe(200);
    expect((await loadDynamicSettingsRaw(env)).initialized).toBe(true);
  });

  it("retries setup token issuance after a failed write and read without logging the candidate", async () => {
    const kv = new CountingMemoryKV();
    const env: AppEnv = { STATE_KV: kv.asNamespace() };
    const get = kv.get.bind(kv);
    let setupTokenReads = 0;
    vi.spyOn(kv, "get").mockImplementation(async (key, type) => {
      if (key === BOOTSTRAP_SETUP_TOKEN_KV_KEY && ++setupTokenReads === 2) {
        throw new Error("Simulated KV read failure");
      }
      return get(key, type);
    });
    vi.spyOn(kv, "put").mockRejectedValueOnce(new Error("429 Too Many Requests"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const getStatus = () => worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap/status"),
      env,
      createStrictCtx().ctx,
    );

    expect((await getStatus()).status).toBe(200);
    expect(kv.store.has(BOOTSTRAP_SETUP_TOKEN_KV_KEY)).toBe(false);
    expect(log).not.toHaveBeenCalled();

    expect((await getStatus()).status).toBe(200);
    const storedToken = kv.store.get(BOOTSTRAP_SETUP_TOKEN_KV_KEY);
    expect(storedToken).toMatch(/^setup_[0-9a-f]{32}$/);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`"setupToken":"${storedToken}"`));
  });

  it("checks static TRIGGER_SECRET conflict before side effects, never echoes static TRIGGER_SECRET, and enforces adminKey >= 16", async () => {
    const kv = new CountingMemoryKV();
    const staticSecret = "static_preconfigured_trigger_secret_9999";
    const envWithStatic: AppEnv = {
      STATE_KV: kv.asNamespace(),
      SETUP_TOKEN: "setup_static_test",
      ENC_KEY: "enc_key_static_trigger_test_012345",
      TRIGGER_SECRET: staticSecret,
    };

    const fetchCalls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      fetchCalls.push(url);
      if (url === "https://api.github.com/user") return Response.json({ login: "static-owner" });
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { username: "static_bot" } });
      if (url.endsWith("/setWebhook") || url.endsWith("/setMyCommands")) return Response.json({ ok: true, result: {} });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 1. /api/bootstrap/status exposes hasStaticTriggerSecret: true
    const statusResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap/status"),
      envWithStatic,
      createStrictCtx().ctx,
    );
    const statusBody = (await statusResp.json()) as Record<string, unknown>;
    expect(statusBody.hasStaticTriggerSecret).toBe(true);
    expect(JSON.stringify(statusBody)).not.toContain(staticSecret);

    // 2. Conflict when custom adminKey is passed alongside static TRIGGER_SECRET -> 400 BEFORE any PAT/Webhook side effects!
    const conflictResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          setupToken: "setup_static_test",
          githubPat: "github_pat_11AAABBBCCCDDD1234567890_conflict",
          botToken: "123456789:AAHconflictBotTokenValue1234567890123456",
          adminKey: "custom_admin_key_at_least_16_chars",
        }),
      }),
      envWithStatic,
      createStrictCtx().ctx,
    );
    expect(conflictResp.status).toBe(400);
    expect(fetchCalls).toEqual([]);
    expect(kv.putCount).toBe(0);

    // 3. Bootstrap with omitted adminKey succeeds and NEVER echoes static TRIGGER_SECRET!
    const okResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          setupToken: "setup_static_test",
          githubPat: "github_pat_11AAABBBCCCDDD1234567890_ok",
        }),
      }),
      envWithStatic,
      createStrictCtx().ctx,
    );
    expect(okResp.status).toBe(200);
    const okText = await okResp.text();
    expect(okText).not.toContain(staticSecret);
    const okBody = JSON.parse(okText) as { ok: boolean; triggerSecret?: string };
    expect(okBody.ok).toBe(true);
    expect(okBody.triggerSecret).toBeUndefined();

    // 4. Short (< 16), non-ASCII (CJK), and whitespace custom adminKeys rejected BEFORE PAT/Webhook side effects (P1-6)!
    const kvShort = new CountingMemoryKV();
    fetchCalls.length = 0;
    for (const badAdminKey of [
      "123456789012345", // 15 chars -> too short
      "十六个汉字组成的非ASCII密钥测试", // 16+ CJK chars -> browser ByteString failure
      "ascii key with space 1234", // space breaks Bearer header parsing
      "ascii\tkey\twith\ttab1234", // control/tab character rejected
    ]) {
      const badRes = await bootstrapHubInstance({
        rawEnv: {
          STATE_KV: kvShort.asNamespace(),
          SETUP_TOKEN: "setup_short_test",
          ENC_KEY: "enc_key_short_admin_key_0123456789",
        },
        workerOrigin: "https://hub.example.workers.dev",
        setupToken: "setup_short_test",
        githubPat: "github_pat_11AAABBBCCCDDD1234567890_short",
        customAdminKey: badAdminKey,
      });
      expect(badRes.ok, badAdminKey).toBe(false);
    }
    expect(fetchCalls).toEqual([]);
    expect(kvShort.putCount).toBe(0);

    // 16-char visible ASCII custom adminKey succeeds!
    const exact16 = await bootstrapHubInstance({
      rawEnv: {
        STATE_KV: kvShort.asNamespace(),
        SETUP_TOKEN: "setup_short_test",
        ENC_KEY: "enc_key_short_admin_key_0123456789",
      },
      workerOrigin: "https://hub.example.workers.dev",
      setupToken: "setup_short_test",
      githubPat: "github_pat_11AAABBBCCCDDD1234567890_exact16",
      customAdminKey: "1234567890abcdef",
    });
    expect(exact16.ok).toBe(true);
    expect(exact16.triggerSecret).toBe("1234567890abcdef");
  });

  it("closes bootstrap on an authenticated first Bot bind with a static owner", async () => {
    const kv = new CountingMemoryKV();
    const setupToken = "setup_static_owner_bind_fixture";
    const triggerSecret = "static_owner_bind_fixture_bearer";
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      SETUP_TOKEN: setupToken,
      TRIGGER_SECRET: triggerSecret,
      TG_CHAT_ID: "777",
    };
    kv.store.set(HUB_SETTINGS_KV_KEY, JSON.stringify({
      initialized: false,
      setupToken,
    } satisfies DynamicHubSettings));
    kv.store.set(BOOTSTRAP_SETUP_TOKEN_KV_KEY, setupToken);

    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/getMe")) {
        return Response.json({ ok: true, result: { id: 123456789, username: "fixture_bot" } });
      }
      if (url.endsWith("/setWebhook") || url.endsWith("/setMyCommands")) {
        return Response.json({ ok: true, result: true });
      }
      if (url === "https://api.github.com/user") {
        return Response.json({ login: "setup-fixture" });
      }
      throw new Error("Unexpected upstream request");
    });

    const bind = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/settings/telegram", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${triggerSecret}`,
        },
        body: JSON.stringify({ botToken: "123456789:AAHstaticOwnerFixtureToken1234567890" }),
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(bind.status).toBe(200);
    expect(await bind.json()).toMatchObject({ ok: true, mode: "first_bind", usingStaticOwner: true });
    expect(kv.putKeys).toEqual([HUB_SETTINGS_KV_KEY]);
    const saved = await loadDynamicSettingsRaw(env);
    expect(saved.initialized).toBe(true);
    expect(saved.setupToken).toBeUndefined();
    expect(kv.store.has(BOOTSTRAP_SETUP_TOKEN_KV_KEY)).toBe(false);

    upstream.mockClear();
    const bootstrap = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          setupToken,
          githubPat: "github_pat_11AAABBBCCCDDD1234567890_fixture",
        }),
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(bootstrap.status).toBe(400);
    expect(await bootstrap.json()).toMatchObject({ ok: false });
    expect(upstream).not.toHaveBeenCalled();
    expect(kv.putKeys).toEqual([HUB_SETTINGS_KV_KEY]);
  });

  it("closes bootstrap (initialized=true, setupToken=undefined) when Telegram PAT binding succeeds", async () => {
    const kv = new CountingMemoryKV();
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      ENC_KEY: "enc_key_tg_pat_closes_bootstrap_0123",
      TG_BOT_TOKEN: "123456789:AAHtgPatCloseBotTokenValue12345678901234",
      TG_CHAT_ID: "777",
      TG_WEBHOOK_SECRET: "wh_secret_tg_pat_close",
    };

    // Simulate an uninitialized KV state with a lingering fallback setupToken + awaiting_pat wizard step
    await kv.put(
      HUB_SETTINGS_KV_KEY,
      JSON.stringify({ initialized: false, setupToken: "setup_lingering_token_1234567890" } satisfies DynamicHubSettings),
    );
    await saveWizardSession(env, { step: "awaiting_pat", expiresAtMs: Date.now() + 60_000 });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/user") return Response.json({ login: "tg-owner" });
      if (url.endsWith("/deleteMessage") || url.endsWith("/sendMessage")) {
        return Response.json({ ok: true, result: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const { ctx, flush } = createStrictCtx();
    const resp = await handleTelegramWebhook(
      new Request("https://hub.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wh_secret_tg_pat_close",
        },
        body: JSON.stringify({
          update_id: 101,
          message: {
            message_id: 12,
            chat: { id: 777, type: "private" },
            text: "github_pat_11AAABBBCCCDDD1234567890_tgbound",
          },
        }),
      }),
      env,
      ctx,
    );
    expect(resp.status).toBe(200);
    await flush();

    const dynAfter = await loadDynamicSettings(env);
    expect(dynAfter.initialized).toBe(true);
    expect(dynAfter.setupToken).toBeUndefined();
    expect(dynAfter.githubLogin).toBe("tg-owner");
    expect(await decryptSecretValue(env, dynAfter.encryptedGithubPat)).toBe(
      "github_pat_11AAABBBCCCDDD1234567890_tgbound",
    );

    // Also verify bindOrRotateGitHubPat wipes any lingering setupToken
    await kv.put(
      HUB_SETTINGS_KV_KEY,
      JSON.stringify({ initialized: false, setupToken: "setup_web_lingering" } satisfies DynamicHubSettings),
    );
    const patRes = await bindOrRotateGitHubPat({
      rawEnv: env,
      effectiveEnv: env,
      githubPat: "github_pat_11AAABBBCCCDDD1234567890_webbound",
    });
    expect(patRes.ok).toBe(true);
    const dynWebAfter = await loadDynamicSettings(env);
    expect(dynWebAfter.initialized).toBe(true);
    expect(dynWebAfter.setupToken).toBeUndefined();
  });

  it("guides static TRIGGER_SECRET users in Web UI without expecting a generated key", async () => {
    const html = renderWebAppHtml();
    expect(html).toContain("bootStaticSecretNotice");
    expect(html).toContain("bootUnlockPanel");

    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] || "";
    const clsMap = new Map<string, Set<string>>();
    const values = new Map<string, string>();
    const disabled = new Map<string, boolean>();
    const fetched: string[] = [];

    const makeEl = (id: string) => {
      const cls = new Set<string>(id.includes("Notice") || id.includes("Panel") ? ["hidden"] : []);
      clsMap.set(id, cls);
      return {
        id,
        get value() { return values.get(id) ?? ""; },
        set value(v: string) { values.set(id, v); },
        get disabled() { return disabled.get(id) ?? false; },
        set disabled(v: boolean) { disabled.set(id, v); },
        textContent: "",
        innerHTML: "",
        href: "",
        style: {} as Record<string, string>,
        classList: {
          add: (c: string) => cls.add(c),
          remove: (c: string) => cls.delete(c),
          toggle: (c: string, f?: boolean) => (f ? cls.add(c) : cls.delete(c)),
          contains: (c: string) => cls.has(c),
        },
        addEventListener() {},
      };
    };

    const ids = [
      "bootstrapBox", "authGate", "dashContent", "bootSetupToken", "bootSetupTokenHint",
      "bootEncKeyWarn", "bootStaticSecretNotice", "bootAdminKeyRow", "bootAdminKey",
      "bootGhPat", "bootBotToken", "bootSubmitBtn", "bootFormArea", "bootUnlockPanel",
      "bootClaimPanel", "bootBotName", "bootClaimLink", "toast", "jobsGrid", "aiPromptInput",
      "bindTgTokenInput", "bindTgResult",
    ];
    const els = new Map(ids.map((id) => [id, makeEl(id)]));
    let hasStaticTrigger = true;
    const fetchMock = async (url: string) => {
      fetched.push(url);
      if (url === "/api/bootstrap/status") {
        return Response.json({
          ok: true,
          needsBootstrap: true,
          hasEncryptionKey: true,
          hasStaticTriggerSecret: hasStaticTrigger,
          setupTokenFrom: "secret",
        });
      }
      if (url === "/api/bootstrap") {
        return Response.json({ ok: true, githubLogin: "alice" });
      }
      if (url === "/api/settings/telegram") {
        return Response.json({ ok: true, botUsername: "static_owner_bot", usingStaticOwner: true });
      }
      throw new Error(`Unexpected UI fetch: ${url}`);
    };

    const api = new Function(
      "document", "window", "location", "history", "localStorage", "fetch", "setTimeout", "clearTimeout",
      `${script}\nreturn { initDashboardView, runZeroCliBootstrap, submitTgBindModal };`,
    )(
      { getElementById: (id: string) => els.get(id) || null, querySelectorAll: () => [] },
      {},
      { hash: "", pathname: "/", search: "" },
      { replaceState() {} },
      { getItem: () => null, setItem() {}, removeItem() {} },
      fetchMock,
      () => 1,
      () => {},
    ) as {
      initDashboardView: () => Promise<void>;
      runZeroCliBootstrap: () => Promise<void>;
      submitTgBindModal: () => Promise<void>;
    };

    await api.initDashboardView();
    expect(clsMap.get("bootStaticSecretNotice")!.has("hidden")).toBe(false);
    expect(clsMap.get("bootAdminKeyRow")!.has("hidden")).toBe(true);
    expect(disabled.get("bootAdminKey")).toBe(true);

    values.set("bootSetupToken", "setup_test");
    values.set("bootGhPat", "github_pat_11AAABBBCCCDDD1234567890_ui");
    await api.runZeroCliBootstrap();

    // Must NOT call /api/discover without a key; instead reveals the static unlock panel!
    expect(fetched).not.toContain("/api/discover?page=1&perPage=15");
    expect(clsMap.get("bootUnlockPanel")!.has("hidden")).toBe(false);

    // P1-6: Client-side UI rejects non-ASCII custom admin key before calling /api/bootstrap!
    hasStaticTrigger = false;
    await api.initDashboardView();
    fetched.length = 0;
    values.set("bootAdminKey", "十六个汉字组成的非ASCII密钥测试");
    await api.runZeroCliBootstrap();
    expect(fetched).not.toContain("/api/bootstrap");
    expect(els.get("toast")!.textContent).toContain("ASCII");

    // P2-2: submitTgBindModal displays static TG_CHAT_ID guidance instead of an unusable claim link!
    values.set("bindTgTokenInput", "123456789:AAHuiStaticOwnerToken1234567890123456");
    await api.submitTgBindModal();
    expect(els.get("bindTgResult")!.innerHTML).toContain("TG_CHAT_ID");
    expect(els.get("bindTgResult")!.innerHTML).not.toContain("<a ");
  });
});

describe("PR #3 Area 3: Telegram Bot rotation full contract", () => {
  afterEach(() => vi.restoreAllMocks());

  it("rejects dynamic rotation when static TG_BOT_TOKEN is configured", async () => {
    const kv = new CountingMemoryKV();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      ENC_KEY: "enc_key_static_bot_reject_0123456789",
      TG_BOT_TOKEN: "111111111:AAHstaticEnvBotTokenValue12345678901234",
    };

    const res = await bindOrRotateTelegramBot({
      rawEnv: env,
      effectiveEnv: env,
      workerOrigin: "https://hub.example.workers.dev",
      botToken: "222222222:AAHnewDynamicBotTokenValue1234567890123",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("TG_BOT_TOKEN");
    expect(res.error).toContain("wrangler secret put");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(kv.putCount).toBe(0);
  });

  it("distinguishes first bind, same-Bot update (never deletes webhook, preserves owner), and cross-Bot rotation (rotates 24-byte secret, clears owner, deletes old webhook post-KV-commit)", async () => {
    const kv = new CountingMemoryKV();
    const rawEnv: AppEnv = {
      STATE_KV: kv.asNamespace(),
      ENC_KEY: "enc_key_bot_rotation_contract_01234567",
    };

    const botA = "111111111:AAHbotAlphaTokenValueWithEnoughChars1234";
    const botB = "222222222:AAHbotBetaTokenValueWithEnoughChars56789";
    const deletedWebhooks: string[] = [];
    const registeredSecrets: Array<{ bot: string; secret: string }> = [];
    let failSetMyCommandsMode: "none" | "http500" | "throw" = "none";

    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes(botA) && url.endsWith("/getMe")) {
        return Response.json({ ok: true, result: { username: "alpha_bot" } });
      }
      if (url.includes(botB) && url.endsWith("/getMe")) {
        return Response.json({ ok: true, result: { username: "beta_bot" } });
      }
      if (url.endsWith("/setWebhook")) {
        const body = JSON.parse(String(init?.body)) as { secret_token: string };
        registeredSecrets.push({ bot: url.includes(botA) ? "A" : "B", secret: body.secret_token });
        return Response.json({ ok: true, result: true });
      }
      if (url.endsWith("/setMyCommands")) {
        if (failSetMyCommandsMode === "throw") {
          throw new Error("Simulated setMyCommands network timeout");
        }
        if (failSetMyCommandsMode === "http500") {
          return new Response("upstream error", { status: 500 });
        }
        return Response.json({ ok: true, result: true });
      }
      if (url.endsWith("/deleteWebhook")) {
        deletedWebhooks.push(url.includes(botA) ? "A" : "B");
        return Response.json({ ok: true, result: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 1. First-time bind -> Bot A (also test setMyCommands throwing does NOT corrupt state or throw!)
    failSetMyCommandsMode = "throw";
    const first = await bindOrRotateTelegramBot({
      rawEnv,
      effectiveEnv: await resolveEffectiveEnv(rawEnv),
      workerOrigin: "https://hub.example.workers.dev",
      botToken: botA,
    });
    expect(first.ok).toBe(true);
    expect(first.mode).toBe("first_bind");
    expect(first.commandsSynced).toBe(false);
    expect(first.claimUrl).toMatch(/^https:\/\/t\.me\/alpha_bot\?start=claim_/);
    expect(deletedWebhooks).toEqual([]);
    const secretA = registeredSecrets[0]!.secret;
    expect(secretA).toMatch(/^[0-9a-f]{48}$/);

    // Simulate owner claiming Bot A
    const dynClaimed = await loadDynamicSettings(rawEnv);
    dynClaimed.ownerChatId = "12345";
    dynClaimed.initialized = true;
    await kv.put(HUB_SETTINGS_KV_KEY, JSON.stringify(dynClaimed));

    // 2. Same-Bot update (botA -> botA): preserves ownerChatId, reuses secretA, NEVER calls deleteWebhook!
    failSetMyCommandsMode = "http500";
    const same = await bindOrRotateTelegramBot({
      rawEnv,
      effectiveEnv: await resolveEffectiveEnv(rawEnv),
      workerOrigin: "https://hub.example.workers.dev",
      botToken: botA,
    });
    expect(same.ok).toBe(true);
    expect(same.mode).toBe("same_bot_update");
    expect(same.commandsSynced).toBe(false);
    expect(same.claimUrl).toBeUndefined();
    expect(deletedWebhooks).toEqual([]);
    expect(registeredSecrets[1]!.secret).toBe(secretA);
    const dynAfterSame = await loadDynamicSettings(rawEnv);
    expect(dynAfterSame.ownerChatId).toBe("12345");
    expect(dynAfterSame.pendingClaimCode).toBeUndefined();

    // 3. Cross-Bot rotation when KV write FAILS -> MUST NOT call deleteWebhook on old bot A!
    failSetMyCommandsMode = "none";
    kv.failNextPutKey = HUB_SETTINGS_KV_KEY;
    await expect(
      bindOrRotateTelegramBot({
        rawEnv,
        effectiveEnv: await resolveEffectiveEnv(rawEnv),
        workerOrigin: "https://hub.example.workers.dev",
        botToken: botB,
      }),
    ).rejects.toThrow(/Simulated KV write failure/);
    expect(deletedWebhooks).toEqual([]);
    // Old bot A remains stored in KV
    expect((await resolveEffectiveEnv(rawEnv)).TG_BOT_TOKEN).toBe(botA);

    // 4. Cross-Bot rotation succeeds -> rotates to new 24-byte secret, clears ownerChatId, deletes Bot A webhook post-KV-commit!
    const rotated = await bindOrRotateTelegramBot({
      rawEnv,
      effectiveEnv: await resolveEffectiveEnv(rawEnv),
      workerOrigin: "https://hub.example.workers.dev",
      botToken: botB,
    });
    expect(rotated.ok).toBe(true);
    expect(rotated.mode).toBe("cross_bot_rotation");
    expect(rotated.oldWebhookDeleted).toBe(true);
    expect(rotated.claimUrl).toMatch(/^https:\/\/t\.me\/beta_bot\?start=claim_/);
    expect(deletedWebhooks).toEqual(["A"]);

    const secretB = registeredSecrets.at(-1)!.secret;
    expect(secretB).toMatch(/^[0-9a-f]{48}$/);
    expect(secretB).not.toBe(secretA);

    const dynAfterRotate = await loadDynamicSettings(rawEnv);
    expect(dynAfterRotate.ownerChatId).toBeUndefined();
    expect(dynAfterRotate.pendingClaimCode).toMatch(/^claim_/);
    const effAfterRotate = await resolveEffectiveEnv(rawEnv);
    expect(effAfterRotate.TG_BOT_TOKEN).toBe(botB);
    expect(effAfterRotate.TG_WEBHOOK_SECRET).toBe(secretB);

    // 5. Static TG_WEBHOOK_SECRET is respected during cross-Bot rotation
    const staticWhEnv: AppEnv = { ...rawEnv, TG_WEBHOOK_SECRET: "static_fixed_wh_secret_12345" };
    const staticRotated = await bindOrRotateTelegramBot({
      rawEnv: staticWhEnv,
      effectiveEnv: await resolveEffectiveEnv(staticWhEnv),
      workerOrigin: "https://hub.example.workers.dev",
      botToken: botA,
    });
    expect(staticRotated.ok).toBe(true);
    expect(registeredSecrets.at(-1)!.secret).toBe("static_fixed_wh_secret_12345");
    expect(deletedWebhooks).toEqual(["A", "B"]);
  });

  it("preserves the owner and queue for an unreadable legacy Bot and records its verified ID", async () => {
    const kv = new CountingMemoryKV();
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      ENC_KEY: "current_bot_encryption_key",
    };
    const oldToken = "111111111:AAHlegacyBotFixtureToken1234567890";
    const refreshedToken = "111111111:AAHrefreshedBotFixtureToken1234567890";
    const replacementToken = "222222222:AAHreplacementBotFixtureToken1234567890";
    const encryptedBotToken = await encryptSecretValue(
      { ...env, ENC_KEY: "previous_bot_encryption_key" },
      oldToken,
    );
    await kv.put(HUB_SETTINGS_KV_KEY, JSON.stringify({
      initialized: true,
      encryptedBotToken,
      ownerChatId: "88888",
    } satisfies DynamicHubSettings));
    expect(await decryptSecretValue(env, encryptedBotToken)).toBeUndefined();

    const dropPendingUpdates: boolean[] = [];
    const deletedWebhooks: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/getMe")) {
        const replacement = url.includes(replacementToken);
        return Response.json({
          ok: true,
          result: {
            id: replacement ? 222222222 : 111111111,
            username: replacement ? "replacement_bot" : "fixture_bot",
          },
        });
      }
      if (url.endsWith("/setWebhook")) {
        const body = JSON.parse(String(init?.body)) as { drop_pending_updates: boolean };
        dropPendingUpdates.push(body.drop_pending_updates);
      } else if (url.endsWith("/deleteWebhook")) {
        deletedWebhooks.push(url);
      } else if (!url.endsWith("/setMyCommands")) {
        throw new Error("Unexpected upstream request");
      }
      return Response.json({ ok: true, result: true });
    });

    const refreshed = await bindOrRotateTelegramBot({
      rawEnv: env,
      effectiveEnv: await resolveEffectiveEnv(env, { allowMigration: false }),
      workerOrigin: "https://hub.example.workers.dev",
      botToken: refreshedToken,
    });
    expect(refreshed.ok).toBe(true);
    expect(refreshed.mode).toBe("unknown");
    expect(refreshed.claimUrl).toBeUndefined();
    expect(dropPendingUpdates).toEqual([false]);
    expect(deletedWebhooks).toEqual([]);
    const saved = await loadDynamicSettingsRaw(env);
    expect(saved.ownerChatId).toBe("88888");
    expect(saved.botId).toBe("111111111");
    expect(await decryptSecretValue(env, saved.encryptedBotToken)).toBe(refreshedToken);

    const rotatedEnv = { ...env, ENC_KEY: "rotated_again_bot_encryption_key" };
    const replaced = await bindOrRotateTelegramBot({
      rawEnv: rotatedEnv,
      effectiveEnv: await resolveEffectiveEnv(rotatedEnv, { allowMigration: false }),
      workerOrigin: "https://hub.example.workers.dev",
      botToken: replacementToken,
    });
    expect(replaced.ok).toBe(true);
    expect(replaced.mode).toBe("cross_bot_rotation");
    expect(dropPendingUpdates).toEqual([false, true]);
    expect(deletedWebhooks).toEqual([]);
    const afterReplacement = await loadDynamicSettingsRaw(rotatedEnv);
    expect(afterReplacement.ownerChatId).toBeUndefined();
    expect(afterReplacement.botId).toBe("222222222");
  });

  it.each(["/api/settings/telegram", "/api/bootstrap"])(
    "validates Bot replacement confirmation on %s",
    async (path) => {
      const isBootstrap = path === "/api/bootstrap";
      const setupToken = "setup_bot_replacement_fixture";
      const triggerSecret = "bot_replacement_fixture_bearer";
      const botToken = "222222222:AAHreplacementBotFixtureToken1234567890";
      const dropPendingUpdates: boolean[] = [];
      const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/getMe")) {
          return Response.json({ ok: true, result: { id: 222222222, username: "replacement_bot" } });
        }
        if (url.endsWith("/setWebhook")) {
          const body = JSON.parse(String(init?.body)) as { drop_pending_updates: boolean };
          dropPendingUpdates.push(body.drop_pending_updates);
        } else if (!url.endsWith("/setMyCommands")) {
          throw new Error("Unexpected upstream request");
        }
        return Response.json({ ok: true, result: true });
      });

      for (const confirmBotReplace of [undefined, false, true, "yes"] as const) {
        const kv = new CountingMemoryKV();
        const env: AppEnv = {
          STATE_KV: kv.asNamespace(),
          ENC_KEY: "bot_replacement_fixture_encryption_key",
          SETUP_TOKEN: setupToken,
          TRIGGER_SECRET: triggerSecret,
        };
        const snapshot = JSON.stringify({
          initialized: !isBootstrap,
          encryptedBotToken: { iv: "AAAAAAAAAAAAAAAA", cipher: "AA==" },
          ownerChatId: "88888",
        } satisfies DynamicHubSettings);
        kv.store.set(HUB_SETTINGS_KV_KEY, snapshot);
        upstream.mockClear();
        dropPendingUpdates.length = 0;

        const response = await worker.fetch(
          new Request(`https://hub.example.workers.dev${path}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${triggerSecret}`,
            },
            body: JSON.stringify({
              botToken,
              confirmBotReplace,
              ...(isBootstrap ? { setupToken } : {}),
            }),
          }),
          env,
          createStrictCtx().ctx,
        );

        if (confirmBotReplace === "yes") {
          expect(response.status).toBe(400);
          expect(await response.json()).toEqual({ error: 'Field "confirmBotReplace" must be a boolean' });
          expect(upstream).not.toHaveBeenCalled();
          expect(kv.putKeys).toEqual([]);
          expect(kv.store.get(HUB_SETTINGS_KV_KEY)).toBe(snapshot);
          continue;
        }

        const replacesBot = confirmBotReplace === true;
        expect(response.status, String(confirmBotReplace)).toBe(200);
        expect(dropPendingUpdates).toEqual([replacesBot]);
        const body = (await response.json()) as { ok: boolean; claimUrl?: string; mode?: string };
        expect(body.ok).toBe(true);
        if (!isBootstrap) {
          expect(body.mode).toBe(replacesBot ? "cross_bot_rotation" : "unknown");
        }
        const saved = await loadDynamicSettingsRaw(env);
        expect(saved.botId).toBe("222222222");
        expect(saved.ownerChatId).toBe(replacesBot ? undefined : "88888");
        if (replacesBot) {
          expect(saved.pendingClaimCode).toMatch(/^claim_[0-9a-f]{24}$/);
          expect(body.claimUrl).toBe(`https://t.me/replacement_bot?start=${saved.pendingClaimCode}`);
        } else {
          expect(saved.pendingClaimCode).toBeUndefined();
          expect(body.claimUrl).toBeUndefined();
        }
      }
    },
  );

  it("handles same-Bot token regeneration (P1-5), drop_pending_updates (P2-1), static TG_CHAT_ID (P2-2), and strict deleteWebhook confirmation (P2-4)", async () => {
    const kv = new CountingMemoryKV();
    const rawEnv: AppEnv = {
      STATE_KV: kv.asNamespace(),
      ENC_KEY: "enc_key_same_bot_regen_0123456789abcdef",
    };

    const botAOld = "111111111:AAHalphaOldSecretTokenValue123456789012";
    const botARegen = "111111111:AAHalphaRegeneratedTokenValue9876543210";
    const botB = "222222222:AAHbetaDifferentBotTokenValue1234567890";

    const webhookCalls: Array<{ bot: string; secret: string; dropPending: boolean }> = [];
    const deletedUrls: string[] = [];
    let deleteWebhookResponse: () => Response = () => Response.json({ ok: true, result: true });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/getMe")) {
        if (url.includes("111111111:")) {
          return Response.json({ ok: true, result: { id: 111111111, username: "alpha_bot" } });
        }
        return Response.json({ ok: true, result: { id: 222222222, username: "beta_bot" } });
      }
      if (url.endsWith("/setWebhook")) {
        const body = JSON.parse(String(init?.body)) as {
          secret_token: string;
          drop_pending_updates: boolean;
        };
        webhookCalls.push({
          bot: url.includes("111111111:") ? "A" : "B",
          secret: body.secret_token,
          dropPending: body.drop_pending_updates,
        });
        return Response.json({ ok: true, result: true });
      }
      if (url.endsWith("/setMyCommands")) {
        return Response.json({ ok: true, result: true });
      }
      if (url.endsWith("/deleteWebhook")) {
        deletedUrls.push(url);
        return deleteWebhookResponse();
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 1. Initial bind -> drop_pending_updates: true
    const first = await bindOrRotateTelegramBot({
      rawEnv,
      effectiveEnv: await resolveEffectiveEnv(rawEnv, { allowMigration: false }),
      workerOrigin: "https://hub.example.workers.dev",
      botToken: botAOld,
    });
    expect(first.ok).toBe(true);
    expect(first.mode).toBe("first_bind");
    expect(webhookCalls.at(-1)?.dropPending).toBe(true);
    const secretA = webhookCalls.at(-1)!.secret;

    // Mark owner claimed
    const claimed = await loadDynamicSettingsRaw(rawEnv);
    claimed.ownerChatId = "88888";
    claimed.initialized = true;
    await kv.put(HUB_SETTINGS_KV_KEY, JSON.stringify(claimed));

    // 2. P1-5 & P2-1: Regenerate token for SAME Bot (same Bot ID 111111111, different secret suffix):
    // MUST classify as same_bot_update, keep ownerChatId, reuse webhook secret, pass drop_pending_updates: false, and NEVER call deleteWebhook!
    const regen = await bindOrRotateTelegramBot({
      rawEnv,
      effectiveEnv: await resolveEffectiveEnv(rawEnv, { allowMigration: false }),
      workerOrigin: "https://hub.example.workers.dev",
      botToken: botARegen,
    });
    expect(regen.ok).toBe(true);
    expect(regen.mode).toBe("same_bot_update");
    expect(regen.claimUrl).toBeUndefined();
    expect(webhookCalls.at(-1)?.secret).toBe(secretA);
    expect(webhookCalls.at(-1)?.dropPending).toBe(false);
    expect(deletedUrls).toEqual([]);
    expect((await loadDynamicSettingsRaw(rawEnv)).ownerChatId).toBe("88888");
    expect((await resolveEffectiveEnv(rawEnv, { allowMigration: false })).TG_BOT_TOKEN).toBe(botARegen);

    // 3. P2-4: Cross-Bot rotation where deleteWebhook returns { ok: true } WITHOUT result: true (or non-JSON) -> oldWebhookDeleted: false!
    deleteWebhookResponse = () => Response.json({ ok: true }); // missing result: true!
    const staticWhEnv: AppEnv = { ...rawEnv, TG_WEBHOOK_SECRET: "fixed_wh_secret_for_warn" };
    const crossUnconfirmed = await bindOrRotateTelegramBot({
      rawEnv: staticWhEnv,
      effectiveEnv: await resolveEffectiveEnv(staticWhEnv, { allowMigration: false }),
      workerOrigin: "https://hub.example.workers.dev",
      botToken: botB,
    });
    expect(crossUnconfirmed.ok).toBe(true);
    expect(crossUnconfirmed.mode).toBe("cross_bot_rotation");
    expect(webhookCalls.at(-1)?.dropPending).toBe(true);
    expect(crossUnconfirmed.oldWebhookDeleted).toBe(false);
    expect(crossUnconfirmed.warning).toContain("手动吊销");

    deleteWebhookResponse = () => new Response("OK plain text", { status: 200 });
    const crossNonJson = await bindOrRotateTelegramBot({
      rawEnv,
      effectiveEnv: await resolveEffectiveEnv(rawEnv, { allowMigration: false }),
      workerOrigin: "https://hub.example.workers.dev",
      botToken: botARegen,
    });
    expect(crossNonJson.ok).toBe(true);
    expect(crossNonJson.oldWebhookDeleted).toBe(false);

    // 4. P2-2: Static TG_CHAT_ID suppresses unusable claim code/link and sets usingStaticOwner: true!
    const kvStaticOwner = new CountingMemoryKV();
    const staticOwnerEnv: AppEnv = {
      STATE_KV: kvStaticOwner.asNamespace(),
      SETUP_TOKEN: "setup_static_owner",
      ENC_KEY: "enc_key_static_owner_0123456789abcdef",
      TG_CHAT_ID: "99999",
    };
    const bootStaticOwner = await bootstrapHubInstance({
      rawEnv: staticOwnerEnv,
      workerOrigin: "https://hub.example.workers.dev",
      setupToken: "setup_static_owner",
      botToken: botAOld,
    });
    expect(bootStaticOwner.ok).toBe(true);
    expect(bootStaticOwner.claimUrl).toBeUndefined();
    expect(bootStaticOwner.usingStaticOwner).toBe(true);
    const dynStaticOwner = await loadDynamicSettingsRaw(staticOwnerEnv);
    expect(dynStaticOwner.botId).toBe("111111111");
    expect(dynStaticOwner.pendingClaimCode).toBeUndefined();
    expect(dynStaticOwner.initialized).toBe(true);

    const bindStaticOwner = await bindOrRotateTelegramBot({
      rawEnv: staticOwnerEnv,
      effectiveEnv: await resolveEffectiveEnv(staticOwnerEnv, { allowMigration: false }),
      workerOrigin: "https://hub.example.workers.dev",
      botToken: botB,
    });
    expect(bindStaticOwner.ok).toBe(true);
    expect(bindStaticOwner.claimUrl).toBeUndefined();
    expect(bindStaticOwner.usingStaticOwner).toBe(true);
    expect((await loadDynamicSettingsRaw(staticOwnerEnv)).pendingClaimCode).toBeUndefined();
  });
});

describe("PR #3 Area 4: Group-chat privacy, embedded secret detection, static webhook fast-reject & Guide Bot hardening", () => {
  afterEach(() => vi.restoreAllMocks());

  it("omits #key= in group/supergroup/channel inline buttons and restricts owner claim & secret inputs to private chats", async () => {
    const kv = new CountingMemoryKV();
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      ENC_KEY: "enc_key_group_privacy_test_0123456789",
      GITHUB_PAT: "github_pat_11AAABBBCCCDDD1234567890_ok",
      TG_BOT_TOKEN: "123456789:AAHgroupPrivacyBotTokenValue123456789012",
      TG_WEBHOOK_SECRET: "wh_group_privacy_secret",
      TRIGGER_SECRET: "super_secret_admin_key_never_leak_in_group",
    };

    const sentPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("api.telegram.org")) {
        sentPayloads.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return Response.json({ ok: true, result: true });
      }
      throw new Error(`Unexpected fetch (must not verify PAT or hit GitHub): ${url}`);
    });

    // 1. P1-7: Owner claim exposed in a group chat MUST be rejected, attempt deletion, AND immediately invalidate pendingClaimCode!
    // Wrong claim code in a group chat must NOT invalidate the real pendingClaimCode (no DoS).
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await kv.put(
      HUB_SETTINGS_KV_KEY,
      JSON.stringify({
        initialized: false,
        pendingClaimCode: "claim_secret_code_12345",
        pendingClaimExpiresAtMs: Date.now() + 60_000,
      } satisfies DynamicHubSettings),
    );
    const { ctx: wrongClaimCtx, flush: flushWrongClaim } = createStrictCtx();
    await handleTelegramWebhook(
      new Request("https://hub.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wh_group_privacy_secret",
        },
        body: JSON.stringify({
          update_id: 9,
          message: {
            message_id: 9,
            chat: { id: -100999888, type: "supergroup" },
            text: "/start@my_bot claim_wrong_guess",
          },
        }),
      }),
      env,
      wrongClaimCtx,
    );
    await flushWrongClaim();
    expect((await loadDynamicSettingsRaw(env)).pendingClaimCode).toBe("claim_secret_code_12345");

    const { ctx: claimCtx, flush: flushClaim } = createStrictCtx();
    await handleTelegramWebhook(
      new Request("https://hub.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wh_group_privacy_secret",
        },
        body: JSON.stringify({
          update_id: 1,
          message: {
            message_id: 10,
            chat: { id: -100999888, type: "supergroup" },
            text: "/start@my_bot claim_secret_code_12345",
          },
        }),
      }),
      env,
      claimCtx,
    );
    await flushClaim();
    const dynAfterGroupClaim = await loadDynamicSettingsRaw(env);
    expect(dynAfterGroupClaim.ownerChatId).toBeUndefined();
    expect(dynAfterGroupClaim.pendingClaimCode).toBeUndefined();
    expect(dynAfterGroupClaim.pendingClaimExpiresAtMs).toBeUndefined();
    expect(sentPayloads.some((p) => p.url.endsWith("/deleteMessage"))).toBe(true);

    // An attacker reading the group cannot subsequently DM the bot with the invalidated claim code!
    const { ctx: attackerCtx, flush: flushAttacker } = createStrictCtx();
    await handleTelegramWebhook(
      new Request("https://hub.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wh_group_privacy_secret",
        },
        body: JSON.stringify({
          update_id: 2,
          message: {
            message_id: 11,
            chat: { id: 666777, type: "private" },
            text: "/start claim_secret_code_12345",
          },
        }),
      }),
      env,
      attackerCtx,
    );
    await flushAttacker();
    expect((await loadDynamicSettingsRaw(env)).ownerChatId).toBeUndefined();

    // 2. Group chat commands & callbacks omit `#key=...`; private chat includes `#key=...`
    const groupEnv: AppEnv = { ...env, TG_CHAT_ID: "-100999888" };
    sentPayloads.length = 0;
    await processTelegramCommand("/panel", "-100999888", groupEnv, "https://hub.example.workers.dev", Date.now(), "group", 11);
    await processTelegramCommand("/help", "-100999888", groupEnv, "https://hub.example.workers.dev", Date.now(), "supergroup", 12);
    await processTelegramCommand("/explore", "-100999888", groupEnv, "https://hub.example.workers.dev", Date.now(), "channel", 13);
    await processTelegramCallback(
      { id: "cb_grp_home", data: "panel:home", from: { id: 1 }, message: { message_id: 14, chat: { id: -100999888, type: "group" } } },
      groupEnv,
      "https://hub.example.workers.dev",
    );
    await processTelegramCallback(
      { id: "cb_grp_cat", data: "rec:cat:all", from: { id: 1 }, message: { message_id: 15, chat: { id: -100999888, type: "supergroup" } } },
      groupEnv,
      "https://hub.example.workers.dev",
    );
    const allGroupOutput = JSON.stringify(sentPayloads);
    expect(allGroupOutput).not.toContain("#key=");
    expect(allGroupOutput).not.toContain("super_secret_admin_key_never_leak_in_group");
    expect(allGroupOutput).toContain("https://hub.example.workers.dev/");

    // Private chat DOES include `#key=...`
    sentPayloads.length = 0;
    await processTelegramCommand("/panel", "555", { ...env, TG_CHAT_ID: "555" }, "https://hub.example.workers.dev", Date.now(), "private", 16);
    expect(JSON.stringify(sentPayloads)).toContain("#key=super_secret_admin_key_never_leak_in_group");

    // 3. Group chat callbacks wiz:set_pat and wiz:aiprov:deepseek are blocked without mutating wizard session
    sentPayloads.length = 0;
    await processTelegramCallback(
      { id: "cb_pat", data: "wiz:set_pat", from: { id: 1 }, message: { message_id: 20, chat: { id: -100999888, type: "group" } } },
      groupEnv,
      "https://hub.example.workers.dev",
    );
    await processTelegramCallback(
      { id: "cb_ai", data: "wiz:aiprov:deepseek", from: { id: 1 }, message: { message_id: 21, chat: { id: -100999888, type: "supergroup" } } },
      groupEnv,
      "https://hub.example.workers.dev",
    );
    expect(sentPayloads.every((p) => p.url.endsWith("/answerCallbackQuery"))).toBe(true);
    expect(JSON.stringify(sentPayloads)).toContain("私聊");

    // 4. Even if wizard session is awaiting_pat / awaiting_ai_key, messages in group chat are refused (no GitHub verify, no KV write)
    await saveWizardSession(groupEnv, { step: "awaiting_pat", expiresAtMs: Date.now() + 60_000 });
    const putsBeforeGroupPat = kv.putCount;
    const { ctx: patCtx, flush: flushPat } = createStrictCtx();
    await handleTelegramWebhook(
      new Request("https://hub.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wh_group_privacy_secret",
        },
        body: JSON.stringify({
          update_id: 2,
          message: {
            message_id: 22,
            chat: { id: -100999888, type: "group" },
            text: "github_pat_11AAABBBCCCDDD1234567890_leaked",
          },
        }),
      }),
      groupEnv,
      patCtx,
    );
    await flushPat();
    expect(kv.putCount).toBe(putsBeforeGroupPat);
  });

  it.each([
    {
      exposure: "an HTTPS claim link",
      message: { text: "Setup link: https://t.me/mybot?start=claim_group_exposure_12345" },
      fault: "none",
    },
    {
      exposure: "a Telegram URI with an encoded start parameter",
      message: { text: "Setup link: (tg://resolve?domain=mybot&start=%63laim_group_exposure_12345)" },
      fault: "none",
    },
    {
      exposure: "a standalone claim code",
      message: { text: "Setup code: claim_group_exposure_12345." },
      fault: "none",
    },
    {
      exposure: "a photo caption",
      message: {
        photo: [{ file_id: "fixture_photo", file_unique_id: "fixture_photo_id", width: 32, height: 32 }],
        caption: "Setup link: https://t.me/mybot?start=claim_group_exposure_12345",
      },
      fault: "none",
    },
    {
      exposure: "a link entity in message text",
      message: {
        text: "Setup link",
        entities: [{
          type: "text_link",
          offset: 0,
          length: 10,
          url: "https://t.me/mybot?start=%63laim_group_exposure_12345",
        }],
      },
      fault: "none",
    },
    {
      exposure: "a link entity in a photo caption",
      message: {
        photo: [{ file_id: "fixture_photo", file_unique_id: "fixture_photo_id", width: 32, height: 32 }],
        caption: "Setup link",
        caption_entities: [{
          type: "text_link",
          offset: 0,
          length: 10,
          url: "tg://resolve?domain=mybot&start=%63laim_group_exposure_12345",
        }],
      },
      fault: "none",
    },
    {
      exposure: "an HTTPS link with a failed settings write",
      message: { text: "https://t.me/mybot?start=claim_group_exposure_12345" },
      fault: "settings write",
    },
    {
      exposure: "an HTTPS link followed by stale settings reads",
      message: { text: "https://t.me/mybot?start=claim_group_exposure_12345" },
      fault: "stale settings",
    },
    {
      exposure: "an HTTPS link with a failed tombstone write followed by a retry",
      message: { text: "https://t.me/mybot?start=claim_group_exposure_12345" },
      fault: "tombstone write",
    },
    {
      exposure: "an HTTPS link with a failed write and an existing tombstone",
      message: { text: "https://t.me/mybot?start=claim_group_exposure_12345" },
      fault: "existing tombstone",
    },
  ])("deletes and revokes a code shared through $exposure", async ({ message, fault }) => {
    const kv = new CountingMemoryKV();
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      TG_BOT_TOKEN: "123456789:AAHclaimFixtureTokenValue1234567890",
      TG_WEBHOOK_SECRET: "claim_fixture_webhook_secret",
    };
    const nowMs = Date.parse("2026-12-05T01:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(nowMs);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const code = "claim_group_exposure_12345";
    const snapshot = JSON.stringify({
      initialized: false,
      pendingClaimCode: code,
      pendingClaimExpiresAtMs: nowMs + 60_000,
    } satisfies DynamicHubSettings);
    await kv.put(HUB_SETTINGS_KV_KEY, snapshot);
    if (fault === "settings write") {
      kv.failNextPutKey = HUB_SETTINGS_KV_KEY;
    }
    const tombstonePattern = /^claim:revoked:[0-9a-f]{64}$/;
    const failedWriteKeys: string[] = [];
    if (fault === "tombstone write" || fault === "existing tombstone") {
      vi.spyOn(kv, "put").mockImplementationOnce(async (key, value) => {
        failedWriteKeys.push(key);
        if (fault === "existing tombstone") {
          kv.store.set(key, value);
        }
        throw new Error("429 Too Many Requests");
      });
    }

    const deletions: Array<{ chat_id: string; message_id: number }> = [];
    const notices: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/deleteMessage")) {
        deletions.push(JSON.parse(String(init?.body)) as (typeof deletions)[number]);
      } else if (url.endsWith("/sendMessage")) {
        notices.push((JSON.parse(String(init?.body)) as { text: string }).text);
      } else {
        throw new Error("Unexpected upstream request");
      }
      return Response.json({ ok: true, result: true });
    });

    const deliver = async (
      chatId: number,
      chatType: string,
      messageId: number,
      messageFields: Record<string, unknown>,
    ) => {
      const { ctx, flush } = createStrictCtx();
      const response = await handleTelegramWebhook(
        new Request("https://hub.example.workers.dev/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "claim_fixture_webhook_secret",
          },
          body: JSON.stringify({
            update_id: messageId,
            message: {
              message_id: messageId,
              chat: { id: chatId, type: chatType },
              ...messageFields,
            },
          }),
        }),
        env,
        ctx,
      );
      await flush();
      return response;
    };

    let exposureResponse = await deliver(-100123456, "supergroup", 40, message);
    expect(deletions).toEqual([{ chat_id: "-100123456", message_id: 40 }]);
    if (fault === "tombstone write" || fault === "existing tombstone") {
      expect(failedWriteKeys).toEqual([expect.stringMatching(tombstonePattern)]);
    }
    if (fault === "tombstone write") {
      expect(exposureResponse.status).toBe(503);
      expect(await exposureResponse.json()).toEqual({ ok: false });
      expect(kv.putKeys).toEqual([HUB_SETTINGS_KV_KEY]);
      expect(kv.store.get(HUB_SETTINGS_KV_KEY)).toBe(snapshot);
      expect(notices).toEqual([expect.stringContaining("暂未能保存认主码的撤销状态")]);
      exposureResponse = await deliver(-100123456, "supergroup", 40, message);
    }
    expect(exposureResponse.status).toBe(200);
    expect(await exposureResponse.json()).toEqual({ ok: true });
    expect([...kv.store.keys()].filter((key) => tombstonePattern.test(key))).toHaveLength(1);
    const afterExposure = await loadDynamicSettingsRaw(env);
    expect(afterExposure.pendingClaimCode).toBe(fault === "settings write" ? code : undefined);
    expect(afterExposure.ownerChatId).toBeUndefined();

    if (fault === "stale settings") {
      kv.staleReadsForKey.set(HUB_SETTINGS_KV_KEY, { raw: snapshot, remaining: 2 });
    }
    const putsBeforeRedemption = kv.putCount;
    expect((await deliver(666777, "private", 41, { text: `/start ${code}` })).status).toBe(200);
    expect(kv.putCount).toBe(putsBeforeRedemption);
    if (fault === "stale settings") {
      expect(kv.staleReadsForKey.get(HUB_SETTINGS_KV_KEY)?.remaining).toBe(0);
    }
    expect((await loadDynamicSettingsRaw(env)).ownerChatId).toBeUndefined();
  });

  it("fast-rejects mismatched static TG_WEBHOOK_SECRET with 401 and 0 KV reads", async () => {
    const kv = new CountingMemoryKV();
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      TG_WEBHOOK_SECRET: "static_webhook_secret_xyz",
      TRIGGER_SECRET: "static_trigger_secret_xyz",
    };

    const whResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wrong_secret",
        },
        body: "{bad json",
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(whResp.status).toBe(401);
    expect(kv.getCount).toBe(0);
    expect(kv.putCount).toBe(0);

    // Also verify static TRIGGER_SECRET fast-rejects unauthorized /api/* with 0 KV reads
    const apiResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/dashboard", {
        headers: { Authorization: "Bearer wrong_secret" },
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(apiResp.status).toBe(401);
    expect(kv.getCount).toBe(0);
  });

  it("detects embedded secrets precisely, eliminates sk- false positives (disk-usage/task-runner), and checks /ai inputs", async () => {
    // True positives (standalone and embedded in prose/commands, including lowercase-only sk- keys: P1-8)
    const positives = [
      "github_pat_11AAABBBCCCDDD1234567890_secret",
      "请帮我用 github_pat_11AAABBBCCCDDD1234567890_secret 扫描仓库",
      "token=ghp_AbCdEfGhIjKlMnOpQrStUvWx1234",
      "my bot is 123456789:AAHdemoTokenValueWithEnoughCharacters12345 please bind",
      "https://api.telegram.org/bot123456789:AAHdemoTokenValueWithEnoughCharacters12345/getMe",
      "use sk-proj-abcdefghijklmnop123456 to configure",
      "key: sk-ant-api03-abcdefghijklmnop123456",
      "openrouter sk-or-v1-0123456789abcdef012345",
      `deepseek ${"sk"}-${"0123456789abcdef".repeat(2)}`,
      "openai sk-AbCdEfGhIjKlMnOpQrStUvWx",
      "provider sk-abcdefghijklmnopqrstuvwxyz",
      "sk-provider-abcdefghijklmnopqrstuvwxyz",
      "custom sk-custom-AbCd1234567890ef",
      "gemini AIzaSyD0123456789abcdefghijkLMNOPQRST",
    ];
    for (const sample of positives) {
      expect(isSensitiveSecretInput(sample), sample).toBe(true);
    }

    // False-positive regression checks
    const negatives = [
      "disk-usage",
      "disk-usage-monitoring-report-daily",
      "task-runner",
      "task-runner-daily-execution-workflow",
      "ask-questions-before-deploying-jobs",
      "sk-all-lowercase-hyphenated-words-only",
      "task-sk-provider-abcdefghijklmnopqrstuvwxyz",
      "sk-provider-abcdefghijklmnopqrstuvwxyz-workflow",
      "prefix_github_pat_11AAABBBCCCDDD1234567890_secret",
      "把 disk-usage 改到每天早上 9 点",
      "把 task-runner 暂停",
    ];
    for (const sample of negatives) {
      expect(isSensitiveSecretInput(sample), sample).toBe(false);
    }

    // Verify /ai command intercepts embedded secrets before calling external LLM
    const kv = new CountingMemoryKV();
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [{ id: "disk-usage", name: "Disk Usage", repo: "octo/disk-usage", workflow: "check.yml", cron: "0 8 * * *" }],
      }),
    );
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      TG_BOT_TOKEN: "123456789:AAHaiGuardBotTokenValue1234567890123456",
      TG_CHAT_ID: "777",
      TG_WEBHOOK_SECRET: "wh_ai_guard",
      AI_API_KEY: "sk-test-llm-key",
      AI_BASE_URL: "https://llm.test/v1",
    };

    const calledUrls: string[] = [];
    const sentTexts: string[] = [];
    let deleteFails = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.endsWith("/deleteMessage")) {
        return deleteFails ? Response.json({ ok: false, description: "message can't be deleted" }) : Response.json({ ok: true, result: true });
      }
      if (url.endsWith("/sendMessage")) {
        sentTexts.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (url === "https://llm.test/v1/chat/completions") {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ summary: "ok", actions: [] }) } }],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await processTelegramCommand(
      "/ai 用 sk-provider-abcdefghijklmnopqrstuvwxyz 帮我配置",
      "777",
      env,
      "https://hub.example.workers.dev",
      Date.now(),
      "private",
      301,
    );
    expect(calledUrls.some((u) => u.includes("/chat/completions"))).toBe(false);
    expect(sentTexts.at(-1)).toContain("手动删除");

    // P2-3 & P2-4: Ordinary slash commands carrying credentials (e.g. `/help ghp_...`) are intercepted BEFORE command routing,
    // and `{ ok: true }` without `result: true` on deleteMessage STILL warns to delete manually!
    const { ctx: slashCtx, flush: flushSlash } = createStrictCtx();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.endsWith("/deleteMessage")) {
        return Response.json({ ok: true }); // P2-4: missing result: true -> unconfirmed!
      }
      if (url.endsWith("/sendMessage")) {
        sentTexts.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true, result: true });
      }
      if (url === "https://llm.test/v1/chat/completions") {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ summary: "ok", actions: [] }) } }],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    await handleTelegramWebhook(
      new Request("https://hub.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wh_ai_guard",
        },
        body: JSON.stringify({
          update_id: 500,
          message: {
            message_id: 303,
            chat: { id: 777, type: "private" },
            text: "/help ghp_AbCdEfGhIjKlMnOpQrStUvWx1234",
          },
        }),
      }),
      env,
      slashCtx,
    );
    await flushSlash();
    expect(sentTexts.at(-1)).toContain("检测到疑似密钥");
    expect(sentTexts.at(-1)).toContain("手动删除");
    expect(sentTexts.at(-1)).not.toContain("三模式配置与控制指令");

    // Non-secret /ai command containing `disk-usage` MUST proceed normally (not falsely blocked!)
    deleteFails = false;
    await processTelegramCommand(
      "/ai 把 disk-usage 改到每天早上 9 点",
      "777",
      env,
      "https://hub.example.workers.dev",
      Date.now(),
      "private",
      302,
    );
    expect(calledUrls.some((u) => u.includes("/chat/completions"))).toBe(true);
  });

  it("hardens Guide Bot: honest delete failure warning, trailing-dot/credential/single-label URL rejection, byte-capped probe & accurate state reporting", async () => {
    const kv = new CountingMemoryKV();
    const guideEnv: AppEnv = {
      STATE_KV: kv.asNamespace(),
      BOT_MODE: "guide",
      TG_BOT_TOKEN: "111222:guide_token",
    };

    const sentTexts: string[] = [];
    const probedUrls: string[] = [];
    let deleteMode: "false" | "missing_result" | "throw" = "false";
    let healthFactory: () => Response = () => Response.json({ ok: true, service: "action-cron-hub", version: "1.4.1" });
    let bootFactory: () => Response = () => Response.json({ ok: true, initialized: true, hasBot: false, hasOwner: false });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/deleteMessage")) {
        if (deleteMode === "throw") throw new Error("network down");
        if (deleteMode === "missing_result") return Response.json({ ok: true });
        return Response.json({ ok: false, description: "Forbidden" });
      }
      if (url.endsWith("/sendMessage")) {
        sentTexts.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      probedUrls.push(url);
      if (url.endsWith("/health")) return healthFactory();
      if (url.endsWith("/api/bootstrap/status")) return bootFactory();
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 1. P2-4: deleteMessage returning { ok: false }, { ok: true } without result: true, or throwing must honestly advise manual deletion!
    for (const mode of ["false", "missing_result", "throw"] as const) {
      deleteMode = mode;
      await processGuideMessage({
        text: "帮我看看 github_pat_11AAABBBCCCDDD1234567890_accidental",
        messageId: 10,
        chatId: "555",
        env: guideEnv,
      });
      expect(sentTexts.at(-1), mode).not.toContain("已立即撤回销毁");
      expect(sentTexts.at(-1), mode).toContain("手动删除");
    }

    // 2. P2-5: Reject ANY trailing-dot hostname outright (including public domains!), single-label, credentials, and private/IP URLs with 0 external fetches!
    for (const unsafeUrl of [
      "https://127.0.0.1.",
      "https://localhost.",
      "https://sub.localhost.",
      "https://example.workers.dev.",
      "https://intranet",
      "https://user:pass@hub.example.workers.dev",
      "https://user@hub.example.workers.dev",
      "https://169.254.169.254.",
      "https://metadata.google.internal.",
      "https://[::1]",
      "http://hub.example.workers.dev",
    ]) {
      await processGuideMessage({ text: `/check ${unsafeUrl}`, messageId: 12, chatId: "555", env: guideEnv });
      expect(sentTexts.at(-1), unsafeUrl).toContain("仅支持检测公网");
    }
    expect(probedUrls).toEqual([]);

    // 2b. P2-5: health.ok === false MUST be rejected as unhealthy (not "体检通过")!
    healthFactory = () => Response.json({ ok: false, service: "action-cron-hub", version: "1.4.1" });
    bootFactory = () => Response.json({ ok: true, initialized: true, hasBot: true, hasOwner: true });
    await processGuideMessage({ text: "/check https://unhealthy.example.workers.dev", messageId: 121, chatId: "555", env: guideEnv });
    expect(sentTexts.at(-1)).not.toContain("体检通过");
    expect(sentTexts.at(-1)).toContain("健康检查未通过");

    // 2c. P2-5: empty `{}` bootstrap status MUST be reported as unexpected format (not falsely "尚未激活")!
    healthFactory = () => Response.json({ ok: true, service: "action-cron-hub", version: "1.4.1" });
    bootFactory = () => Response.json({});
    await processGuideMessage({ text: "/check https://emptyboot.example.workers.dev", messageId: 122, chatId: "555", env: guideEnv });
    expect(sentTexts.at(-1)).toContain("非预期格式");
    expect(sentTexts.at(-1)).not.toContain("尚未激活");

    // 3. Oversized /health (stream > 16 KiB without Content-Length) is rejected cleanly without crashing
    let bootCancelled = false;
    healthFactory = () =>
      new Response(makeStreamBody(JSON.stringify({ service: "action-cron-hub", pad: "a".repeat(20_000) })), {
        status: 200,
      });
    bootFactory = () =>
      new Response(
        new ReadableStream({
          cancel() {
            bootCancelled = true;
          },
        }),
        { status: 200 },
      );
    await processGuideMessage({ text: "/check https://oversized.example.workers.dev", messageId: 13, chatId: "555", env: guideEnv });
    expect(sentTexts.at(-1)).toContain("超出安全大小上限");
    expect(bootCancelled).toBe(true);

    // 4. Invalid health.version (object / overly long string > 32 chars) safely falls back to v1.x & accurate state reporting!
    healthFactory = () =>
      Response.json({ ok: true, service: "action-cron-hub", version: { bad: true } });
    // PAT-only state (initialized: true, hasBot: false, hasOwner: false)
    bootFactory = () =>
      Response.json({ ok: true, initialized: true, hasBot: false, hasOwner: false });
    await processGuideMessage({ text: "/check https://pat-only.example.workers.dev", messageId: 14, chatId: "555", env: guideEnv });
    expect(sentTexts.at(-1)).toContain("v1.x");
    expect(sentTexts.at(-1)).toContain("纯网页 PAT 模式");
    expect(sentTexts.at(-1)).not.toContain("绑定 Telegram 管理员");

    // Overly long health.version (> 32 chars) & oversized /api/bootstrap/status (Content-Length > 16 KiB)
    let oversizedBootCancelled = false;
    healthFactory = () =>
      Response.json({ ok: true, service: "action-cron-hub", version: "1.".repeat(30) });
    bootFactory = () =>
      new Response(
        new ReadableStream({
          cancel() {
            oversizedBootCancelled = true;
          },
        }),
        { status: 200, headers: { "Content-Length": "999999" } },
      );
    await processGuideMessage({ text: "/check https://longver.example.workers.dev", messageId: 145, chatId: "555", env: guideEnv });
    expect(sentTexts.at(-1)).toContain("v1.x");
    expect(oversizedBootCancelled).toBe(true);

    // Awaiting owner claim (initialized: true, hasBot: true, hasOwner: false)
    healthFactory = () =>
      Response.json({ ok: true, service: "action-cron-hub", version: "1.4.1" });
    bootFactory = () =>
      Response.json({ ok: true, initialized: true, hasBot: true, hasOwner: false });
    await processGuideMessage({ text: "/check https://awaiting.example.workers.dev", messageId: 15, chatId: "555", env: guideEnv });
    expect(sentTexts.at(-1)).toContain("待认主");

    // Claimed state (initialized: true, hasBot: true, hasOwner: true)
    bootFactory = () =>
      Response.json({ ok: true, initialized: true, hasBot: true, hasOwner: true });
    await processGuideMessage({ text: "/check https://claimed.example.workers.dev", messageId: 16, chatId: "555", env: guideEnv });
    expect(sentTexts.at(-1)).toContain("绑定 Telegram 管理员");
  });
});

describe("PR #3 Area 5: HTTP input bounds, safe security headers, https: URL validation, NaN guard & /api/discover", () => {
  afterEach(() => vi.restoreAllMocks());

  it("enforces bounded readJsonBody across POST routes and webhooks while preserving auth order and empty-body support on /api/trigger & /api/digest", async () => {
    const kv = new CountingMemoryKV();
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [{ id: "demo", name: "Demo", repo: "XLHsy/action-cron-hub", workflow: "daily.yml", cron: "0 8 * * *" }],
      }),
    );
    const env: AppEnv = {
      STATE_KV: kv.asNamespace(),
      GITHUB_PAT: "github_pat_11AAABBBCCCDDD1234567890_http",
      TRIGGER_SECRET: "http_trigger_secret_123456",
      TG_WEBHOOK_SECRET: "tg_webhook_secret_123456",
      TG_BOT_TOKEN: "123456789:AAHhttpBotTokenValue1234567890123456789",
      TG_CHAT_ID: "777",
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/dispatches")) return new Response(null, { status: 204 });
      if (url.includes("/runs?per_page=1")) return Response.json({ workflow_runs: [] });
      if (url.includes("/user/repos")) {
        return Response.json([
          { full_name: "XLHsy/action-cron-hub", private: false, default_branch: "main" },
        ]);
      }
      if (url.includes("/actions/workflows")) {
        return Response.json({
          workflows: [{ id: 1, name: "Daily", path: ".github/workflows/daily.yml", state: "active" }],
        });
      }
      return Response.json({ ok: true });
    });

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer http_trigger_secret_123456",
    };

    // 1. Auth order preserved: bad auth with malformed/oversized body STILL returns 401!
    const badAuthOversized = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer bad" },
        body: "x".repeat(100_000),
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(badAuthOversized.status).toBe(401);

    const guideBadAuth = await handleGuideBotWebhook(
      new Request("https://hub.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong" },
        body: "null",
      }),
      { ...env, BOT_MODE: "guide" },
      createStrictCtx().ctx,
    );
    expect(guideBadAuth.status).toBe(401);

    // 2. Reject null, JSON arrays, primitives, malformed JSON -> 400
    for (const badBody of ["null", "[]", '"str"', "123", "{bad"]) {
      const rJobs = await worker.fetch(
        new Request("https://hub.example.workers.dev/api/jobs", {
          method: "POST",
          headers: authHeaders,
          body: badBody,
        }),
        env,
        createStrictCtx().ctx,
      );
      expect(rJobs.status, badBody).toBe(400);

      const rHubWh = await worker.fetch(
        new Request("https://hub.example.workers.dev/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "tg_webhook_secret_123456",
          },
          body: badBody,
        }),
        env,
        createStrictCtx().ctx,
      );
      expect(rHubWh.status, badBody).toBe(400);

      const rGuideWh = await handleGuideBotWebhook(
        new Request("https://hub.example.workers.dev/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "tg_webhook_secret_123456",
          },
          body: badBody,
        }),
        { ...env, BOT_MODE: "guide" },
        createStrictCtx().ctx,
      );
      expect(rGuideWh.status, badBody).toBe(400);
    }

    // 3. Oversized bodies -> 413 (both Content-Length and streaming without Content-Length)
    const huge = JSON.stringify({ pad: "a".repeat(200_000) });
    const r413Cl = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/toggle", {
        method: "POST",
        headers: { ...authHeaders, "Content-Length": String(huge.length) },
        body: huge,
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(r413Cl.status).toBe(413);

    const r413Stream = await worker.fetch(
      new Request("https://hub.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "tg_webhook_secret_123456",
        },
        body: makeStreamBody(huge, 4096),
        // @ts-expect-error Node undici requires duplex for ReadableStream request body
        duplex: "half",
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(r413Stream.status).toBe(413);

    // 4. Empty body & `{}` remain accepted on /api/trigger and /api/digest
    for (const path of ["/api/trigger", "/api/digest"]) {
      const rEmpty = await worker.fetch(
        new Request(`https://hub.example.workers.dev${path}`, {
          method: "POST",
          headers: { Authorization: "Bearer http_trigger_secret_123456" },
        }),
        env,
        createStrictCtx().ctx,
      );
      expect(rEmpty.status, `${path} empty`).toBe(200);

      const rObj = await worker.fetch(
        new Request(`https://hub.example.workers.dev${path}`, {
          method: "POST",
          headers: authHeaders,
          body: "{}",
        }),
        env,
        createStrictCtx().ctx,
      );
      expect(rObj.status, `${path} {}`).toBe(200);
    }

    // 5. GET /api/discover matches uppercase repo `XLHsy/action-cron-hub` as alreadyManaged: true
    const discResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/discover"),
      env,
      createStrictCtx().ctx,
    );
    expect(discResp.status).toBe(401);

    const discOk = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/discover", {
        headers: { Authorization: "Bearer http_trigger_secret_123456" },
      }),
      env,
      createStrictCtx().ctx,
    );
    expect(discOk.status).toBe(200);
    const discData = (await discOk.json()) as { candidates: Array<{ repo: string; alreadyManaged: boolean }> };
    expect(discData.candidates).toEqual([
      expect.objectContaining({ repo: "XLHsy/action-cron-hub", alreadyManaged: true }),
    ]);
  });

  it("handles GET /api/logs ?lines=abc cleanly and returns 400 (not 500) when GITHUB_PAT is missing", async () => {
    const kv = new CountingMemoryKV();
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [{ id: "demo", name: "Demo", repo: "octo/demo", workflow: "daily.yml", cron: "0 8 * * *" }],
      }),
    );

    // 1. Missing PAT -> 400 (not 500)
    const noPatResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/logs?jobId=demo&lines=abc", {
        headers: { Authorization: "Bearer trig_secret_logs" },
      }),
      { STATE_KV: kv.asNamespace(), TRIGGER_SECRET: "trig_secret_logs" },
      createStrictCtx().ctx,
    );
    expect(noPatResp.status).toBe(400);

    // 2. With PAT and `?lines=abc` -> falls back cleanly to 25 lines (not NaN)
    const logLines = Array.from({ length: 40 }, (_, i) => `2026-12-05T00:00:${String(i).padStart(2, "0")}Z line-${i + 1}`).join("\n");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/runs?per_page=1")) {
        return Response.json({
          workflow_runs: [{
            id: 500,
            status: "completed",
            conclusion: "success",
            html_url: "https://github.com/octo/demo/actions/runs/500",
            created_at: "2026-12-05T00:00:00Z",
            updated_at: "2026-12-05T00:01:00Z",
          }],
        });
      }
      if (url.includes("/runs/500/jobs")) {
        return Response.json({ jobs: [{ id: 5001, name: "run", status: "completed", conclusion: "success" }] });
      }
      if (url.endsWith("/jobs/5001/logs")) {
        return new Response(logLines, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const abcResp = await worker.fetch(
      new Request("https://hub.example.workers.dev/api/logs?jobId=demo&lines=abc", {
        headers: { Authorization: "Bearer trig_secret_logs" },
      }),
      {
        STATE_KV: kv.asNamespace(),
        TRIGGER_SECRET: "trig_secret_logs",
        GITHUB_PAT: "github_pat_11AAABBBCCCDDD1234567890_logs",
      },
      createStrictCtx().ctx,
    );
    expect(abcResp.status).toBe(200);
    const abcBody = (await abcResp.json()) as { ok: boolean; log: string };
    expect(abcBody.ok).toBe(true);
    expect(abcBody.log.split("\n")).toHaveLength(25);
  });

  it("sets exact safe security headers including unsafe-inline CSP on HTML responses", async () => {
    const kv = new CountingMemoryKV();
    for (const path of ["/", "/ui", "/init"]) {
      const resp = await worker.fetch(
        new Request(`https://hub.example.workers.dev${path}`),
        { STATE_KV: kv.asNamespace() },
        createStrictCtx().ctx,
      );
      expect(resp.status).toBe(200);
      expect(resp.headers.get("X-Frame-Options")).toBe("DENY");
      expect(resp.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(resp.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(resp.headers.get("Content-Security-Policy")).toBe(
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
    }
  });

  it("validates https: URLs with sanitizeHttpsUrl in both ui.ts and all telegram.ts <a href> sinks, and guards invalid finishedAt NaN", async () => {
    // 1. Direct sanitizeHttpsUrl contract
    expect(sanitizeHttpsUrl("https://github.com/octo/demo/actions/runs/1")).toBe(
      "https://github.com/octo/demo/actions/runs/1",
    );
    for (const badUrl of [
      "javascript:alert(1)",
      "data:text/html,raw",
      "http://github.com/octo/demo",
      "//evil.example/run",
      "https://user:pass@github.com/octo/demo",
      "https://github.com/octo/demo\nnext",
      "",
      null,
      undefined,
    ]) {
      expect(sanitizeHttpsUrl(badUrl), String(badUrl)).toBeNull();
    }

    // 2. Web UI renderJobs rejects non-https latest.htmlUrl while accepting valid https URL
    const html = renderWebAppHtml();
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] || "";
    const grid = { innerHTML: "", addEventListener() {} };
    const stubEl = () => ({
      textContent: "",
      innerHTML: "",
      value: "",
      style: {} as Record<string, string>,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {},
    });
    const els = new Map<string, unknown>([
      ["jobsGrid", grid],
      ["kpiTotal", stubEl()],
      ["kpiOk", stubEl()],
      ["kpiRun", stubEl()],
      ["kpiOther", stubEl()],
      ["bootstrapBox", stubEl()],
      ["authGate", stubEl()],
      ["dashContent", stubEl()],
      ["toast", stubEl()],
    ]);
    const api = new Function(
      "document", "window", "location", "history", "localStorage", "fetch", "setTimeout", "clearTimeout",
      `${script}\nreturn { renderJobs, sanitizeHttpsUrl };`,
    )(
      { getElementById: (id: string) => els.get(id) || null, querySelectorAll: () => [] },
      {},
      { hash: "", pathname: "/", search: "" },
      { replaceState() {} },
      { getItem: () => null, setItem() {}, removeItem() {} },
      async () => Response.json({ needsBootstrap: false }),
      () => 1,
      () => {},
    ) as {
      renderJobs: (cfg: HubConfig, st: Partial<HubPersistedState>) => void;
      sanitizeHttpsUrl: (u: string) => string | null;
    };
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(api.sanitizeHttpsUrl("javascript:alert(1)")).toBeNull();
    api.renderJobs(
      {
        jobs: [
          { id: "bad", name: '<div class="x">raw</div> & "q"', repo: "octo/bad", workflow: "a.yml", cron: "0 8 * * *" },
          { id: "good", name: "Good Job", repo: "octo/good", workflow: "b.yml", cron: "0 8 * * *" },
        ],
      },
      {
        pausedJobs: [],
        activeBatches: [],
        latestRuns: {
          bad: {
            jobId: "bad",
            status: "completed",
            conclusion: "success",
            finishedAt: "2026-12-05T00:00:00Z",
            htmlUrl: "javascript:alert(1)",
          },
          good: {
            jobId: "good",
            status: "completed",
            conclusion: "success",
            finishedAt: "2026-12-05T00:00:00Z",
            htmlUrl: "https://github.com/octo/good/actions/runs/9",
          },
        },
      },
    );
    expect(grid.innerHTML).not.toContain("javascript:alert(1)");
    expect(grid.innerHTML).toContain('&lt;div class=&quot;x&quot;&gt;raw&lt;/div&gt; &amp; &quot;q&quot;');
    expect(grid.innerHTML).toContain('href="https://github.com/octo/good/actions/runs/9"');

    // 3. telegram.ts formatBatchDigestHtml rejects non-https htmlUrl in BOTH failed & succeeded items
    const batch: ActiveBatch = {
      batchId: "b1",
      source: "http",
      label: "test-batch",
      createdAt: "not-a-valid-date",
      items: [
        {
          jobId: "f1",
          jobName: '<div class="x">raw</div> & "q"',
          repo: "octo/f1",
          workflow: "f1.yml",
          ref: "main",
          dispatchedAt: "2026-12-05T00:00:00Z",
          status: "completed",
          conclusion: "failure",
          htmlUrl: "javascript:alert(1)",
          redeliverCount: 0,
          retryCount: 0,
          maxRetries: 0,
          timeoutMinutes: 30,
        },
        {
          jobId: "s1",
          jobName: "Success Job",
          repo: "octo/s1",
          workflow: "s1.yml",
          ref: "main",
          dispatchedAt: "2026-12-05T00:00:00Z",
          status: "completed",
          conclusion: "success",
          htmlUrl: "http://insecure.example/run/1",
          redeliverCount: 0,
          retryCount: 0,
          maxRetries: 0,
          timeoutMinutes: 30,
        },
      ],
    };
    const digestHtml = formatBatchDigestHtml(
      batch,
      { jobs: [] },
      { STATE_KV: new CountingMemoryKV().asNamespace() },
      Date.parse("2026-12-05T01:00:00Z"),
    );
    expect(digestHtml).not.toContain("<a href=");
    expect(digestHtml).toContain('&lt;div class=&quot;x&quot;&gt;raw&lt;/div&gt; &amp; &quot;q&quot;');

    // 4. telegram.ts renderHomeDashboardHtml & renderJobLogCard: invalid finishedAt NaN guard + non-https link rejection
    const kv = new CountingMemoryKV();
    await kv.put(
      DYNAMIC_JOBS_KV_KEY,
      JSON.stringify({
        timezone: "Asia/Shanghai",
        jobs: [{ id: "nan-job", name: "NaN Date Job", repo: "octo/nan", workflow: "nan.yml", cron: "0 8 * * *" }],
      }),
    );
    await kv.put(
      HUB_STATE_KV_KEY,
      JSON.stringify({
        firedMap: {},
        pausedJobs: [],
        activeBatches: [],
        latestRuns: {
          "nan-job": {
            jobId: "nan-job",
            status: "completed",
            conclusion: "success",
            finishedAt: "not-a-valid-iso-timestamp",
            htmlUrl: "javascript:alert(1)",
          },
        },
      } satisfies HubPersistedState),
    );
    const tgSent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/sendMessage")) {
        tgSent.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ ok: true });
      }
      if (url.includes("/runs?per_page=1")) {
        return Response.json({
          workflow_runs: [{
            id: 808,
            event: "workflow_dispatch",
            status: "completed",
            conclusion: "success",
            html_url: "http://insecure.example/runs/808",
            created_at: "2026-12-05T08:00:00Z",
            updated_at: "2026-12-05T08:01:00Z",
          }],
        });
      }
      if (url.includes("/runs/808/jobs")) {
        return Response.json({ jobs: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const tgEnv: AppEnv = {
      STATE_KV: kv.asNamespace(),
      GITHUB_PAT: "github_pat_11AAABBBCCCDDD1234567890_nan",
      TG_BOT_TOKEN: "123456789:AAHnanGuardBotTokenValue1234567890123456",
      TG_CHAT_ID: "777",
    };
    await processTelegramCommand("/panel", "777", tgEnv, "https://hub.example.workers.dev", Date.now(), "private", 401);
    expect(tgSent.at(-1)).toContain("NaN Date Job");
    expect(tgSent.at(-1)).toContain("未知时间");
    expect(tgSent.at(-1)).not.toContain("javascript:alert(1)");
    expect(tgSent.at(-1)).not.toContain("<a href=");

    await processTelegramCommand("/logs nan-job", "777", tgEnv, "https://hub.example.workers.dev", Date.now(), "private", 402);
    expect(tgSent.at(-1)).toContain("Run #808");
    expect(tgSent.at(-1)).not.toContain("http://insecure.example");
    expect(tgSent.at(-1)).not.toContain("<a href=");
  });
});
