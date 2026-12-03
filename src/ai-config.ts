import { RECOMMENDED_ACTIONS } from "./catalog";
import {
  DYNAMIC_JOBS_KV_KEY,
  loadHubConfig,
  loadHubState,
  normalizeAndValidateConfig,
  saveHubState,
} from "./config";
import { parseCronExpression } from "./cron";
import { parseRepoSlug } from "./github";
import type { AiConfigAction, AiConfigPlan, AppEnv, HubConfig, JobConfig } from "./types";

const CN_WEEKDAY_MAP: Record<string, string> = {
  一: "1",
  二: "2",
  三: "3",
  四: "4",
  五: "5",
  六: "6",
  日: "0",
  天: "0",
};

/**
 * Extracts a 5-field cron expression from natural Chinese/English phrasing.
 * Examples:
 * - "每天早上8点半" -> "30 8 * * *"
 * - "每周一到周五晚上9点15" -> "15 21 * * 1-5"
 * - "每30分钟" -> "*\/30 * * * *"
 */
export function parseNaturalTimeToCron(text: string): string | null {
  const rawCronMatch = /\b((?:\*\/\d+|\d+(?:-\d+)?|\*)\s+(?:\*\/\d+|\d+(?:-\d+)?|\*)\s+(?:\*|\d+)\s+(?:\*|\d+)\s+(?:\*|[0-7a-zA-Z,-]+))\b/.exec(
    text,
  );
  if (rawCronMatch?.[1]) {
    try {
      parseCronExpression(rawCronMatch[1]);
      return rawCronMatch[1];
    } catch {
      // Fall through to natural language rules
    }
  }

  const everyMin = /每\s*(\d{1,2})\s*分钟/.exec(text);
  if (everyMin?.[1]) {
    const step = Number(everyMin[1]);
    if (step >= 1 && step <= 59) return `*/${step} * * * *`;
  }

  const everyHour = /每\s*(\d{1,2})\s*(?:个)?小时/.exec(text);
  if (everyHour?.[1]) {
    const step = Number(everyHour[1]);
    if (step >= 1 && step <= 23) return `0 */${step} * * *`;
  }

  let dow = "*";
  if (/工作日|周一[到至-]周五/.test(text)) {
    dow = "1-5";
  } else if (/周末|周六(?:和|、|及)?周[日天]/.test(text)) {
    dow = "0,6";
  } else {
    const singleDow = /每周([一二三四五六日天])/.exec(text);
    if (singleDow?.[1] && CN_WEEKDAY_MAP[singleDow[1]]) {
      dow = CN_WEEKDAY_MAP[singleDow[1]]!;
    }
  }

  const isPm = /(?:下午|晚上|每晚|傍晚|夜里|夜间|\bpm\b)/i.test(text);
  const isMidnight = /凌晨/.test(text);

  let hour: number | null = null;
  let minute = 0;

  const colonMatch = /(\d{1,2})\s*[:：]\s*(\d{1,2})/.exec(text);
  if (colonMatch?.[1] && colonMatch[2]) {
    hour = Number(colonMatch[1]);
    minute = Number(colonMatch[2]);
  } else {
    const cnTime = /(\d{1,2})\s*[点时](?:\s*(半|一刻|三刻|(\d{1,2})\s*分?))?/.exec(text);
    if (cnTime?.[1]) {
      hour = Number(cnTime[1]);
      if (cnTime[2] === "半") minute = 30;
      else if (cnTime[2] === "一刻") minute = 15;
      else if (cnTime[2] === "三刻") minute = 45;
      else if (cnTime[3]) minute = Number(cnTime[3]);
    }
  }

  if (hour === null || hour > 23 || minute > 59) {
    return null;
  }

  if (isPm && hour < 12) {
    hour += 12;
  } else if (isMidnight && hour === 12) {
    hour = 0;
  }

  const candidate = `${minute} ${hour} * * ${dow}`;
  parseCronExpression(candidate);
  return candidate;
}

function matchExistingJobs(prompt: string, jobs: JobConfig[]): JobConfig[] {
  const lower = prompt.toLowerCase();
  if (/(?:全部|所有)(?:任务|仓库)?/.test(prompt)) {
    return jobs;
  }
  return jobs.filter(
    (j) =>
      lower.includes(j.id.toLowerCase()) ||
      lower.includes(j.name.toLowerCase()) ||
      (j.name.length >= 2 && prompt.includes(j.name.slice(0, 2))),
  );
}

