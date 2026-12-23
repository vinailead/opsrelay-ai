import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { Request, Response } from "express";
import { z } from "zod";
import { ClaudeBotOrchestrator } from "../ai/orchestrator.js";
import { ToolRegistry } from "../ai/tools.js";
import { AppConfig } from "../core/config.js";
import { OpsRelayStore, WorkflowRecord, WorkflowStepRecord } from "../core/db.js";
import { FetchLike, ResilientHttpClient } from "../core/http.js";
import { logger } from "../core/logger.js";
import { GitHubClient } from "../integrations/github.js";
import { OsvClient } from "../integrations/osv.js";
import { PackageRegistryClient } from "../integrations/registry.js";
import { StatuspageClient } from "../integrations/statuspage.js";
import {
  computeHmacSha256,
  verifyGenericWebhookSignature,
  verifySlackSignature,
  WebhookDispatcher,
} from "../integrations/webhooks.js";
import { WorkflowEngine } from "../workflow/engine.js";
import { createRateLimiter } from "./rateLimit.js";

const triageRequestSchema = z.object({
  message: z.string().min(2, "Message must be at least 2 characters").max(4000),
  sessionId: z.string().max(120).optional(),
  channel: z.enum(["web", "api", "slack", "discord", "webhook"]).default("api"),
  sender: z.string().max(120).optional(),
  idempotencyKey: z.string().max(120).optional(),
  replyTargetUrl: z.string().url().optional(),
});

const genericWebhookSchema = z.object({
  eventId: z.string().max(120).optional(),
  channel: z.enum(["slack", "discord", "webhook", "api"]).default("webhook"),
  sender: z.string().max(120).default("external-webhook"),
  sessionId: z.string().max(120).optional(),
  message: z.string().min(2).max(4000),
  replyTargetUrl: z.string().url().optional(),
});

const claudeConfigSchema = z.object({
  apiKey: z.string().max(300).optional(),
  model: z.string().min(3).max(100).optional(),
});

export interface AppInstance {
  app: express.Express;
  store: OpsRelayStore;
  http: ResilientHttpClient;
  engine: WorkflowEngine;
  orchestrator: ClaudeBotOrchestrator;
  close: () => void;
}

interface RawBodyRequest extends Request {
  rawBody?: string;
}

