import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpsRelayStore } from "../src/core/db.js";
import { IncomingMessage, ServerResponse } from "node:http";
import { Duplex } from "node:stream";
import { after, before, describe, it } from "node:test";
import type { Express } from "express";
import { AppInstance, createOpsRelayApp } from "../src/api/app.js";
import { AppConfig } from "../src/core/config.js";
import { ResilientHttpClient } from "../src/core/http.js";
import { computeHmacSha256 } from "../src/integrations/webhooks.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Invokes an Express app completely in-process over an in-memory Duplex stream
 * so integration tests run fast and reliably even in port-restricted sandboxes.
 */
async function injectRequest(
  app: Express,
  opts: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  }
): Promise<{ status: number; headers: Record<string, string>; text: string; json: () => unknown }> {
  const rawBody = opts.body ?? "";
  const bodyBuf = Buffer.from(rawBody, "utf8");

  const reqSocket = new Duplex({
    read() {},
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  Object.assign(reqSocket, { remoteAddress: "127.0.0.1" });

  const req = new IncomingMessage(reqSocket as never);
  req.method = opts.method.toUpperCase();
  req.url = opts.path;

  const lowerHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    lowerHeaders[k.toLowerCase()] = v;
  }
  if (rawBody && !lowerHeaders["content-length"]) {
    lowerHeaders["content-length"] = String(bodyBuf.byteLength);
  }
  req.headers = lowerHeaders;

  const chunks: Buffer[] = [];
  const resSocket = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });

  const res = new ServerResponse(req);
  res.assignSocket(resSocket as never);

  const done = new Promise<void>((resolve) => {
    res.on("finish", resolve);
  });

  app(req, res);

  if (bodyBuf.byteLength > 0) {
    req.push(bodyBuf);
  }
  req.push(null);

  await done;

  const rawHttp = Buffer.concat(chunks).toString("utf8");
  const splitIdx = rawHttp.indexOf("\r\n\r\n");
  const bodyText = splitIdx >= 0 ? rawHttp.slice(splitIdx + 4) : rawHttp;

  // Handle chunked transfer encoding if Express/Node used it
  let finalText = bodyText;
  if (String(res.getHeader("transfer-encoding") || "").includes("chunked")) {
    let decoded = "";
    let cursor = 0;
    while (cursor < bodyText.length) {
      const lineEnd = bodyText.indexOf("\r\n", cursor);
      if (lineEnd === -1) break;
      const size = Number.parseInt(bodyText.slice(cursor, lineEnd).trim(), 16);
      if (!Number.isFinite(size) || size === 0) break;
      const start = lineEnd + 2;
      decoded += bodyText.slice(start, start + size);
      cursor = start + size + 2;
    }
    finalText = decoded;
  }

  const outHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.getHeaders())) {
    if (v !== undefined) outHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  }

  return {
    status: res.statusCode,
    headers: outHeaders,
    text: finalText,
    json: () => JSON.parse(finalText),
  };
}

