import { AiPlanConflictError, AiPlanValidationError, applyAiConfigPlan, planConfigFromNaturalLanguage } from "./ai-config";
import { CATALOG_CATEGORIES, RECOMMENDED_ACTIONS } from "./catalog";
import { loadHubConfig, loadHubState, saveHubState } from "./config";
import { readJsonBody, verifySecretToken } from "./crypto";
import { discoverUserWorkflows, fetchRunLogTail, getLatestWorkflowRun, getRunAttempt } from "./github";
import { handleGuideBotWebhook } from "./guide-bot";
import { removeManagedJob, upsertManagedJobs } from "./job-store";
import {
  generateLiveDigestHtml,
  runKeepAliveSweep,
  runScheduledTick,
  syncActiveBatchesNow,
  triggerManualBatch,
} from "./scheduler";
import {
  bindOrRotateGitHubPat,
  bindOrRotateTelegramBot,
  bootstrapHubInstance,
  computeBootstrapStatus,
  ensureBootstrapSetupTokenIssued,
  getSetupTokenSource,
  loadDynamicSettingsRaw,
  resolveEffectiveEnv,
} from "./settings";
import { handleTelegramWebhook, sendTelegramHtml } from "./telegram";
import type { AiConfigPlan, AppEnv, JobConfigInput } from "./types";
import { renderWebAppHtml } from "./ui";
import { APP_VERSION } from "./version";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

const HTML_SECURITY_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

async function checkBearerAuth(request: Request, expectedSecret: string | undefined): Promise<boolean> {
  const authHeader = request.headers.get("Authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  return verifySecretToken(token, expectedSecret);
}

function readOptionalStringField(
  body: Record<string, unknown>,
  key: string,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  const val = body[key];
  if (val === undefined) return { ok: true, value: undefined };
  if (typeof val !== "string") {
    return { ok: false, error: `Field "${key}" must be a string` };
  }
  return { ok: true, value: val };
}

function readOptionalBooleanField(
  body: Record<string, unknown>,
  key: string,
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  const val = body[key];
  if (val === undefined) return { ok: true, value: undefined };
  if (typeof val !== "boolean") {
    return { ok: false, error: `Field "${key}" must be a boolean` };
  }
  return { ok: true, value: val };
}

function readOptionalStringMapField(
  body: Record<string, unknown>,
  key: string,
): { ok: true; value: Record<string, string> | undefined } | { ok: false; error: string } {
  const val = body[key];
  if (val === undefined) return { ok: true, value: undefined };
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    return { ok: false, error: `Field "${key}" must be a string map object` };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (typeof v !== "string") {
      return { ok: false, error: `Field "${key}.${k}" must be a string` };
    }
    out[k] = v;
  }
  return { ok: true, value: out };
}