export function createOpsRelayApp(
  config: AppConfig,
  deps?: { fetchImpl?: FetchLike }
): AppInstance {
  const store = new OpsRelayStore(config.dbPath);
  const http = new ResilientHttpClient({
    defaultTimeoutMs: config.httpTimeoutMs,
    fetchImpl: deps?.fetchImpl,
  });

  const integrations = {
    statuspage: new StatuspageClient(http),
    github: new GitHubClient(http, config.githubToken),
    osv: new OsvClient(http),
    registry: new PackageRegistryClient(http),
  };

  const tools = new ToolRegistry(integrations);
  const orchestrator = new ClaudeBotOrchestrator(
    {
      anthropicApiKey: config.anthropicApiKey,
      model: config.claudeModel,
      maxTokens: config.claudeMaxTokens,
      maxToolIterations: config.maxToolIterations,
    },
    tools
  );

  const dispatcher = new WebhookDispatcher(http, {
    webhookSigningSecret: config.webhookSigningSecret,
    slackWebhookUrl: config.slackWebhookUrl,
    discordWebhookUrl: config.discordWebhookUrl,
  });

  const engine = new WorkflowEngine(store, orchestrator, dispatcher, {
    concurrency: config.workerConcurrency,
    maxRetries: config.workflowMaxRetries,
  });

  engine.recover();

  const app = express();
  app.disable("x-powered-by");

  // Capture raw body for HMAC webhook verification
  app.use(
    express.json({
      limit: "256kb",
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf.toString("utf8");
      },
    })
  );
  app.use(
    express.urlencoded({
      extended: false,
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf.toString("utf8");
      },
    })
  );

  // Correlation ID middleware
  app.use((req, res, next) => {
    const cid = (req.headers["x-correlation-id"] as string) || crypto.randomUUID();
    res.setHeader("X-Correlation-Id", cid);
    next();
  });

  // Serve Web Console static assets
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const publicDir = path.resolve(currentDir, "../../public");
  app.use(express.static(publicDir));

  // Rate limit API & webhook endpoints
  const limiter = createRateLimiter(config.rateLimitMaxPerMin);

  // --- Health & Telemetry ---
  app.get("/api/v1/health", (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      service: "OpsRelay AI",
      timestamp: new Date().toISOString(),
      claude: orchestrator.getModeInfo(),
      queue: engine.getQueueDepth(),
      stats: store.getStats(),
      integrations: http.getHealthSnapshot(),
      webhooks: {
        slackSignatureVerification: Boolean(config.slackSigningSecret),
        genericWebhookSecretConfigured: Boolean(config.webhookSigningSecret),
        githubTokenConfigured: Boolean(config.githubToken),
      },
    });
  });

  // --- Runtime Claude Config (for easy local/demo switching) ---
  app.post("/api/v1/config/claude", limiter, (req: Request, res: Response) => {
    const parsed = claudeConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid configuration", issues: parsed.error.issues });
      return;
    }
    orchestrator.updateRuntimeCredentials(parsed.data);
    res.json({ ok: true, claude: orchestrator.getModeInfo() });
  });

  // --- Main Triage Endpoint (Async 202 default, or ?wait=true) ---
  app.post("/api/v1/triage", limiter, async (req: Request, res: Response) => {
    const parsed = triageRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid request payload", issues: parsed.error.issues });
      return;
    }

    const headerIdem = req.headers["idempotency-key"];
    const idempotencyKey =
      parsed.data.idempotencyKey ||
      (typeof headerIdem === "string" && headerIdem.trim() ? headerIdem.trim() : undefined);

    const { workflow, deduplicated } = engine.enqueue({
      message: parsed.data.message,
      sessionId: parsed.data.sessionId,
      channel: parsed.data.channel,
      sender: parsed.data.sender,
      idempotencyKey,
      replyTargetUrl: parsed.data.replyTargetUrl,
    });

    if (req.query.wait === "true") {
      const done = await engine.waitForCompletion(workflow.id, 25_000);
      res.status(200).json({
        deduplicated,
        workflow: done,
        steps: done ? store.getSteps(done.id) : [],
      });
      return;
    }

    res.status(deduplicated ? 200 : 202).json({
      deduplicated,
      workflow,
    });
  });

  // --- Workflows Inspection & Replay ---
  app.get("/api/v1/workflows", (req: Request, res: Response) => {
    const limit = Math.min(Number.parseInt(String(req.query.limit || "30"), 10) || 30, 100);
    res.json({ workflows: store.listWorkflows(limit) });
  });

  app.get("/api/v1/workflows/:id", (req: Request, res: Response) => {
    const workflow = store.getWorkflow(String(req.params.id));
    if (!workflow) {
      res.status(404).json({ error: "Workflow not found" });
      return;
    }
    res.json({
      workflow,
      steps: store.getSteps(workflow.id),
    });
  });

  app.post("/api/v1/workflows/:id/retry", limiter, (req: Request, res: Response) => {
    const workflow = engine.retryWorkflow(String(req.params.id));
    if (!workflow) {
      res.status(404).json({ error: "Workflow not found" });
      return;
    }
    res.status(202).json({ workflow });
  });

  app.post("/api/v1/integrations/:provider/reset-circuit", limiter, (req: Request, res: Response) => {
    http.resetCircuit(String(req.params.provider));
    res.json({ ok: true, integrations: http.getHealthSnapshot() });
  });

  // --- Server-Sent Events (SSE) for real-time Dashboard updates ---
  app.get("/api/v1/events", (req: Request, res: Response) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const onWorkflow = (payload: { workflow: WorkflowRecord }) => send("workflow_updated", payload);
    const onStep = (payload: { workflowId: string; step: WorkflowStepRecord }) =>
      send("step_added", payload);

    engine.on("workflow_updated", onWorkflow);
    engine.on("step_added", onStep);

    const heartbeat = setInterval(() => {
      res.write(": ping\n\n");
    }, 20_000);

    req.on("close", () => {
      clearInterval(heartbeat);
      engine.off("workflow_updated", onWorkflow);
      engine.off("step_added", onStep);
    });
  });

  // --- Slack Events API & Slash Command Webhook ---
  app.post("/webhooks/slack", limiter, (req: RawBodyRequest, res: Response) => {
    const rawBody = req.rawBody ?? JSON.stringify(req.body ?? {});
    const slackTs = req.headers["x-slack-request-timestamp"] as string | undefined;
    const slackSig = req.headers["x-slack-signature"] as string | undefined;

    if (!verifySlackSignature(config.slackSigningSecret, rawBody, slackTs, slackSig)) {
      res.status(401).json({ error: "Invalid Slack signature" });
      return;
    }

    // 1. Slack URL verification handshake
    if (req.body?.type === "url_verification" && typeof req.body.challenge === "string") {
      res.status(200).json({ challenge: req.body.challenge });
      return;
    }

    // 2. Slack Slash Command (/opsrelay ...)
    if (typeof req.body?.command === "string" && typeof req.body?.text === "string") {
      const { workflow } = engine.enqueue({
        message: req.body.text,
        channel: "slack",
        sender: req.body.user_name || req.body.user_id || "slack-user",
        sessionId: `slack_${req.body.channel_id || "dm"}`,
        replyTargetUrl: typeof req.body.response_url === "string" ? req.body.response_url : undefined,
      });
      res.status(200).json({
        response_type: "in_channel",
        text: `OpsRelay AI queued triage job \`${workflow.id}\`. Running live diagnostics now...`,
      });
      return;
    }

    // 3. Slack Event Callback (app_mention / message)
    if (req.body?.type === "event_callback" && req.body?.event?.text) {
      if (req.body.event.bot_id) {
        res.status(200).json({ ok: true, ignored: "bot_message" });
        return;
      }
      const cleanedText = String(req.body.event.text).replace(/<@[A-Z0-9]+>/g, "").trim();
      const { workflow, deduplicated } = engine.enqueue({
        message: cleanedText || "Run status diagnostics",
        channel: "slack",
        sender: String(req.body.event.user || "slack-user"),
        sessionId: `slack_${String(req.body.event.thread_ts || req.body.event.channel || "main")}`,
        idempotencyKey: req.body.event_id ? `slack:${String(req.body.event_id)}` : undefined,
      });
      res.status(200).json({ ok: true, workflowId: workflow.id, deduplicated });
      return;
    }

    res.status(200).json({ ok: true, ignored: "unhandled_event" });
  });

  // --- Generic Signed Webhook (Discord / PagerDuty / Zendesk / Custom Bot) ---
  app.post("/webhooks/generic", limiter, (req: RawBodyRequest, res: Response) => {
    const rawBody = req.rawBody ?? JSON.stringify(req.body ?? {});
    const sig = req.headers["x-opsrelay-signature"] as string | undefined;

    if (!verifyGenericWebhookSignature(config.webhookSigningSecret, rawBody, sig)) {
      res.status(401).json({ error: "Invalid webhook HMAC signature" });
      return;
    }

    const parsed = genericWebhookSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid webhook payload", issues: parsed.error.issues });
      return;
    }

    const { workflow, deduplicated } = engine.enqueue({
      message: parsed.data.message,
      channel: parsed.data.channel,
      sender: parsed.data.sender,
      sessionId: parsed.data.sessionId,
      idempotencyKey: parsed.data.eventId ? `webhook:${parsed.data.eventId}` : undefined,
      replyTargetUrl: parsed.data.replyTargetUrl,
    });

    res.status(deduplicated ? 200 : 202).json({
      ok: true,
      deduplicated,
      workflowId: workflow.id,
      status: workflow.status,
    });
  });

  // Helper endpoint for the UI's built-in Webhook Simulator to sign test payloads locally
  app.post("/api/v1/webhooks/simulate", limiter, (req: Request, res: Response) => {
    const parsed = genericWebhookSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid payload", issues: parsed.error.issues });
      return;
    }

    const bodyString = JSON.stringify(parsed.data);
    const signature = `sha256=${computeHmacSha256(config.webhookSigningSecret, bodyString)}`;

    const verified = verifyGenericWebhookSignature(
      config.webhookSigningSecret,
      bodyString,
      signature
    );

    const { workflow, deduplicated } = engine.enqueue({
      message: parsed.data.message,
      channel: parsed.data.channel,
      sender: parsed.data.sender,
      sessionId: parsed.data.sessionId,
      idempotencyKey: parsed.data.eventId ? `webhook:${parsed.data.eventId}` : undefined,
      replyTargetUrl: parsed.data.replyTargetUrl,
    });

    res.status(deduplicated ? 200 : 202).json({
      ok: true,
      signatureVerified: verified,
      signatureHeader: signature,
      deduplicated,
      workflow,
    });
  });

  // Fallback for SPA root
  app.get("/", (_req, res) => {
    res.sendFile(path.join(publicDir, "index.html"));
  });

  return {
    app,
    store,
    http,
    engine,
    orchestrator,
    close: () => {
      engine.stop(() => {
        store.close();
        logger.info("OpsRelay AI store closed");
      });
    },
  };
}