export function planWithBuiltinNlp(prompt: string, config: HubConfig): AiConfigPlan {
  const nowMs = Date.now();
  const actions: AiConfigAction[] = [];
  const cron = parseNaturalTimeToCron(prompt);

  // 1. Check if adding a brand-new `owner/repo`
  const repoMatch = /\b([\w.-]+\/[\w.-]+)\b/.exec(prompt);
  if (repoMatch?.[1] && !prompt.startsWith("http")) {
    const repoSlug = repoMatch[1];
    try {
      const { name: repoBase } = parseRepoSlug(repoSlug);
      const wfMatch = /\b([\w.-]+\.ya?ml)\b/i.exec(prompt);
      const workflow = wfMatch?.[1] || "daily.yml";
      const nameMatch = /(?:名字叫|名字是|名称为|名称是|名为|叫)\s*[「"“]?([^\s，,。！!"”」]{2,20})/.exec(
        prompt,
      );
      const cleanId = repoBase
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 24) || "custom-job";

      const job: JobConfig = {
        id: cleanId,
        name: nameMatch?.[1] || repoBase,
        repo: repoSlug,
        workflow,
        cron: cron || "30 8 * * *",
        keepAlive: true,
        maxRetries: 1,
      };

      actions.push({ type: "upsert_job", job });
      return {
        engine: "builtin-nlp",
        summary: `新增纳管仓库 ${repoSlug}（${workflow}），定时 ${job.cron}`,
        actions,
        createdAtMs: nowMs,
      };
    } catch {
      // Ignore false-positive slash tokens
    }
  }

  const matchedJobs = matchExistingJobs(prompt, config.jobs);

  // 2. Pause / Resume / Remove intents
  if (matchedJobs.length > 0 && /(?:暂停|停用|停掉|先停|关闭|\bpause\b)/i.test(prompt) && !cron) {
    for (const j of matchedJobs) {
      actions.push({ type: "pause_job", jobId: j.id, jobName: j.name });
    }
    return {
      engine: "builtin-nlp",
      summary: `暂停 ${matchedJobs.map((j) => j.name).join("、")} 的定时调度`,
      actions,
      createdAtMs: nowMs,
    };
  }

  if (matchedJobs.length > 0 && /(?:恢复|启用|开启|重开|\bresume\b)/i.test(prompt) && !cron) {
    for (const j of matchedJobs) {
      actions.push({ type: "resume_job", jobId: j.id, jobName: j.name });
    }
    return {
      engine: "builtin-nlp",
      summary: `恢复 ${matchedJobs.map((j) => j.name).join("、")} 的定时调度`,
      actions,
      createdAtMs: nowMs,
    };
  }

  if (matchedJobs.length > 0 && /(?:删除|移除|取消纳管|\bremove\b)/i.test(prompt)) {
    for (const j of matchedJobs) {
      actions.push({ type: "remove_job", jobId: j.id, jobName: j.name });
    }
    return {
      engine: "builtin-nlp",
      summary: `从管家移除任务：${matchedJobs.map((j) => j.name).join("、")}`,
      actions,
      createdAtMs: nowMs,
    };
  }

  // 3. Modify schedule (supports combined intents like "把小米改到9点半并暂停OPPO"!)
  if (cron && matchedJobs.length > 0) {
    for (const j of matchedJobs) {
      actions.push({
        type: "update_cron",
        jobId: j.id,
        jobName: j.name,
        oldCron: j.cron,
        newCron: cron,
      });
    }
    return {
      engine: "builtin-nlp",
      summary: `将 ${matchedJobs.map((j) => j.name).join("、")} 定时修改为 ${cron}`,
      actions,
      createdAtMs: nowMs,
    };
  }

  // 4. Check-in platform recommendation Q&A
  const recHit = RECOMMENDED_ACTIONS.find((item) => {
    const kw = (item.name + " " + item.upstreamRepo + " " + item.description).toLowerCase();
    return prompt
      .toLowerCase()
      .split(/[\s,，。？?！!]+/)
      .some((tok) => tok.length >= 2 && kw.includes(tok));
  });

  if (recHit) {
    return {
      engine: "builtin-nlp",
      summary: `为你匹配到精选方案：${recHit.name}`,
      actions: [],
      adviceHtml: [
        `💡 推荐接入精选项目：<b>${recHit.icon} ${recHit.name}</b> (${recHit.stars})`,
        `📦 上游仓库：<a href="${recHit.repoUrl}">${recHit.upstreamRepo}</a>`,
        `🔑 所需 Secret：<code>${recHit.secretsNeeded.join(", ")}</code>`,
        `🧭 步骤：${recHit.setupTip}`,
        `Fork 后直接对我说：<code>把 你的用户名/${recHit.upstreamRepo.split("/")[1]} 的 ${recHit.suggestedWorkflow} 加进来每天早上8点半跑</code> 即可自动纳管！`,
      ].join("\n"),
      createdAtMs: nowMs,
    };
  }

  return {
    engine: "builtin-nlp",
    summary: "未能从这句话中识别出具体任务或时间",
    actions: [],
    adviceHtml: [
      `🤖 <b>你可以这样直接跟我说自然语言：</b>`,
      `• <i>「把小米商城改到每天早上 9 点 15」</i>`,
      `• <i>「暂停海底捞和滴滴」</i> / <i>「恢复海底捞」</i>`,
      `• <i>「把 user/my-checkin 的 daily.yml 加进来，每晚 10 点半跑，名字叫网盘签到」</i>`,
      `• <i>「我想配一个米游社 / 夸克网盘签到怎么弄？」</i>`,
      `（如需更复杂的多步推理，可在 /setup 中绑定 DeepSeek / Gemini / OpenAI 密钥）`,
    ].join("\n"),
    createdAtMs: nowMs,
  };
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function planWithExternalLlm(
  prompt: string,
  config: HubConfig,
  env: AppEnv,
): Promise<AiConfigPlan | null> {
  if (!env.AI_API_KEY) return null;

  const baseUrl = (env.AI_BASE_URL || "https://api.deepseek.com/v1").replace(/\/+$/, "");
  const defaultModel = baseUrl.includes("deepseek")
    ? "deepseek-chat"
    : baseUrl.includes("generativelanguage.googleapis.com")
      ? "gemini-2.5-flash"
      : "gpt-4o-mini";
  const model = env.AI_MODEL || defaultModel;

  const systemPrompt = [
    "You are the configuration planner for `action-cron-hub` (GitHub Actions scheduler).",
    "Convert the user's natural language request into a strict JSON object (no markdown fences):",
    '{ "summary": "中文一句话总结", "advice": "可选的中文建议说明", "actions": [ ... ] }',
    "Allowed action objects inside `actions`:",
    '1) { "type": "upsert_job", "job": { "id": "slug", "name": "显示名", "repo": "owner/repo", "workflow": "file.yml", "cron": "30 8 * * *" } }',
    '2) { "type": "update_cron", "jobId": "existing_id", "newCron": "5-field cron" }',
    '3) { "type": "pause_job", "jobId": "existing_id" }',
    '4) { "type": "resume_job", "jobId": "existing_id" }',
    '5) { "type": "remove_job", "jobId": "existing_id" }',
    `Current timezone: ${config.timezone || "Asia/Shanghai"}.`,
    `Existing jobs JSON: ${JSON.stringify(
      config.jobs.map((j) => ({ id: j.id, name: j.name, repo: j.repo, workflow: j.workflow, cron: j.cron })),
    )}`,
  ].join("\n");

  const resp = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.AI_API_KEY}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: prompt },
      ],
    }),
  });

  if (!resp.ok) {
    await resp.body?.cancel();
    return null;
  }

  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const rawContent = data.choices?.[0]?.message?.content?.trim() || "";
  const jsonText = rawContent
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  const parsed = JSON.parse(jsonText) as {
    summary?: string;
    advice?: string;
    actions?: Array<Record<string, unknown>>;
  };

  const validatedActions: AiConfigAction[] = [];
  for (const act of parsed.actions ?? []) {
    const kind = String(act.type || "");
    if (kind === "upsert_job" && act.job && typeof act.job === "object") {
      const raw = act.job as Record<string, unknown>;
      const id = String(raw.id ?? "").trim();
      const name = String(raw.name ?? "").trim() || id;
      const repo = String(raw.repo ?? "").trim();
      const workflow = String(raw.workflow ?? "").trim();
      const cron = String(raw.cron ?? "").trim();
      if (!id || !/^[\w-]{1,40}$/.test(id) || !workflow) continue;
      parseRepoSlug(repo);
      parseCronExpression(cron);
      const job: JobConfig = {
        id,
        name,
        repo,
        workflow,
        cron,
        ref: typeof raw.ref === "string" && raw.ref.trim() ? raw.ref.trim() : "main",
        keepAlive: typeof raw.keepAlive === "boolean" ? raw.keepAlive : true,
        maxRetries:
          typeof raw.maxRetries === "number" && Number.isFinite(raw.maxRetries)
            ? Math.min(Math.max(Math.floor(raw.maxRetries), 0), 3)
            : 1,
      };
      if (typeof raw.timeoutMinutes === "number" && Number.isFinite(raw.timeoutMinutes)) {
        job.timeoutMinutes = Math.min(Math.max(Math.floor(raw.timeoutMinutes), 1), 360);
      }
      validatedActions.push({ type: "upsert_job", job });
    } else if (kind === "update_cron") {
      const target = config.jobs.find((j) => j.id === act.jobId);
      const newCron = String(act.newCron || "");
      if (target && newCron) {
        parseCronExpression(newCron);
        validatedActions.push({
          type: "update_cron",
          jobId: target.id,
          jobName: target.name,
          oldCron: target.cron,
          newCron,
        });
      }
    } else if (kind === "pause_job" || kind === "resume_job" || kind === "remove_job") {
      const target = config.jobs.find((j) => j.id === act.jobId);
      if (target) {
        validatedActions.push({
          type: kind,
          jobId: target.id,
          jobName: target.name,
        });
      }
    }
  }

  return {
    engine: "llm",
    summary: parsed.summary || "AI 已生成配置变更方案",
    actions: validatedActions,
    adviceHtml:
      typeof parsed.advice === "string" && parsed.advice.trim()
        ? escapeHtmlText(parsed.advice.trim())
        : undefined,
    createdAtMs: Date.now(),
  };
}

