import crypto from "node:crypto";
import { TriageReport } from "../core/db.js";
import { ResilientHttpClient } from "../core/http.js";

export interface OutboundDeliveryResult {
  ok: boolean;
  target: "slack" | "discord" | "generic_webhook" | "none";
  status: number;
  latencyMs: number;
  error?: string;
}

export function computeHmacSha256(secret: string, payload: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

export function verifyGenericWebhookSignature(
  secret: string,
  rawBody: string,
  signatureHeader?: string
): boolean {
  if (!secret) return true;
  if (!signatureHeader) return false;
  const expected = `sha256=${computeHmacSha256(secret, rawBody)}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function verifySlackSignature(
  signingSecret: string,
  rawBody: string,
  timestampHeader?: string,
  signatureHeader?: string
): boolean {
  if (!signingSecret) return true;
  if (!timestampHeader || !signatureHeader) return false;
  const ts = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) {
    return false;
  }
  const base = `v0:${timestampHeader}:${rawBody}`;
  const expected = `v0=${computeHmacSha256(signingSecret, base)}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class WebhookDispatcher {
  public static readonly PROVIDER = "outbound-webhook";

  constructor(
    private readonly http: ResilientHttpClient,
    private readonly config: {
      webhookSigningSecret: string;
      slackWebhookUrl?: string;
      discordWebhookUrl?: string;
    }
  ) {
    this.http.registerProvider(WebhookDispatcher.PROVIDER);
  }

  async dispatchReply(input: {
    workflowId: string;
    channel: string;
    replyTargetUrl?: string | null;
    report: TriageReport;
  }): Promise<OutboundDeliveryResult> {
    const targetUrl =
      input.replyTargetUrl ||
      (input.channel === "slack" ? this.config.slackWebhookUrl : undefined) ||
      (input.channel === "discord" ? this.config.discordWebhookUrl : undefined);

    if (!targetUrl) {
      return { ok: true, target: "none", status: 204, latencyMs: 0 };
    }

    const isSlack = targetUrl.includes("hooks.slack.com");
    const isDiscord = targetUrl.includes("discord.com/api/webhooks");

    let payload: Record<string, unknown>;
    let target: OutboundDeliveryResult["target"] = "generic_webhook";

    if (isSlack) {
      target = "slack";
      payload = {
        text: `[${input.report.severity}] ${input.report.headline}`,
        blocks: [
          {
            type: "header",
            text: {
              type: "plain_text",
              text: `[${input.report.severity}] ${input.report.headline}`.slice(0, 150),
            },
          },
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*Summary:* ${input.report.summary}\n*Root Cause Hypothesis:* ${input.report.rootCauseHypothesis}`,
            },
          },
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*Recommended Actions:*\n${input.report.recommendedActions.map((a) => `• ${a}`).join("\n")}`,
            },
          },
        ],
      };
    } else if (isDiscord) {
      target = "discord";
      const color =
        input.report.severity === "P0" || input.report.severity === "P1"
          ? 0xef4444
          : input.report.severity === "P2"
            ? 0xf59e0b
            : 0x22c55e;
      payload = {
        content: `**OpsRelay AI Triage** (\`${input.workflowId}\`)`,
        embeds: [
          {
            title: `[${input.report.severity}] ${input.report.headline}`.slice(0, 250),
            description: input.report.summary.slice(0, 1500),
            color,
            fields: [
              { name: "Root Cause", value: input.report.rootCauseHypothesis.slice(0, 1000) },
              {
                name: "Next Steps",
                value: input.report.recommendedActions.map((a) => `- ${a}`).join("\n").slice(0, 1000),
              },
            ],
          },
        ],
      };
    } else {
      payload = {
        event: "opsrelay.triage.completed",
        workflowId: input.workflowId,
        channel: input.channel,
        report: input.report,
        deliveredAt: new Date().toISOString(),
      };
    }

    const body = JSON.stringify(payload);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (target === "generic_webhook") headers["Idempotency-Key"] = input.workflowId;
    if (target === "generic_webhook" && this.config.webhookSigningSecret) {
      headers["X-OpsRelay-Signature"] = `sha256=${computeHmacSha256(
        this.config.webhookSigningSecret,
        body
      )}`;
    }

    const res = await this.http.requestJson<unknown>({
      provider: WebhookDispatcher.PROVIDER,
      url: targetUrl,
      method: "POST",
      headers,
      body,
      maxRetries: 2,
    });

    return {
      ok: res.ok,
      target,
      status: res.status,
      latencyMs: res.latencyMs,
      error: res.error,
    };
  }
}
