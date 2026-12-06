import { applyAiConfigPlan, planConfigFromNaturalLanguage } from "./ai-config";
import { CATALOG_CATEGORIES, RECOMMENDED_ACTIONS } from "./catalog";
import { ConfigValidationError, loadHubConfig, loadHubState, saveHubState, validateJobId } from "./config";
import { readJsonBody, verifySecretToken } from "./crypto";
import { discoverUserWorkflows, fetchRunLogTail } from "./github";
import { handleGuideBotWebhook } from "./guide-bot";
import { removeManagedJob, replaceManagedConfig, upsertManagedJobWithResult, upsertManagedJobsBatchWithResult } from "./job-store";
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
import { findJobLogRun, handleTelegramWebhook, readManualBatchCounts, sendTelegramHtml } from "./telegram";
import type { AiConfigPlan, AppEnv, JobConfig } from "./types";
import { renderWebAppHtml } from "./ui";
import { APP_VERSION } from "./version";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

const HTML_HEADERS = {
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
  const value = body[key];
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value === "string") return { ok: true, value };
  return { ok: false, error: `Field "${key}" must be a string` };
}

function readOptionalBooleanField(
  body: Record<string, unknown>,
  key: string,
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  const value = body[key];
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value === "boolean") return { ok: true, value };
  return { ok: false, error: `Field "${key}" must be a boolean` };
}

function readOptionalStringMapField(
  body: Record<string, unknown>,
  key: string,
): { ok: true; value: Record<string, string> | undefined } | { ok: false; error: string } {
  const value = body[key];
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: `Field "${key}" must be a string map object` };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== "string") return { ok: false, error: `Field "${key}.${k}" must be a string` };
    out[k] = v;
  }
  return { ok: true, value: out };
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function explicitStatus(error: unknown): unknown {
  return error !== null && typeof error === "object" && "status" in error ? error.status : undefined;
}

function configWriteError(error: unknown): Response {
  if (!(error instanceof ConfigValidationError)) throw error;
  return Response.json({ error: error.message }, { status: 400 });
}