export async function planConfigFromNaturalLanguage(
  prompt: string,
  env: AppEnv,
): Promise<AiConfigPlan> {
  const config = await loadHubConfig(env);
  if (env.AI_API_KEY) {
    try {
      const llmPlan = await planWithExternalLlm(prompt, config, env);
      if (llmPlan) return llmPlan;
    } catch {
      // Gracefully fall back to built-in NLP parser on LLM network/format error
    }
  }
  return planWithBuiltinNlp(prompt, config);
}

export async function applyAiConfigPlan(
  env: AppEnv,
  plan: AiConfigPlan,
): Promise<{ appliedCount: number; config: HubConfig }> {
  const currentConfig = await loadHubConfig(env);
  const state = await loadHubState(env);
  const pausedSet = new Set(state.pausedJobs);
  let jobs = [...currentConfig.jobs];
  let appliedCount = 0;

  for (const act of plan.actions) {
    if (act.type === "upsert_job") {
      const idx = jobs.findIndex((j) => j.id === act.job.id);
      if (idx >= 0) jobs[idx] = act.job;
      else jobs.push(act.job);
      appliedCount += 1;
    } else if (act.type === "update_cron") {
      const idx = jobs.findIndex((j) => j.id === act.jobId);
      if (idx >= 0 && jobs[idx]) {
        jobs[idx] = { ...jobs[idx]!, cron: act.newCron };
        appliedCount += 1;
      }
    } else if (act.type === "pause_job") {
      pausedSet.add(act.jobId);
      appliedCount += 1;
    } else if (act.type === "resume_job") {
      pausedSet.delete(act.jobId);
      appliedCount += 1;
    } else if (act.type === "remove_job") {
      jobs = jobs.filter((j) => j.id !== act.jobId);
      pausedSet.delete(act.jobId);
      appliedCount += 1;
    }
  }

  const nextConfig = normalizeAndValidateConfig(
    { ...currentConfig, jobs },
    env.DEFAULT_TIMEZONE || "Asia/Shanghai",
  );
  await env.STATE_KV.put(DYNAMIC_JOBS_KV_KEY, JSON.stringify(nextConfig, null, 2));

  state.pausedJobs = Array.from(pausedSet);
  await saveHubState(env, state);

  return { appliedCount, config: nextConfig };
}