export default {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const isGuideMode = env.BOT_MODE?.trim().toLowerCase() === "guide";

    try {
      // 1. Visual Web Console & Zero-CLI Bootstrap Page
      if (
        request.method === "GET" &&
        (url.pathname === "/" || url.pathname === "/ui" || url.pathname === "/init")
      ) {
        return new Response(renderWebAppHtml(), {
          headers: HTML_SECURITY_HEADERS,
        });
      }

      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({
          ok: true,
          service: "action-cron-hub",
          version: APP_VERSION,
          mode: isGuideMode ? "guide" : "hub",
        });
      }

      if (request.method === "GET" && url.pathname === "/api/catalog") {
        return Response.json({
          categories: CATALOG_CATEGORIES,
          items: RECOMMENDED_ACTIONS,
        });
      }

      // Public non-sensitive bootstrap status (enables zero-CLI setup wizard & Guide Bot health probe)
      if (request.method === "GET" && url.pathname === "/api/bootstrap/status") {
        if (isGuideMode) {
          return Response.json(
            {
              ok: true,
              mode: "guide",
              initialized: true,
              hasBot: Boolean(env.TG_BOT_TOKEN),
              hasOwner: false,
              hasPat: false,
              hasEncryptionKey: false,
              hasStaticTriggerSecret: false,
              needsBootstrap: false,
              awaitingOwnerClaim: false,
            },
            { headers: NO_STORE_HEADERS },
          );
        }
        const rawDyn = await loadDynamicSettingsRaw(env);
        await ensureBootstrapSetupTokenIssued(env, rawDyn);
        const status = computeBootstrapStatus(env, rawDyn);
        return Response.json(
          {
            ok: true,
            mode: "hub",
            ...status,
            // Tells the setup page where to find the one-time token (never the token itself).
            setupTokenFrom: status.initialized ? undefined : getSetupTokenSource(env),
          },
          { headers: NO_STORE_HEADERS },
        );
      }

      // Zero-CLI one-time bootstrap endpoint (requires the one-time setup token; permanently locks once initialized)
      if (request.method === "POST" && url.pathname === "/api/bootstrap") {
        if (isGuideMode) {
          return Response.json(
            { error: "Guide mode does not support hub bootstrap" },
            { status: 400, headers: NO_STORE_HEADERS },
          );
        }
        const bodyRes = await readJsonBody(request, {
          maxBytes: 16 * 1024,
          headers: NO_STORE_HEADERS,
        });
        if (!bodyRes.ok) {
          return bodyRes.response;
        }
        const setupTokenField = readOptionalStringField(bodyRes.data, "setupToken");
        const githubPatField = readOptionalStringField(bodyRes.data, "githubPat");
        const botTokenField = readOptionalStringField(bodyRes.data, "botToken");
        const adminKeyField = readOptionalStringField(bodyRes.data, "adminKey");
        const confirmBotReplaceField = readOptionalBooleanField(bodyRes.data, "confirmBotReplace");
        for (const f of [
          setupTokenField,
          githubPatField,
          botTokenField,
          adminKeyField,
          confirmBotReplaceField,
        ]) {
          if (!f.ok) {
            return Response.json({ error: f.error }, { status: 400, headers: NO_STORE_HEADERS });
          }
        }
        const res = await bootstrapHubInstance({
          rawEnv: env,
          workerOrigin: url.origin,
          setupToken: setupTokenField.ok ? setupTokenField.value : undefined,
          githubPat: githubPatField.ok ? githubPatField.value : undefined,
          botToken: botTokenField.ok ? botTokenField.value : undefined,
          customAdminKey: adminKeyField.ok ? adminKeyField.value : undefined,
          confirmBotReplace: confirmBotReplaceField.ok ? confirmBotReplaceField.value : undefined,
        });
        return Response.json(res, {
          status: res.ok ? 200 : res.setupTokenRequired ? 401 : 400,
          headers: NO_STORE_HEADERS,
        });
      }

      // 2. Telegram Bot Interactive Webhook (Guide Bot mode vs Personal Hub mode)
      if (request.method === "POST" && url.pathname === "/telegram/webhook") {
        if (isGuideMode) {
          return await handleGuideBotWebhook(request, env, ctx);
        }
        return await handleTelegramWebhook(request, env, ctx);
      }

      // 3. Authenticated Management APIs (`/api/*`)
      if (url.pathname.startsWith("/api/")) {
        if (isGuideMode) {
          return Response.json({ error: "Not available in guide mode" }, { status: 403 });
        }

        // Fast-reject unauthorized calls before KV reads when static TRIGGER_SECRET is configured.
        const staticTriggerSecret = env.TRIGGER_SECRET?.trim();
        if (staticTriggerSecret) {
          if (!(await checkBearerAuth(request, staticTriggerSecret))) {
            return Response.json({ error: "Unauthorized" }, { status: 401 });
          }
        }

        // Keep read/auth resolution write-free (`allowMigration: false`) to prevent KV 429 on reads.
        const effectiveEnv = await resolveEffectiveEnv(env, { allowMigration: false });
        if (!staticTriggerSecret) {
          if (!(await checkBearerAuth(request, effectiveEnv.TRIGGER_SECRET))) {
            return Response.json({ error: "Unauthorized" }, { status: 401 });
          }
        }

        if (request.method === "GET" && url.pathname === "/api/dashboard") {
          if (url.searchParams.get("sync") === "1") {
            await syncActiveBatchesNow(effectiveEnv);
          }
          const [config, state] = await Promise.all([
            loadHubConfig(effectiveEnv),
            loadHubState(effectiveEnv),
          ]);
          return Response.json({ ok: true, config, state });
        }

        if (request.method === "GET" && url.pathname === "/api/discover") {
          if (!effectiveEnv.GITHUB_PAT) {
            return Response.json({ error: "尚未绑定 GITHUB_PAT" }, { status: 400 });
          }
          const rawPage = Number(url.searchParams.get("page") || "1");
          const rawPerPage = Number(url.searchParams.get("perPage") || "15");
          const page = Number.isFinite(rawPage) ? Math.max(1, Math.floor(rawPage)) : 1;
          const perPage = Number.isFinite(rawPerPage)
            ? Math.min(Math.max(Math.floor(rawPerPage), 1), 18)
            : 15;
          const config = await loadHubConfig(effectiveEnv);
          const managedKeys = new Set<string>();
          for (const j of config.jobs) {
            managedKeys.add(`${j.repo}#${j.workflow}`);
            managedKeys.add(`${j.repo.toLowerCase()}#${j.workflow}`);
          }
          const result = await discoverUserWorkflows({
            pat: effectiveEnv.GITHUB_PAT,
            managedKeys,
            page,
            perPage,
          });
          return Response.json({ ok: true, ...result });
        }

        if (request.method === "POST" && url.pathname === "/api/ai/plan") {
          const bodyRes = await readJsonBody(request, { maxBytes: 64 * 1024 });
          if (!bodyRes.ok) return bodyRes.response;
          if (typeof bodyRes.data.prompt !== "string") {
            return Response.json({ error: "Missing string field `prompt`" }, { status: 400 });
          }
          const plan = await planConfigFromNaturalLanguage(
            bodyRes.data.prompt,
            effectiveEnv,
          );
          return Response.json({ ok: true, plan });
        }

        if (request.method === "POST" && url.pathname === "/api/ai/apply") {
          const bodyRes = await readJsonBody(request, { maxBytes: 128 * 1024 });
          if (!bodyRes.ok) return bodyRes.response;
          const planRaw = bodyRes.data.plan;
          if (!planRaw || typeof planRaw !== "object" || Array.isArray(planRaw)) {
            return Response.json({ error: "Missing `plan` object" }, { status: 400 });
          }
          let applied: Awaited<ReturnType<typeof applyAiConfigPlan>>;
          try {
            applied = await applyAiConfigPlan(effectiveEnv, planRaw as AiConfigPlan);
          } catch (err) {
            if (err instanceof AiPlanValidationError) return Response.json({ error: err.message }, { status: 400 });
            if (err instanceof AiPlanConflictError) return Response.json({ error: err.message }, { status: 409 });
            throw err;
          }
          return Response.json({ ok: true, ...applied });
        }

        if (request.method === "GET" && url.pathname === "/api/logs") {
          const jobId = url.searchParams.get("jobId")?.trim() || "";
          const rawLinesParam = url.searchParams.get("lines");
          const parsedLines =
            rawLinesParam !== null && rawLinesParam.trim() !== ""
              ? Number(rawLinesParam)
              : 25;
          const lines = Number.isFinite(parsedLines)
            ? Math.min(Math.max(Math.floor(parsedLines), 5), 60)
            : 25;
          const config = await loadHubConfig(effectiveEnv);
          const job = config.jobs.find((j) => j.id === jobId);
          if (!job) {
            return Response.json({ error: `Job "${jobId}" not found` }, { status: 404 });
          }
          if (!effectiveEnv.GITHUB_PAT) {
            return Response.json({ error: "尚未绑定 GITHUB_PAT" }, { status: 400 });
          }
          const run = await getLatestWorkflowRun({
            pat: effectiveEnv.GITHUB_PAT,
            repo: job.repo,
            workflow: job.workflow,
          });
          if (!run) {
            return Response.json({ ok: true, runId: null, log: "" });
          }
          const log = await fetchRunLogTail({
            pat: effectiveEnv.GITHUB_PAT,
            repo: job.repo,
            runId: run.id,
            runAttempt: getRunAttempt(run),
            maxLines: lines,
            forDigest: false,
          });
          return Response.json({
            ok: true,
            runId: run.id,
            htmlUrl: run.html_url,
            status: run.status,
            conclusion: run.conclusion,
            log,
          });
        }

        if (request.method === "POST" && url.pathname === "/api/trigger") {
          const bodyRes = await readJsonBody(request, {
            maxBytes: 32 * 1024,
            allowEmpty: true,
          });
          if (!bodyRes.ok) return bodyRes.response;

          const jobIdField = readOptionalStringField(bodyRes.data, "jobId");
          if (!jobIdField.ok) {
            return Response.json({ error: jobIdField.error }, { status: 400 });
          }
          const inputsField = readOptionalStringMapField(bodyRes.data, "inputs");
          if (!inputsField.ok) {
            return Response.json({ error: inputsField.error }, { status: 400 });
          }

          const config = await loadHubConfig(effectiveEnv);
          const targets = jobIdField.value
            ? config.jobs.filter((j) => j.id === jobIdField.value)
            : config.jobs.filter((j) => j.enabled !== false);

          if (targets.length === 0) {
            return Response.json({ error: "No matching jobs found" }, { status: 404 });
          }

          const res = await triggerManualBatch({
            env: effectiveEnv,
            jobs: targets,
            source: "http",
            extraInputs: inputsField.value,
          });
          return Response.json(res, { status: res.ok ? 200 : 502 });
        }

        if (request.method === "POST" && url.pathname === "/api/toggle") {
          const bodyRes = await readJsonBody(request, { maxBytes: 8 * 1024 });
          if (!bodyRes.ok) return bodyRes.response;
          const jobIdField = readOptionalStringField(bodyRes.data, "jobId");
          if (!jobIdField.ok) {
            return Response.json({ error: jobIdField.error }, { status: 400 });
          }
          const targetId = jobIdField.value?.trim() || "";
          const config = await loadHubConfig(effectiveEnv);
          if (!config.jobs.some((j) => j.id === targetId)) {
            return Response.json({ error: "Job not found" }, { status: 404 });
          }

          const state = await loadHubState(effectiveEnv);
          const set = new Set(state.pausedJobs);
          let paused = false;
          if (set.has(targetId)) {
            set.delete(targetId);
            paused = false;
          } else {
            set.add(targetId);
            paused = true;
          }
          state.pausedJobs = Array.from(set);
          await saveHubState(effectiveEnv, state);
          return Response.json({ ok: true, jobId: targetId, paused });
        }

        if (request.method === "POST" && url.pathname === "/api/jobs") {
          const bodyRes = await readJsonBody(request, { maxBytes: 32 * 1024 });
          if (!bodyRes.ok) return bodyRes.response;
          const targetIdField = readOptionalStringField(bodyRes.data, "targetId");
          if (!targetIdField.ok) {
            return Response.json({ error: targetIdField.error }, { status: 400 });
          }
          try {
            const result = await upsertManagedJobs(
              effectiveEnv,
              [bodyRes.data as unknown as JobConfigInput],
              targetIdField.value ? { targetId: targetIdField.value } : undefined,
            );
            return Response.json({ ok: true, jobId: result.finalId, config: result.config });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 400 },
            );
          }
        }

        if (request.method === "POST" && url.pathname === "/api/jobs/batch") {
          const bodyRes = await readJsonBody(request, { maxBytes: 256 * 1024 });
          if (!bodyRes.ok) return bodyRes.response;
          const jobs = bodyRes.data.jobs;
          if (!Array.isArray(jobs) || jobs.length === 0) {
            return Response.json({ error: "请选择至少 1 个要纳管的仓库工作流" }, { status: 400 });
          }
          try {
            const result = await upsertManagedJobs(
              effectiveEnv,
              jobs as JobConfigInput[],
            );
            return Response.json({
              ok: true,
              importedCount: result.writtenCount,
              writtenCount: result.writtenCount,
              assignedIds: result.assignedIds,
              config: result.config,
            });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 400 },
            );
          }
        }

        if (request.method === "POST" && url.pathname === "/api/settings/telegram") {
          const bodyRes = await readJsonBody(request, {
            maxBytes: 8 * 1024,
            headers: NO_STORE_HEADERS,
          });
          if (!bodyRes.ok) return bodyRes.response;
          const botTokenField = readOptionalStringField(bodyRes.data, "botToken");
          if (!botTokenField.ok) {
            return Response.json(
              { error: botTokenField.error },
              { status: 400, headers: NO_STORE_HEADERS },
            );
          }
          const confirmBotReplaceField = readOptionalBooleanField(bodyRes.data, "confirmBotReplace");
          if (!confirmBotReplaceField.ok) {
            return Response.json(
              { error: confirmBotReplaceField.error },
              { status: 400, headers: NO_STORE_HEADERS },
            );
          }
          const res = await bindOrRotateTelegramBot({
            rawEnv: env,
            effectiveEnv,
            workerOrigin: url.origin,
            botToken: botTokenField.value || "",
            confirmBotReplace: confirmBotReplaceField.value,
          });
          return Response.json(res, {
            status: res.ok ? 200 : 400,
            headers: NO_STORE_HEADERS,
          });
        }

        if (request.method === "POST" && url.pathname === "/api/settings/pat") {
          const bodyRes = await readJsonBody(request, {
            maxBytes: 8 * 1024,
            headers: NO_STORE_HEADERS,
          });
          if (!bodyRes.ok) return bodyRes.response;
          const githubPatField = readOptionalStringField(bodyRes.data, "githubPat");
          if (!githubPatField.ok) {
            return Response.json(
              { error: githubPatField.error },
              { status: 400, headers: NO_STORE_HEADERS },
            );
          }
          const res = await bindOrRotateGitHubPat({
            rawEnv: env,
            effectiveEnv,
            githubPat: githubPatField.value || "",
          });
          return Response.json(res, {
            status: res.ok ? 200 : 400,
            headers: NO_STORE_HEADERS,
          });
        }

        if (request.method === "DELETE" && url.pathname === "/api/jobs") {
          const jobId = url.searchParams.get("jobId")?.trim() || "";
          const res = await removeManagedJob(effectiveEnv, jobId);
          if (!res.removed) {
            return Response.json({ error: "Job not found" }, { status: 404 });
          }
          return Response.json({ ok: true, config: res.config });
        }

        if (request.method === "POST" && url.pathname === "/api/digest") {
          const bodyRes = await readJsonBody(request, {
            maxBytes: 8 * 1024,
            allowEmpty: true,
          });
          if (!bodyRes.ok) return bodyRes.response;
          const sendToTelegramField = readOptionalBooleanField(bodyRes.data, "sendToTelegram");
          if (!sendToTelegramField.ok) {
            return Response.json({ error: sendToTelegramField.error }, { status: 400 });
          }
          const forceField = readOptionalBooleanField(bodyRes.data, "force");
          if (!forceField.ok) {
            return Response.json({ error: forceField.error }, { status: 400 });
          }
          const html = await generateLiveDigestHtml(
            effectiveEnv,
            Date.now(),
            Boolean(forceField.value),
          );
          if (sendToTelegramField.value) {
            await sendTelegramHtml(effectiveEnv, html);
          }
          return Response.json({ ok: true, html });
        }

        if (request.method === "POST" && url.pathname === "/api/keepalive") {
          const bodyRes = await readJsonBody(request, {
            maxBytes: 8 * 1024,
            allowEmpty: true,
          });
          if (!bodyRes.ok) return bodyRes.response;
          const config = await loadHubConfig(effectiveEnv);
          const sweep = await runKeepAliveSweep(effectiveEnv, config);
          return Response.json({ ok: true, ...sweep });
        }
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      console.error(
        JSON.stringify({
          event: "unhandled_fetch_error",
          path: url.pathname,
          error: message,
        }),
      );
      return Response.json({ error: "Internal server error" }, { status: 500 });
    }
  },

  async scheduled(
    controller: ScheduledController,
    env: AppEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    if (env.BOT_MODE?.trim().toLowerCase() === "guide") {
      return;
    }
    ctx.waitUntil(
      resolveEffectiveEnv(env, { allowMigration: false })
        .then((effectiveEnv) => runScheduledTick(effectiveEnv, controller.scheduledTime))
        .catch((error: unknown) => {
          console.error(
            JSON.stringify({
              event: "unhandled_scheduled_error",
              cron: controller.cron,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }),
    );
  },
} satisfies ExportedHandler<AppEnv>;