describe("ResilientHttpClient", () => {
  it("retries transient 503 responses, caches responses, and trips circuit breaker after threshold", async () => {
    let calls = 0;
    const client = new ResilientHttpClient({
      defaultTimeoutMs: 2000,
      fetchImpl: async (url) => {
        calls += 1;
        const u = String(url);
        if (u.includes("/flaky")) {
          if (calls === 1) return jsonResponse({ err: "temp" }, 503);
          return jsonResponse({ ok: true, attempt: calls }, 200);
        }
        return jsonResponse({ err: "down" }, 503);
      },
    });

    // 1. Retries once then succeeds
    const okRes = await client.requestJson<{ ok: boolean }>({
      provider: "test-api",
      url: "https://example.test/flaky",
      maxRetries: 2,
      cacheTtlMs: 10_000,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.attempts, 2);

    // 2. Second request hits TTL cache (0 attempts)
    const cachedRes = await client.requestJson<{ ok: boolean }>({
      provider: "test-api",
      url: "https://example.test/flaky",
      cacheTtlMs: 10_000,
    });
    assert.equal(cachedRes.ok, true);
    assert.equal(cachedRes.cached, true);
    assert.equal(cachedRes.attempts, 0);

    // 3. Three consecutive failures open the circuit breaker
    for (let i = 0; i < 3; i++) {
      const failRes = await client.requestJson({
        provider: "broken-api",
        url: "https://example.test/down",
        maxRetries: 0,
      });
      assert.equal(failRes.ok, false);
    }

    const blocked = await client.requestJson({
      provider: "broken-api",
      url: "https://example.test/down",
      maxRetries: 0,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 503);
    assert.match(blocked.error || "", /Circuit breaker OPEN/i);

    client.resetCircuit("broken-api");
    const snapshot = client.getHealthSnapshot().find((p) => p.provider === "broken-api");
    assert.equal(snapshot?.state, "closed");
  });
});

describe("OpsRelay AI end-to-end API, multi-API orchestration, and webhooks", () => {
  let instance: AppInstance;
  const outboundDeliveries: Array<{ url: string; body: string; signature?: string }> = [];

  const testConfig: AppConfig = {
    port: 0,
    nodeEnv: "test",
    dbPath: ":memory:",
    anthropicApiKey: "",
    claudeModel: "claude-sonnet-4-5",
    claudeMaxTokens: 1024,
    maxToolIterations: 5,
    githubToken: "",
    slackSigningSecret: "slack-test-secret",
    webhookSigningSecret: "opsrelay-test-secret",
    slackBotToken: "",
    slackWebhookUrl: "",
    discordWebhookUrl: "",
    workerConcurrency: 2,
    workflowMaxRetries: 1,
    httpTimeoutMs: 3000,
    rateLimitMaxPerMin: 200,
  };

  before(() => {
    instance = createOpsRelayApp(testConfig, {
      fetchImpl: async (url, init) => {
        const u = String(url);

        if (u.includes("cloudflarestatus.com")) {
          return jsonResponse({
            page: { name: "Cloudflare", url: "https://www.cloudflarestatus.com" },
            status: { indicator: "minor", description: "Minor Service Outage" },
            components: [{ name: "Edge Network", status: "degraded_performance" }],
            incidents: [{ name: "Elevated 502s in EU", status: "investigating", impact: "minor" }],
          });
        }

        if (u.includes("githubstatus.com")) {
          return jsonResponse({
            page: { name: "GitHub", url: "https://www.githubstatus.com" },
            status: { indicator: "none", description: "All Systems Operational" },
            components: [{ name: "API Requests", status: "operational" }],
            incidents: [],
          });
        }

        if (u.includes("api.osv.dev")) {
          return jsonResponse({
            vulns: [
              {
                id: "GHSA-rv95-896h-c2vc",
                aliases: ["CVE-2024-29041"],
                summary: "Express open redirect vulnerability",
                database_specific: { severity: "HIGH" },
                affected: [{ ranges: [{ events: [{ introduced: "0" }, { fixed: "4.19.2" }] }] }],
              },
            ],
          });
        }

        if (u.includes("registry.npmjs.org/express")) {
          return jsonResponse({
            name: "express",
            "dist-tags": { latest: "5.1.0" },
            time: { "5.1.0": "2025-03-31T00:00:00Z" },
            license: "MIT",
            versions: { "4.17.1": {}, "5.1.0": {} },
          });
        }

        if (u.includes("api.github.com/repos/expressjs/express/releases/latest")) {
          return jsonResponse({
            tag_name: "v5.1.0",
            name: "v5.1.0",
            published_at: "2025-03-31T00:00:00Z",
            html_url: "https://github.com/expressjs/express/releases/tag/v5.1.0",
          });
        }

        if (u.includes("api.github.com/repos/expressjs/express")) {
          return jsonResponse({
            full_name: "expressjs/express",
            description: "Fast web framework for Node.js",
            stargazers_count: 66000,
            open_issues_count: 140,
            default_branch: "master",
            archived: false,
            html_url: "https://github.com/expressjs/express",
          });
        }

        if (u.includes("api.github.com/search/issues")) {
          return jsonResponse({
            total_count: 1,
            items: [
              {
                number: 5512,
                title: "502 proxy timeout handling",
                state: "open",
                labels: [{ name: "bug" }],
                comments: 4,
                updated_at: "2026-01-10T00:00:00Z",
                html_url: "https://github.com/expressjs/express/issues/5512",
              },
            ],
          });
        }

        if (u.includes("hooks.customer.test/callback")) {
          const headers = (init?.headers || {}) as Record<string, string>;
          outboundDeliveries.push({
            url: u,
            body: String(init?.body || ""),
            signature: headers["X-OpsRelay-Signature"],
          });
          return jsonResponse({ received: true }, 200);
        }

        return jsonResponse({ error: `Unmocked URL: ${u}` }, 404);
      },
    });
  });

  after(() => {
    instance.close();
  });

  it("recovers pending work once and flags uncertain deliveries for review", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opsrelay-restart-"));
    const dbPath = join(dir, "jobs.sqlite");
    const prior = new OpsRelayStore(dbPath);
    const deliveries: string[] = [];
    for (const id of ["queued", "retrying", "interrupted"]) {
      prior.createWorkflow({
        id, sessionId: id, channel: "api", sender: "fixture", message: "Check service status",
        replyTargetUrl: "https://fixture.invalid/receive", maxRetries: 2,
      });
    }
    prior.updateWorkflow("retrying", { status: "retrying", attempts: 1 });
    assert.equal(prior.claimAttempt("interrupted", 0)?.attempts, 1);
    assert.equal(prior.claimAttempt("interrupted", 0), null);
    prior.close();

    const app = createOpsRelayApp({ ...testConfig, dbPath }, {
      fetchImpl: async (url, init) => {
        if (String(url).includes("fixture.invalid")) {
          deliveries.push(new Headers(init?.headers).get("Idempotency-Key") ?? "");
        }
        return jsonResponse({ status: { indicator: "none", description: "ok" }, incidents: [] });
      },
    });
    try {
      assert.equal(app.store.getWorkflow("interrupted")?.status, "failed");
      assert.equal(app.engine.retryWorkflow("retrying")?.status, "retrying");
      for (const id of ["queued", "retrying"]) {
        const current = await app.engine.waitForCompletion(id, 5000);
        assert.equal(current?.status, "completed");
        assert.equal(current?.attempts, id === "queued" ? 1 : 2);
      }
      assert.deepEqual(deliveries.sort(), ["queued", "retrying"]);
    } finally {
      app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a scheduled retry under the existing timer's control", () => {
    const row = instance.store.createWorkflow({
      id: "wf_retry_pending",
      sessionId: "session_retry",
      channel: "api",
      sender: "test",
      message: "Check the scheduled retry",
      maxRetries: 1,
    });
    instance.store.updateWorkflow(row.id, { status: "retrying", attempts: 1 });
    const before = instance.engine.getQueueDepth();
    try {
      assert.equal(instance.engine.retryWorkflow(row.id)?.status, "retrying");
      assert.equal(instance.engine.retryWorkflow(row.id)?.attempts, 1);
      assert.deepEqual(instance.engine.getQueueDepth(), before);
      assert.equal(instance.store.getSteps(row.id).length, 0);
    } finally {
      instance.store.updateWorkflow(row.id, { status: "failed" });
    }
  });

  it("executes a multi-API triage workflow and records evidence, steps, and deduplication", async () => {
    const payload = JSON.stringify({
      message:
        "Checkout is seeing 502 errors on express@4.17.1. Check Cloudflare and GitHub status, and inspect expressjs/express issues.",
      channel: "web",
      idempotencyKey: "inc-502-test",
      replyTargetUrl: "https://hooks.customer.test/callback",
    });

    const res = await injectRequest(instance.app, {
      method: "POST",
      path: "/api/v1/triage?wait=true",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });
    assert.equal(res.status, 200);
    assert.ok(res.headers["x-correlation-id"]);

    const data = res.json() as {
      deduplicated: boolean;
      workflow: {
        id: string;
        status: string;
        result: {
          severity: string;
          evidence: Array<{ source: string; status: string }>;
          recommendedActions: string[];
        };
      };
      steps: Array<{ stepType: string; name: string }>;
    };

    assert.equal(data.deduplicated, false);
    assert.equal(data.workflow.status, "completed");
    assert.equal(data.workflow.result.severity, "P1");
    assert.ok(data.workflow.result.evidence.length >= 5);
    assert.ok(data.steps.some((s) => s.name === "check_vendor_status"));
    assert.ok(data.steps.some((s) => s.name === "check_package_vulnerabilities"));
    assert.ok(data.steps.some((s) => s.name === "lookup_package_registry"));
    assert.ok(data.steps.some((s) => s.name === "get_github_repo_overview"));
    assert.ok(data.steps.some((s) => s.stepType === "outbound_delivery"));

    // Verify outbound HMAC-signed webhook was delivered
    assert.equal(outboundDeliveries.length, 1);
    assert.ok(outboundDeliveries[0].signature?.startsWith("sha256="));

    // Verify idempotency deduplication
    const dupRes = await injectRequest(instance.app, {
      method: "POST",
      path: "/api/v1/triage",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });
    assert.equal(dupRes.status, 200);
    const dupData = dupRes.json() as { deduplicated: boolean; workflow: { id: string } };
    assert.equal(dupData.deduplicated, true);
    assert.equal(dupData.workflow.id, data.workflow.id);
  });

  it("verifies HMAC signatures on generic webhooks and rejects invalid signatures", async () => {
    const body = JSON.stringify({
      eventId: "evt-hmac-1",
      channel: "webhook",
      sender: "pagerduty",
      message: "Check GitHub status",
    });

    const badRes = await injectRequest(instance.app, {
      method: "POST",
      path: "/webhooks/generic",
      headers: {
        "Content-Type": "application/json",
        "X-OpsRelay-Signature": "sha256=deadbeef",
      },
      body,
    });
    assert.equal(badRes.status, 401);

    const validSig = `sha256=${computeHmacSha256("opsrelay-test-secret", body)}`;
    const goodRes = await injectRequest(instance.app, {
      method: "POST",
      path: "/webhooks/generic",
      headers: {
        "Content-Type": "application/json",
        "X-OpsRelay-Signature": validSig,
      },
      body,
    });
    assert.equal(goodRes.status, 202);
    const goodData = goodRes.json() as { ok: boolean; workflowId: string };
    assert.equal(goodData.ok, true);
    assert.ok(goodData.workflowId.startsWith("wf_"));

    // Wait briefly for queued job to complete before store closes in after()
    await instance.engine.waitForCompletion(goodData.workflowId, 5000);
  });

  it("verifies Slack signatures and handles Slack url_verification challenge", async () => {
    const body = JSON.stringify({
      type: "url_verification",
      challenge: "slack-challenge-xyz",
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v0=${computeHmacSha256("slack-test-secret", `v0:${ts}:${body}`)}`;

    const res = await injectRequest(instance.app, {
      method: "POST",
      path: "/webhooks/slack",
      headers: {
        "Content-Type": "application/json",
        "X-Slack-Request-Timestamp": ts,
        "X-Slack-Signature": sig,
      },
      body,
    });
    assert.equal(res.status, 200);
    const data = res.json() as { challenge: string };
    assert.equal(data.challenge, "slack-challenge-xyz");
  });

  it("reports health telemetry and integration circuit breaker states", async () => {
    const res = await injectRequest(instance.app, {
      method: "GET",
      path: "/api/v1/health",
    });
    assert.equal(res.status, 200);
    const data = res.json() as {
      status: string;
      stats: { completed: number };
      integrations: Array<{ provider: string; state: string }>;
    };
    assert.equal(data.status, "ok");
    assert.ok(data.stats.completed >= 2);
    assert.ok(data.integrations.some((i) => i.provider === "statuspage"));
    assert.ok(data.integrations.some((i) => i.provider === "github"));
    assert.ok(data.integrations.some((i) => i.provider === "osv"));
    assert.ok(data.integrations.some((i) => i.provider === "package-registry"));
  });
});
