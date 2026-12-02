import { loadHubConfig } from "./config";
import { verifySecretToken } from "./crypto";
import { runScheduledTick, triggerManualBatch } from "./scheduler";
import { handleTelegramWebhook } from "./telegram";
import type { AppEnv } from "./types";

export default {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({
          ok: true,
          service: "action-cron-hub",
          version: "1.0.0",
        });
      }

      if (request.method === "POST" && url.pathname === "/telegram/webhook") {
        return await handleTelegramWebhook(request, env, ctx);
      }

      if (request.method === "POST" && url.pathname === "/api/trigger") {
        const authHeader = request.headers.get("Authorization") ?? "";
        const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const authorized = await verifySecretToken(token, env.TRIGGER_SECRET);
        if (!authorized) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }

        const body =
          request.headers.get("Content-Type")?.includes("application/json")
            ? ((await request.json()) as { jobId?: string; inputs?: Record<string, string> })
            : {};

        const config = await loadHubConfig(env);
        const targets = body.jobId
          ? config.jobs.filter((j) => j.id === body.jobId)
          : config.jobs.filter((j) => j.enabled !== false);

        if (targets.length === 0) {
          return Response.json({ error: "No matching jobs found" }, { status: 404 });
        }

        const res = await triggerManualBatch({
          env,
          jobs: targets,
          source: "http",
          extraInputs: body.inputs,
        });
        return Response.json(res, { status: res.ok ? 200 : 502 });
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
    ctx.waitUntil(
      runScheduledTick(env, controller.scheduledTime).catch((error: unknown) => {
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
