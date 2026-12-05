export interface JobConfig {
  /** Unique short identifier used in Telegram commands (e.g. `/run db-backup`, `/logs db-backup`). */
  id: string;
  /** Human-readable display name shown in reports. */
  name: string;
  /** GitHub repository in `owner/repo` format. */
  repo: string;
  /** Workflow file name (e.g. `daily.yml`) or numeric workflow ID. */
  workflow: string;
  /** Git branch or tag ref to dispatch on (defaults to `"main"`). */
  ref?: string;
  /** 5-field standard cron schedule (e.g. `"30 8 * * *"`). */
  cron: string;
  /** Optional per-job IANA timezone override (e.g. `"Asia/Shanghai"`). */
  timezone?: string;
  /** Optional `workflow_dispatch` string inputs. */
  inputs?: Record<string, string>;
  /** Number of automatic `rerun-failed-jobs` attempts on failure (defaults to `1`). */
  maxRetries?: number;
  /** Maximum minutes to wait for completion before marking timed out (defaults to `75`). */
  timeoutMinutes?: number;
  /** Automatically re-enable workflows disabled by GitHub's 60-day inactivity rule (defaults to `true`). */
  keepAlive?: boolean;
  /** Optional regex string to filter key lines in the batch digest summary. */
  extractRegex?: string;
  /** Static enable switch in config (defaults to `true`). */
  enabled?: boolean;
  /** Identifies a job across edits that preserve its dispatch target. */
  generation?: number;
}

export interface HubConfig {
  title?: string;
  timezone?: string;
  jobs: JobConfig[];
  /** Last allocated job generation, retained when jobs are removed. */
  jobGenerationCounter?: number;
  /** Removed or retargeted jobs whose runtime cleanup must be confirmed. */
  pendingCleanupJobIds?: string[];
}

export type RunTrackerStatus =
  | "dispatched"
  | "running"
  | "completed"
  | "dispatch_failed"
  | "missed"
  | "timed_out";

export type GitHubRunConclusion =
  | "success"
  | "failure"
  | "cancelled"
  | "skipped"
  | "timed_out"
  | "action_required"
  | "neutral"
  | "stale"
  | null;

export interface JobRunTracker {
  jobId: string;
  generation?: number;
  jobName: string;
  repo: string;
  workflow: string;
  ref: string;
  inputs?: Record<string, string>;
  extractRegex?: string;
  dispatchedAt: string;
  status: RunTrackerStatus;
  conclusion: GitHubRunConclusion;
  runId?: number;
  htmlUrl?: string;
  startedAt?: string;
  completedAt?: string;
  redeliverCount: number;
  retryCount: number;
  maxRetries: number;
  timeoutMinutes: number;
  errorDetail?: string;
  logSummary?: string;
}

export interface ActiveBatch {
  batchId: string;
  source: "cron" | "telegram" | "http";
  label: string;
  createdAt: string;
  items: JobRunTracker[];
}

export interface DeferredCronDispatch {
  jobId: string;
  matchedMinuteMs: number;
  generation?: number;
  repo?: string;
  workflow?: string;
  ref?: string;
}

export interface CronDispatchJournal {
  batch: ActiveBatch;
  occurrences: DeferredCronDispatch[];
  deferredSuffix?: DeferredCronDispatch[];
  /** Number of slots reserved by an intent manifest. Each dispatch writes its own slot. */
  intentCount?: number;
  /** Job identities for reserved slots, including slots the writer has yet to persist. */
  reservedJobs?: Array<Pick<DeferredCronDispatch, "jobId" | "generation">>;
}

export interface CronDispatchItemIntent {
  item: JobRunTracker;
  occurrence: DeferredCronDispatch;
}

export interface LatestRunSummary {
  jobId: string;
  generation?: number;
  runId?: number;
  status: RunTrackerStatus;
  conclusion: GitHubRunConclusion;
  finishedAt: string;
  durationSeconds?: number;
  htmlUrl?: string;
  summary?: string;
}

export interface HubPersistedState {
  /** Maps `jobId` -> last matched UTC minute epoch (ms) to prevent duplicate triggers. */
  firedMap: Record<string, number>;
  /** Generation associated with each job's fire marker and cron receipts. */
  firedJobGenerations?: Record<string, number>;
  /** Job IDs paused dynamically via Telegram `/pause <id>` or Web UI. */
  pausedJobs: string[];
  /** Generation of each pause on a managed job. Legacy pauses may have no entry. */
  pausedJobGenerations?: Record<string, number>;
  /** Currently tracked workflow batches awaiting completion & digest notification. */
  activeBatches: ActiveBatch[];
  /** Latest completed run snapshot per job ID for instant `/status` & `/digest` rendering. */
  latestRuns: Record<string, LatestRunSummary>;
  /** ISO timestamp of the last 60-day inactivity keepalive sweep. */
  lastKeepAliveAt?: string;
  /** Offset into the deduplicated keepalive target list when sweeping across multiple ticks. */
  keepAliveCursor?: number;
  /** ISO timestamp of the last missing-GITHUB_PAT alert sent to Telegram (throttled to 1/day). */
  lastMissingPatAlertAt?: string;
}

export interface RuntimeSecrets {
  /** Dedicated Wrangler secret used to derive the AES-256-GCM key for KV-stored secrets (never stored in KV). */
  ENC_KEY?: string;
  GITHUB_PAT?: string;
  TG_BOT_TOKEN?: string;
  TG_CHAT_ID?: string;
  TG_WEBHOOK_SECRET?: string;
  TRIGGER_SECRET?: string;
  /** One-time token required by `POST /api/bootstrap` (optional; falls back to a logged token). */
  SETUP_TOKEN?: string;
  AI_API_KEY?: string;
  AI_BASE_URL?: string;
  AI_MODEL?: string;
}

