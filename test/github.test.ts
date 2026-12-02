import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureWorkflowActive,
  extractCleanActionLog,
  fetchRunLogTail,
  readResponseTailText,
} from "../src/github";

describe("GitHub Actions Client & Log Streaming", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("cleans GitHub Actions runner timestamps, groups, ANSI codes, and post-job noise", () => {
    const raw = [
      "\uFEFF2026-12-02T00:31:01.0000000Z Current runner version: '2.321.0'",
      "2026-12-02T00:31:05.1234567Z ##[group]Run python -u checkin.py",
      "2026-12-02T00:31:05.1240000Z env:",
      "2026-12-02T00:31:05.1250000Z   SECRET_MASK: ***",
      "2026-12-02T00:31:05.1260000Z ##[endgroup]",
      "2026-12-02T00:31:06.0000000Z ==========================================",
      "2026-12-02T00:31:07.5000000Z \x1b[32m✅ 签到成功：获得 +30 积分\x1b[0m",
      "2026-12-02T00:31:08.0000000Z 当前总积分：1280",
      "2026-12-02T00:31:08.2000000Z 未配置 TG_BOT_TOKEN 或 TG_CHAT_ID，跳过通知",
      "2026-12-02T00:31:09.0000000Z Post job cleanup.",
      "2026-12-02T00:31:09.5000000Z Cleaning up orphan processes",
    ].join("\n");

    const digestSummary = extractCleanActionLog(raw, { maxLines: 5, forDigest: true });
    expect(digestSummary).toBe("✅ 签到成功：获得 +30 积分\n当前总积分：1280");
  });

  it("streams response tail within maxBytes budget without buffering entire stream", async () => {
    const encoder = new TextEncoder();
    const chunks = Array.from({ length: 20 }, (_, idx) =>
      encoder.encode(`line-${String(idx).padStart(2, "0")}-payload-data\n`),
    );

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        controller.close();
      },
    });

    const resp = new Response(stream);
    const result = await readResponseTailText(resp, 80);
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("line-19-payload-data");
    expect(result.text).not.toContain("line-00-payload-data");
  });

  it("strips Authorization header when following GitHub 302 redirect to Azure Blob SAS URL", async () => {
    const seenRequests: Array<{ url: string; authHeader: string | null; redirect?: string }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        authHeader: headers.get("Authorization"),
        redirect: init?.redirect,
      });

      if (url.endsWith("/runs/999/jobs?per_page=10")) {
        return Response.json({
          jobs: [{ id: 555, name: "checkin", status: "completed", conclusion: "success" }],
        });
      }

      if (url.endsWith("/actions/jobs/555/logs")) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: "https://pipelinesghubeus.blob.core.windows.net/logs/555?sig=sas_token",
          },
        });
      }

      if (url.startsWith("https://pipelinesghubeus.blob.core.windows.net/")) {
        if (headers.get("Authorization")) {
          return new Response("Server failed to authenticate the request", { status: 401 });
        }
        return new Response(
          "2026-12-02T00:31:00.000Z 🎉 任务完成 +10 金币\n2026-12-02T00:31:01.000Z Post job cleanup.\n",
          { status: 200 },
        );
      }

      return new Response("Not Found", { status: 404 });
    });

    const tail = await fetchRunLogTail({
      pat: "github_pat_secret_123",
      repo: "octocat/demo-repo",
      runId: 999,
      maxLines: 10,
      forDigest: true,
    });

    expect(tail).toBe("🎉 任务完成 +10 金币");
    const ghLogCall = seenRequests.find((r) => r.url.endsWith("/actions/jobs/555/logs"));
    const azureCall = seenRequests.find((r) => r.url.includes("blob.core.windows.net"));

    expect(ghLogCall?.redirect).toBe("manual");
    expect(ghLogCall?.authHeader).toBe("Bearer github_pat_secret_123");
    expect(azureCall?.authHeader).toBeNull();
  });

  it("re-enables workflows disabled due to 60-day inactivity", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ method, url });

      if (method === "GET") {
        return Response.json({
          id: 12,
          name: "Daily Task",
          path: ".github/workflows/daily.yml",
          state: "disabled_inactivity",
        });
      }
      return new Response(null, { status: 204 });
    });

    const res = await ensureWorkflowActive({
      pat: "github_pat_test",
      repo: "octocat/forked-checkin",
      workflow: "daily.yml",
    });

    expect(res.reEnabled).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.method).toBe("PUT");
    expect(calls[1]?.url).toContain("/enable");
  });
});
