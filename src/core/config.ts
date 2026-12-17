import dotenv from "dotenv";

dotenv.config();

function parseIntEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  dbPath: string;
  anthropicApiKey: string;
  claudeModel: string;
  claudeMaxTokens: number;
  maxToolIterations: number;
  githubToken: string;
  slackSigningSecret: string;
  webhookSigningSecret: string;
  slackBotToken: string;
  slackWebhookUrl: string;
  discordWebhookUrl: string;
  workerConcurrency: number;
  workflowMaxRetries: number;
  httpTimeoutMs: number;
  rateLimitMaxPerMin: number;
}

export function loadConfig(): AppConfig {
  return {
    port: parseIntEnv("PORT", 3080),
    nodeEnv: process.env.NODE_ENV || "development",
    dbPath: process.env.DB_PATH || "./data/opsrelay.db",
    anthropicApiKey: (process.env.ANTHROPIC_API_KEY || "").trim(),
    claudeModel: (process.env.CLAUDE_MODEL || "claude-sonnet-4-5").trim(),
    claudeMaxTokens: parseIntEnv("CLAUDE_MAX_TOKENS", 1536),
    maxToolIterations: parseIntEnv("MAX_TOOL_ITERATIONS", 6),
    githubToken: (process.env.GITHUB_TOKEN || "").trim(),
    slackSigningSecret: (process.env.SLACK_SIGNING_SECRET || "").trim(),
    webhookSigningSecret: (process.env.WEBHOOK_SIGNING_SECRET || "dev-webhook-secret").trim(),
    slackBotToken: (process.env.SLACK_BOT_TOKEN || "").trim(),
    slackWebhookUrl: (process.env.SLACK_WEBHOOK_URL || "").trim(),
    discordWebhookUrl: (process.env.DISCORD_WEBHOOK_URL || "").trim(),
    workerConcurrency: parseIntEnv("WORKER_CONCURRENCY", 3),
    workflowMaxRetries: parseIntEnv("WORKFLOW_MAX_RETRIES", 2),
    httpTimeoutMs: parseIntEnv("HTTP_TIMEOUT_MS", 8000),
    rateLimitMaxPerMin: parseIntEnv("RATE_LIMIT_MAX_PER_MIN", 60),
  };
}
