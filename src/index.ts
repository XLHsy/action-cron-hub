import { AiPlanConflictError, AiPlanValidationError, applyAiConfigPlan, planConfigFromNaturalLanguage } from "./ai-config";
import { CATALOG_CATEGORIES, RECOMMENDED_ACTIONS } from "./catalog";
import { loadHubConfig, loadHubState, saveHubState } from "./config";
import { verifySecretToken } from "./crypto";
import { discoverUserWorkflows, fetchRunLogTail, getLatestWorkflowRun } from "./github";
import { handleGuideBotWebhook } from "./guide-bot";
import { removeManagedJob, upsertManagedJob, upsertManagedJobsBatch } from "./job-store";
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
  getSetupTokenSource,
  loadDynamicSettings,
  resolveEffectiveEnv,
} from "./settings";
import { handleTelegramWebhook, sendTelegramHtml } from "./telegram";
import type { AiConfigPlan, AppEnv, JobConfig } from "./types";
import { renderWebAppHtml } from "./ui";
import { APP_VERSION } from "./version";

async function checkBearerAuth(request: Request, env: AppEnv): Promise<boolean> {
  const authHeader = request.headers.get("Authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  return verifySecretToken(token, env.TRIGGER_SECRET);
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
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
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
          return Response.json({
            ok: true,
            mode: "guide",
            initialized: true,
            hasBot: Boolean(env.TG_BOT_TOKEN),
            hasOwner: false,
            hasPat: false,
            hasEncryptionKey: false,
            needsBootstrap: false,
            awaitingOwnerClaim: false,
          });
        }
        const dyn = await loadDynamicSettings(env);
        const status = computeBootstrapStatus(env, dyn);
        return Response.json({
          ok: true,
          mode: "hub",
          ...status,
          // Tells the setup page where to find the one-time token (never the token itself).
          setupTokenFrom: status.initialized ? undefined : getSetupTokenSource(env),
        });
      }

      // Zero-CLI one-time bootstrap endpoint (requires the one-time setup token; permanently locks once initialized)
      if (request.method === "POST" && url.pathname === "/api/bootstrap") {
        if (isGuideMode) {
          return Response.json({ error: "Guide mode does not support hub bootstrap" }, { status: 400 });
        }
        const body = (await request.json()) as {
          setupToken?: string;
          githubPat?: string;
          botToken?: string;
          adminKey?: string;
        };
        const res = await bootstrapHubInstance({
          rawEnv: env,
          workerOrigin: url.origin,
          setupToken: body.setupToken,
          githubPat: body.githubPat,
          botToken: body.botToken,
          customAdminKey: body.adminKey,
        });
        return Response.json(res, {
          status: res.ok ? 200 : res.setupTokenRequired ? 401 : 400,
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
        const effectiveEnv = await resolveEffectiveEnv(env);
        if (!(await checkBearerAuth(request, effectiveEnv))) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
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
          const managedKeys = new Set(config.jobs.map((j) => `${j.repo}#${j.workflow}`));
          const result = await discoverUserWorkflows({
            pat: effectiveEnv.GITHUB_PAT,
            managedKeys,
            page,
            perPage,
          });
          return Response.json({ ok: true, ...result });
        }

        if (request.method === "POST" && url.pathname === "/api/ai/plan") {
          let body: unknown;
          try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON body" }, { status: 400 }); }
          if (!body || typeof body !== "object" || Array.isArray(body) || typeof (body as { prompt?: unknown }).prompt !== "string") {
            return Response.json({ error: "Missing string field `prompt`" }, { status: 400 });
          }
          const plan = await planConfigFromNaturalLanguage(
            (body as { prompt: string }).prompt,
            effectiveEnv,
          );
          return Response.json({ ok: true, plan });
        }

        if (request.method === "POST" && url.pathname === "/api/ai/apply") {
          let raw: unknown;
          try { raw = await request.json(); } catch { return Response.json({ error: "Invalid JSON body" }, { status: 400 }); }
          if (!raw || typeof raw !== "object" || Array.isArray(raw) || !(raw as { plan?: unknown }).plan || typeof (raw as { plan?: unknown }).plan !== "object" || Array.isArray((raw as { plan?: unknown }).plan)) {
            return Response.json({ error: "Missing `plan` object" }, { status: 400 });
          }
          const body = raw as { plan: AiConfigPlan };
          let applied: Awaited<ReturnType<typeof applyAiConfigPlan>>;
          try {
            applied = await applyAiConfigPlan(effectiveEnv, body.plan);
          } catch (err) {
            if (err instanceof AiPlanValidationError) return Response.json({ error: err.message }, { status: 400 });
            if (err instanceof AiPlanConflictError) return Response.json({ error: err.message }, { status: 409 });
            throw err;
          }
          return Response.json({ ok: true, ...applied });
        }

        if (request.method === "GET" && url.pathname === "/api/logs") {
          const jobId = url.searchParams.get("jobId")?.trim() || "";
          const lines = Math.min(Math.max(Number(url.searchParams.get("lines") || 25), 5), 60);
          const config = await loadHubConfig(effectiveEnv);
          const job = config.jobs.find((j) => j.id === jobId);
          if (!job) {
            return Response.json({ error: `Job "${jobId}" not found` }, { status: 404 });
          }
          if (!effectiveEnv.GITHUB_PAT) {
            return Response.json({ error: "Missing GITHUB_PAT secret" }, { status: 500 });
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
          const body =
            request.headers.get("Content-Type")?.includes("application/json")
              ? ((await request.json()) as { jobId?: string; inputs?: Record<string, string> })
              : {};

          const config = await loadHubConfig(effectiveEnv);
          const targets = body.jobId
            ? config.jobs.filter((j) => j.id === body.jobId)
            : config.jobs.filter((j) => j.enabled !== false);

          if (targets.length === 0) {
            return Response.json({ error: "No matching jobs found" }, { status: 404 });
          }

          const res = await triggerManualBatch({
            env: effectiveEnv,
            jobs: targets,
            source: "http",
            extraInputs: body.inputs,
          });
          return Response.json(res, { status: res.ok ? 200 : 502 });
        }

        if (request.method === "POST" && url.pathname === "/api/toggle") {
          const body = (await request.json()) as { jobId?: string };
          const targetId = body.jobId?.trim() || "";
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
          const job = (await request.json()) as JobConfig;
          try {
            const nextConfig = await upsertManagedJob(effectiveEnv, job);
            return Response.json({ ok: true, config: nextConfig });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 400 },
            );
          }
        }

        if (request.method === "POST" && url.pathname === "/api/jobs/batch") {
          const body = (await request.json()) as { jobs?: JobConfig[] };
          if (!Array.isArray(body.jobs) || body.jobs.length === 0) {
            return Response.json({ error: "请选择至少 1 个要纳管的仓库工作流" }, { status: 400 });
          }
          try {
            const nextConfig = await upsertManagedJobsBatch(effectiveEnv, body.jobs);
            return Response.json({
              ok: true,
              importedCount: body.jobs.length,
              config: nextConfig,
            });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 400 },
            );
          }
        }

        if (request.method === "POST" && url.pathname === "/api/settings/telegram") {
          const body = (await request.json()) as { botToken?: string };
          const res = await bindOrRotateTelegramBot({
            rawEnv: env,
            effectiveEnv,
            workerOrigin: url.origin,
            botToken: body.botToken || "",
          });
          return Response.json(res, { status: res.ok ? 200 : 400 });
        }

        if (request.method === "POST" && url.pathname === "/api/settings/pat") {
          const body = (await request.json()) as { githubPat?: string };
          const res = await bindOrRotateGitHubPat({
            rawEnv: env,
            effectiveEnv,
            githubPat: body.githubPat || "",
          });
          return Response.json(res, { status: res.ok ? 200 : 400 });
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
          const body =
            request.headers.get("Content-Type")?.includes("application/json")
              ? ((await request.json()) as { sendToTelegram?: boolean; force?: boolean })
              : {};
          const html = await generateLiveDigestHtml(
            effectiveEnv,
            Date.now(),
            Boolean(body.force),
          );
          if (body.sendToTelegram) {
            await sendTelegramHtml(effectiveEnv, html);
          }
          return Response.json({ ok: true, html });
        }

        if (request.method === "POST" && url.pathname === "/api/keepalive") {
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
      resolveEffectiveEnv(env)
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