export default {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const isGuideMode = env.BOT_MODE?.trim().toLowerCase() === "guide";

    try {
      if (
        request.method === "GET" &&
        (url.pathname === "/" || url.pathname === "/ui" || url.pathname === "/init")
      ) {
        return new Response(renderWebAppHtml(), {
          headers: HTML_HEADERS,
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
            setupTokenFrom: status.initialized ? undefined : getSetupTokenSource(env),
          },
          { headers: NO_STORE_HEADERS },
        );
      }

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

      if (request.method === "POST" && url.pathname === "/telegram/webhook") {
        if (isGuideMode) {
          return await handleGuideBotWebhook(request, env, ctx);
        }
        return await handleTelegramWebhook(request, env, ctx);
      }

      if (url.pathname.startsWith("/api/")) {
        if (isGuideMode) {
          return Response.json({ error: "Not available in guide mode" }, { status: 403 });
        }

        // Check the static key before reading KV.
        const staticTriggerSecret = env.TRIGGER_SECRET?.trim();
        if (staticTriggerSecret) {
          if (!(await checkBearerAuth(request, staticTriggerSecret))) {
            return Response.json({ error: "Unauthorized" }, { status: 401 });
          }
        }

        // Read-only settings resolution avoids KV 429s on reads.
        const effectiveEnv = await resolveEffectiveEnv(env, { allowMigration: false });
        const routeError = (error: unknown, status: number) => Response.json({ error }, { status });
        if (!staticTriggerSecret && !(await checkBearerAuth(request, effectiveEnv.TRIGGER_SECRET))) {
          return routeError("Unauthorized", 401);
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

        const boundedInt = (raw: string | null | undefined, fallback: number, min: number, max = Infinity) => {
          const n = Number(raw || fallback);
          return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
        };
        if (request.method === "GET" && url.pathname === "/api/discover") {
          if (!effectiveEnv.GITHUB_PAT) return routeError("尚未绑定 GITHUB_PAT", 400);
          const page = boundedInt(url.searchParams.get("page"), 1, 1);
          const perPage = boundedInt(url.searchParams.get("perPage"), 15, 1, 18);
          const config = await loadHubConfig(effectiveEnv);
          const managedKeys = new Set<string>();
          for (const { repo, workflow } of config.jobs) {
            managedKeys.add(`${repo}#${workflow}`).add(`${repo.toLowerCase()}#${workflow}`);
          }
          try {
            const result = await discoverUserWorkflows({
              pat: effectiveEnv.GITHUB_PAT,
              managedKeys,
              page,
              perPage,
            });
            return Response.json({ ok: true, ...result });
          } catch (error) {
            return Response.json({ ok: false, error: errorMessage(error) }, { status: 502 });
          }
        }

        if (request.method === "POST" && url.pathname === "/api/ai/plan") {
          const bodyRes = await readJsonBody(request, { maxBytes: 64 * 1024 });
          if (!bodyRes.ok) return bodyRes.response;
          if (typeof bodyRes.data.prompt !== "string") {
            return Response.json({ error: "Missing string field `prompt`" }, { status: 400 });
          }
          if (bodyRes.data.prompt.length > 4096) {
            return Response.json({ error: "请求超过 4096 字符，请拆分操作。" }, { status: 400 });
          }
          try {
            const plan = await planConfigFromNaturalLanguage(bodyRes.data.prompt.trim(), effectiveEnv);
            return Response.json({ ok: true, plan });
          } catch (error) {
            if (explicitStatus(error) !== 400) throw error;
            return Response.json({ error: errorMessage(error) }, { status: 400 });
          }
        }

        if (request.method === "POST" && url.pathname === "/api/ai/apply") {
          const bodyRes = await readJsonBody(request, { maxBytes: 128 * 1024 });
          if (!bodyRes.ok) return bodyRes.response;
          const planRaw = bodyRes.data.plan;
          if (!planRaw || typeof planRaw !== "object" || Array.isArray(planRaw)) {
            return Response.json({ error: "Missing `plan` object" }, { status: 400 });
          }
          if (!("actions" in planRaw) || !Array.isArray(planRaw.actions)) {
            return Response.json({ error: "Missing `plan.actions` array" }, { status: 400 });
          }
          try {
            const applied = await applyAiConfigPlan(effectiveEnv, planRaw as AiConfigPlan);
            return Response.json({ ok: true, ...applied });
          } catch (error) {
            const status = explicitStatus(error);
            if (status !== 400 && status !== 409) throw error;
            return Response.json({ error: errorMessage(error) }, { status });
          }
        }

        if (request.method === "GET" && url.pathname === "/api/logs") {
          const jobId = url.searchParams.get("jobId")?.trim() || "";
          const lines = boundedInt(url.searchParams.get("lines")?.trim(), 25, 5, 60);
          const config = await loadHubConfig(effectiveEnv);
          const job = config.jobs.find(j => j.id === jobId);
          if (!job) return routeError(`Job "${jobId}" not found`, 404);
          if (!effectiveEnv.GITHUB_PAT) return routeError("尚未绑定 GITHUB_PAT", 400);
          const { run, note } = await findJobLogRun(effectiveEnv.GITHUB_PAT, config, job, await loadHubState(effectiveEnv));
          if (!run) return Response.json({ ok: true, runId: null, log: "", note });
          const log = await fetchRunLogTail({
            pat: effectiveEnv.GITHUB_PAT,
            repo: job.repo,
            runId: run.id,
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
          const bodyRes = await readJsonBody(request, { maxBytes: 32 * 1024, allowEmpty: true });
          if (!bodyRes.ok) return bodyRes.response;
          const jobIdField = readOptionalStringField(bodyRes.data, "jobId");
          if (!jobIdField.ok) return routeError(jobIdField.error, 400);
          const inputsField = readOptionalStringMapField(bodyRes.data, "inputs");
          if (!inputsField.ok) return routeError(inputsField.error, 400);

          const config = await loadHubConfig(effectiveEnv);
          const targets = config.jobs.filter(j => jobIdField.value ? j.id === jobIdField.value : j.enabled !== false);
          if (!targets.length) return routeError("No matching jobs found", 404);

          const limit = effectiveEnv.TG_BOT_TOKEN && effectiveEnv.TG_CHAT_ID ? 35 : 40;
          const dispatchTargets = targets.slice(0, limit);
          const overflow = targets.length - dispatchTargets.length;
          const options = {
            env: effectiveEnv, jobs: dispatchTargets, source: "http" as const,
            extraInputs: inputsField.value, subrequestLimit: limit,
          } satisfies Parameters<typeof triggerManualBatch>[0] & { subrequestLimit: number };
          const res = await triggerManualBatch(options);
          const counts = readManualBatchCounts(res, { total: targets.length, overflow, hasPat: !!effectiveEnv.GITHUB_PAT });
          return Response.json({ ...res, ...counts }, { status: res.ok ? 200 : 502 });
        }

        if (request.method === "POST" && url.pathname === "/api/toggle") {
          const bodyRes = await readJsonBody(request, { maxBytes: 8 * 1024 });
          if (!bodyRes.ok) return bodyRes.response;
          const jobIdField = readOptionalStringField(bodyRes.data, "jobId");
          if (!jobIdField.ok) {
            return Response.json({ error: jobIdField.error }, { status: 400 });
          }
          let targetId: string;
          try {
            targetId = validateJobId(jobIdField.value);
          } catch (error) {
            return configWriteError(error);
          }
          const config = await loadHubConfig(effectiveEnv);
          if (!config.jobs.some((j) => j.id === targetId)) {
            return Response.json({ error: "Job not found" }, { status: 404 });
          }

          const state = await loadHubState(effectiveEnv);
          const set = new Set(state.pausedJobs);
          const paused = !set.delete(targetId);
          if (paused) set.add(targetId);
          state.pausedJobs = Array.from(set);
          await saveHubState(effectiveEnv, state);
          return Response.json({ ok: true, jobId: targetId, paused });
        }

        if (request.method === "POST" && url.pathname === "/api/jobs") {
          const bodyRes = await readJsonBody(request, { maxBytes: 32 * 1024 });
          if (!bodyRes.ok) return bodyRes.response;
          try {
            const { config, jobIds } = await upsertManagedJobWithResult(
              effectiveEnv,
              bodyRes.data as unknown as JobConfig,
            );
            return Response.json({ ok: true, config, jobId: jobIds[0] });
          } catch (error) {
            return configWriteError(error);
          }
        }

        if (request.method === "POST" && url.pathname === "/api/jobs/batch") {
          const bodyRes = await readJsonBody(request, { maxBytes: 256 * 1024 });
          if (!bodyRes.ok) return bodyRes.response;
          const { jobs, mode = "discover", title, timezone } = bodyRes.data;
          if (mode !== "discover" && mode !== "restore") {
            return Response.json({ error: "mode 必须是 discover 或 restore" }, { status: 400 });
          }
          if (!Array.isArray(jobs) || (mode === "discover" && jobs.length === 0)) {
            return Response.json({ error: "请选择至少 1 个要纳管的仓库工作流" }, { status: 400 });
          }
          try {
            if (mode === "restore") {
              if (title !== undefined && typeof title !== "string") {
                return Response.json({ ok: false, error: "title must be a string" }, { status: 400 });
              }
              if (timezone !== undefined && typeof timezone !== "string") {
                return Response.json({ ok: false, error: "timezone must be a string" }, { status: 400 });
              }
              const current = await loadHubConfig(effectiveEnv).catch(err => {
                if (!(err instanceof SyntaxError || err instanceof ConfigValidationError)) throw err;
                return { title: "", timezone: effectiveEnv.DEFAULT_TIMEZONE || "Asia/Shanghai", jobs: [] };
              });
              const config = await replaceManagedConfig(effectiveEnv, {
                title: title ?? current.title,
                timezone: timezone ?? current.timezone,
                jobs: jobs as JobConfig[],
              });
              return Response.json({
                ok: true,
                importedCount: jobs.length,
                config,
                importedIds: config.jobs.map(j => j.id),
              });
            }
            const { config, jobIds } = await upsertManagedJobsBatchWithResult(
              effectiveEnv,
              jobs as JobConfig[],
              { mode: "discover" },
            );
            return Response.json({
              ok: true,
              importedCount: jobs.length,
              config,
              importedIds: jobIds,
            });
          } catch (error) {
            return configWriteError(error);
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
          let jobId: string;
          try {
            jobId = validateJobId(url.searchParams.get("jobId"));
          } catch (error) {
            return configWriteError(error);
          }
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
          let telegramSent: boolean | undefined;
          if (sendToTelegramField.value) {
            try {
              telegramSent = await sendTelegramHtml(effectiveEnv, html);
            } catch {
              telegramSent = false;
            }
          }
          return Response.json({ ok: true, html, ...(sendToTelegramField.value ? { telegramSent } : {}) });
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