export type AppEnv = {
  STATE_KV: KVNamespace;
  DEFAULT_TIMEZONE?: string;
  LOG_TAIL_LINES?: string;
  PAT_EXPIRES_AT?: string;
  /** Set to `"guide"` to run as a public zero-trust Telegram onboarding concierge bot. */
  BOT_MODE?: string;
  /** Public GitHub repository URL used in Deploy to Cloudflare & Guide Bot buttons. */
  PUBLIC_REPO_URL?: string;
} & RuntimeSecrets;

export interface StoredEncryptedSecret {
  /** Key derivation version: `2` = dedicated `ENC_KEY` Wrangler secret; omitted/`1` = legacy secret seed. */
  v?: 1 | 2;
  iv: string;
  cipher: string;
}

export interface DynamicHubSettings {
  initialized?: boolean;
  ownerChatId?: string;
  botUsername?: string;
  encryptedTriggerSecret?: StoredEncryptedSecret;
  encryptedWebhookSecret?: StoredEncryptedSecret;
  /** @deprecated Legacy plaintext fields kept read-only for one-way migration to `ENC_KEY`. */
  bootstrapTriggerSecret?: string;
  /** @deprecated Legacy plaintext fields kept read-only for one-way migration to `ENC_KEY`. */
  bootstrapWebhookSecret?: string;
  encryptedBotToken?: StoredEncryptedSecret;
  pendingClaimCode?: string;
  pendingClaimExpiresAtMs?: number;
  /** Fallback one-time bootstrap token (only when no `SETUP_TOKEN` secret); wiped on lock. */
  setupToken?: string;
  encryptedGithubPat?: StoredEncryptedSecret;
  githubLogin?: string;
  defaultTimezone?: string;
  patExpiresAt?: string;
  aiBaseUrl?: string;
  aiModel?: string;
  encryptedAiApiKey?: StoredEncryptedSecret;
}

export type WizardStepKind =
  | "awaiting_pat"
  | "awaiting_expiry"
  | "awaiting_ai_key"
  | "awaiting_import_json"
  | "awaiting_custom_cron";

export interface DiscoveredWorkflowCandidate {
  repo: string;
  repoPrivate: boolean;
  workflowName: string;
  workflowFile: string;
  defaultBranch: string;
  alreadyManaged: boolean;
  /** True for CI/build/release/empty-keepalive workflows that shouldn't be auto-checked for daily cron. */
  likelyCi?: boolean;
}

export interface WizardSessionState {
  step?: WizardStepKind;
  expiresAtMs?: number;
  aiProviderPreset?: { name: string; baseUrl: string; model: string };
  scanCandidates?: DiscoveredWorkflowCandidate[];
  scanPage?: number;
  scanHasMore?: boolean;
  selectedCandidate?: DiscoveredWorkflowCandidate;
  pendingAiPlan?: AiConfigPlan;
}

export type JobConfigInput = Omit<JobConfig, "name"> & { name?: string };

export type AiConfigAction =
  | {
      type: "upsert_job";
      job: JobConfigInput;
      expected?: { mode: "insert" } | { mode: "update"; jobId: string; previous: Partial<JobConfig> };
    }
  | { type: "update_cron"; jobId: string; jobName: string; oldCron: string; newCron: string }
  | { type: "pause_job"; jobId: string; jobName: string }
  | { type: "resume_job"; jobId: string; jobName: string }
  | { type: "remove_job"; jobId: string; jobName: string };

export interface AiConfigPlan {
  planId?: string;
  engine: "llm" | "builtin-nlp";
  summary: string;
  actions: AiConfigAction[];
  adviceHtml?: string;
  createdAtMs: number;
}

export interface GitHubWorkflowRun {
  id: number;
  name?: string;
  head_branch?: string;
  event?: string;
  status: "queued" | "in_progress" | "completed" | "waiting" | "requested" | "pending";
  conclusion: GitHubRunConclusion;
  html_url: string;
  created_at: string;
  updated_at: string;
  run_started_at?: string;
  run_attempt?: number;
}

export interface GitHubWorkflowJob {
  id: number;
  name: string;
  status: string;
  conclusion: GitHubRunConclusion;
  started_at?: string;
  completed_at?: string;
}

export interface GitHubWorkflowInfo {
  id: number;
  name: string;
  path: string;
  state:
    | "active"
    | "deleted"
    | "disabled_fork"
    | "disabled_inactivity"
    | "disabled_manually";
}

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramMessage {
  message_id: number;
  text?: string;
  chat: {
    id: number;
    type: string;
  };
  from?: {
    id: number;
    username?: string;
  };
}

export interface TelegramCallbackQuery {
  id: string;
  data?: string;
  from: {
    id: number;
    username?: string;
  };
  message?: TelegramMessage;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export type ActionCategory = "checkin" | "sync" | "devops" | "template";

export interface RecommendedActionItem {
  id: string;
  icon: string;
  name: string;
  category: ActionCategory;
  stars: string;
  upstreamRepo: string;
  repoUrl: string;
  suggestedId: string;
  suggestedWorkflow: string;
  suggestedCron: string;
  secretsNeeded: string[];
  description: string;
  setupTip: string;
  starterYaml?: string;
}
