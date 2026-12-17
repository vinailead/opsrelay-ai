import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { ConversationMessage, TriageReport } from "../core/db.js";
import { logger } from "../core/logger.js";
import { SupportedVendor } from "../integrations/statuspage.js";
import { ToolExecutionTrace, ToolRegistry } from "./tools.js";

const triageOutputSchema = z.object({
  severity: z.enum(["P0", "P1", "P2", "P3", "INFO"]).default("P2"),
  headline: z.string().min(3),
  summary: z.string().min(5),
  rootCauseHypothesis: z.string().min(3),
  recommendedActions: z.array(z.string()).min(1).max(6),
  evidence: z
    .array(
      z.object({
        source: z.string(),
        finding: z.string(),
        status: z.enum(["ok", "warning", "critical"]),
      })
    )
    .default([]),
  replyText: z.string().min(3),
});

const SYSTEM_PROMPT = `You are OpsRelay AI, a senior Site Reliability & Support Triage bot.
Your job is to diagnose engineering incidents, dependency issues, and vendor outages by calling live external API tools, then produce a crisp, evidence-backed triage report.

Rules:
1. Always gather real evidence using the available tools before drawing conclusions.
   - Mentioned cloud vendors (github, cloudflare, vercel, npm, atlassian) -> call check_vendor_status.
   - Mentioned packages with versions (e.g. express@4.17.1, lodash 4.17.20, requests==2.25.0) -> call BOTH check_package_vulnerabilities AND lookup_package_registry.
   - Mentioned GitHub repos (owner/repo) -> call get_github_repo_overview and/or search_github_issues.
2. Never fabricate API findings. If an external API fails or returns an error, report it honestly in evidence.
3. Keep draft_or_create_github_issue confirmWrite=false unless the user explicitly asked to open a live ticket.
4. Once you have gathered sufficient evidence, respond with ONLY a valid JSON object matching this schema (no markdown fences):
{
  "severity": "P0" | "P1" | "P2" | "P3" | "INFO",
  "headline": "Short crisp title (<= 100 chars)",
  "summary": "2-3 sentence executive summary citing the live API checks",
  "rootCauseHypothesis": "Most likely cause based on evidence",
  "recommendedActions": ["Action 1", "Action 2", "Action 3"],
  "evidence": [
    { "source": "Vendor Status / OSV.dev / GitHub / npm", "finding": "Concrete fact", "status": "ok" | "warning" | "critical" }
  ],
  "replyText": "Concise, helpful bot response formatted cleanly for chat/Slack."
}`;

export interface OrchestratorCallbacks {
  onStep?: (step: {
    stepType: "claude_turn" | "tool_call" | "error";
    name: string;
    status: "ok" | "error" | "cached" | "info";
    latencyMs?: number;
    input?: unknown;
    output?: unknown;
  }) => void;
}

export interface OrchestratorConfig {
  anthropicApiKey: string;
  model: string;
  maxTokens: number;
  maxToolIterations: number;
}

export class ClaudeBotOrchestrator {
  private runtimeApiKey: string;
  private runtimeModel: string;

  constructor(
    private readonly config: OrchestratorConfig,
    private readonly tools: ToolRegistry
  ) {
    this.runtimeApiKey = config.anthropicApiKey;
    this.runtimeModel = config.model;
  }

  getModeInfo(): {
    mode: "claude-live" | "simulated-live-apis";
    model: string;
    hasApiKey: boolean;
  } {
    const hasKey = Boolean(this.runtimeApiKey);
    return {
      mode: hasKey ? "claude-live" : "simulated-live-apis",
      model: hasKey ? this.runtimeModel : "opsrelay-rule-orchestrator-v1",
      hasApiKey: hasKey,
    };
  }

  updateRuntimeCredentials(input: { apiKey?: string; model?: string }): void {
    if (input.apiKey !== undefined) {
      this.runtimeApiKey = input.apiKey.trim();
    }
    if (input.model !== undefined && input.model.trim()) {
      this.runtimeModel = input.model.trim();
    }
  }

  async triage(input: {
    message: string;
    history: ConversationMessage[];
    callbacks?: OrchestratorCallbacks;
  }): Promise<TriageReport> {
    if (this.runtimeApiKey) {
      try {
        return await this.runLiveClaudeLoop(input);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("Claude API error, falling back gracefully", { error: msg });
        input.callbacks?.onStep?.({
          stepType: "error",
          name: "claude_api_fallback",
          status: "error",
          output: { error: msg, fallback: "simulated-live-apis" },
        });
        const fallback = await this.runSimulatedOrchestrator(input);
        fallback.summary = `[Fallback after Claude API error: ${msg}] ${fallback.summary}`;
        return fallback;
      }
    }

    return this.runSimulatedOrchestrator(input);
  }

  private async runLiveClaudeLoop(input: {
    message: string;
    history: ConversationMessage[];
    callbacks?: OrchestratorCallbacks;
  }): Promise<TriageReport> {
    const client = new Anthropic({ apiKey: this.runtimeApiKey });

    const messages: Anthropic.MessageParam[] = [
      ...input.history.slice(-6).map((m) => ({
        role: m.role,
        content: m.content,
      })),
      { role: "user", content: input.message },
    ];

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let finalText = "";
    const toolTraces: ToolExecutionTrace[] = [];

    for (let iter = 1; iter <= this.config.maxToolIterations; iter++) {
      const turnStart = Date.now();
      const response = await client.messages.create({
        model: this.runtimeModel,
        max_tokens: this.config.maxTokens,
        system: SYSTEM_PROMPT,
        tools: this.tools.getToolDefinitions(),
        messages,
      });

      totalInputTokens += response.usage?.input_tokens ?? 0;
      totalOutputTokens += response.usage?.output_tokens ?? 0;

      input.callbacks?.onStep?.({
        stepType: "claude_turn",
        name: `claude_turn_${iter}`,
        status: "ok",
        latencyMs: Date.now() - turnStart,
        output: {
          stopReason: response.stop_reason,
          inputTokens: response.usage?.input_tokens ?? 0,
          outputTokens: response.usage?.output_tokens ?? 0,
        },
      });

      const toolUses = response.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use"
      );
      const textBlocks = response.content.filter(
        (b): b is Anthropic.TextBlock => b.type === "text"
      );

      if (textBlocks.length > 0) {
        finalText = textBlocks.map((b) => b.text).join("\n").trim();
      }

      if (toolUses.length === 0 || response.stop_reason !== "tool_use") {
        break;
      }

      messages.push({ role: "assistant", content: response.content });

      // Execute all requested external API tool calls concurrently for low latency
      const traces = await Promise.all(
        toolUses.map((tu) => this.tools.execute(tu.name, tu.input))
      );

      const toolResults: Anthropic.ToolResultBlockParam[] = toolUses.map((tu, idx) => {
        const trace = traces[idx];
        toolTraces.push(trace);
        input.callbacks?.onStep?.({
          stepType: "tool_call",
          name: trace.toolName,
          status: trace.ok ? (trace.cached ? "cached" : "ok") : "error",
          latencyMs: trace.latencyMs,
          input: trace.input,
          output: trace.output,
        });

        return {
          type: "tool_result",
          tool_use_id: tu.id,
          content: JSON.stringify(trace.output),
          is_error: !trace.ok,
        };
      });

      messages.push({ role: "user", content: toolResults });
    }

    const parsed = this.parseStructuredReport(finalText, toolTraces);
    return {
      ...parsed,
      orchestratorMode: "claude-live",
      model: this.runtimeModel,
      usage: {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
      },
    };
  }

  private parseStructuredReport(
    rawText: string,
    traces: ToolExecutionTrace[]
  ): Omit<TriageReport, "orchestratorMode" | "model" | "usage"> {
    const cleaned = rawText
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    const jsonStart = cleaned.indexOf("{");
    const jsonEnd = cleaned.lastIndexOf("}");
    if (jsonStart !== -1 && jsonEnd > jsonStart) {
      try {
        const candidate = JSON.parse(cleaned.slice(jsonStart, jsonEnd + 1));
        const validated = triageOutputSchema.safeParse(candidate);
        if (validated.success) {
          return validated.data;
        }
      } catch {
        // Fall through to structured wrap of raw Claude text
      }
    }

    return {
      severity: "INFO",
      headline: "Claude Triage Analysis Complete",
      summary: rawText.slice(0, 400) || "Completed diagnostic workflow.",
      rootCauseHypothesis: "See detailed response and cited external API checks.",
      recommendedActions: [
        "Review the cited API findings in the workflow trace.",
        "Escalate to on-call engineering if symptoms persist.",
      ],
      evidence: traces.map((t) => ({
        source: t.toolName,
        finding: t.ok ? "API query succeeded" : "API query returned an error",
        status: t.ok ? "ok" : "warning",
      })),
      replyText: rawText || "Diagnostic checks completed.",
    };
  }

  /**
   * Deterministic multi-API orchestrator used when ANTHROPIC_API_KEY is not configured.
   * Parses vendors, packages, and GitHub repositories from the prompt and executes
   * the exact same LIVE external API tools so the full platform can be exercised out of the box.
   */
  private async runSimulatedOrchestrator(input: {
    message: string;
    callbacks?: OrchestratorCallbacks;
  }): Promise<TriageReport> {
    const text = input.message;
    const lower = text.toLowerCase();
    const plannedCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

    // 1. Detect cloud vendors
    const vendors: SupportedVendor[] = ["github", "cloudflare", "vercel", "npm", "atlassian"];
    const matchedVendors = vendors.filter((v) => lower.includes(v));
    for (const vendor of matchedVendors) {
      plannedCalls.push({ name: "check_vendor_status", args: { vendor } });
    }

    // 2. Detect packages like express@4.17.1, lodash@4.17.20, axios@0.21.1, requests==2.25.0
    const npmPkgRegex = /\b([a-z0-9][a-z0-9._-]{1,40})@(\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?)\b/gi;
    const pypiPkgRegex = /\b([a-z0-9][a-z0-9._-]{1,40})==(\d+\.\d+(?:\.\d+)?)\b/gi;
    const seenPackages = new Set<string>();

    for (const match of text.matchAll(npmPkgRegex)) {
      const pkg = match[1].toLowerCase();
      const ver = match[2];
      const key = `npm:${pkg}@${ver}`;
      if (!seenPackages.has(key)) {
        seenPackages.add(key);
        plannedCalls.push({
          name: "check_package_vulnerabilities",
          args: { packageName: pkg, ecosystem: "npm", version: ver },
        });
        plannedCalls.push({
          name: "lookup_package_registry",
          args: { registry: "npm", packageName: pkg, currentVersion: ver },
        });
      }
    }

    for (const match of text.matchAll(pypiPkgRegex)) {
      const pkg = match[1].toLowerCase();
      const ver = match[2];
      const key = `pypi:${pkg}==${ver}`;
      if (!seenPackages.has(key)) {
        seenPackages.add(key);
        plannedCalls.push({
          name: "check_package_vulnerabilities",
          args: { packageName: pkg, ecosystem: "PyPI", version: ver },
        });
        plannedCalls.push({
          name: "lookup_package_registry",
          args: { registry: "pypi", packageName: pkg, currentVersion: ver },
        });
      }
    }

    // 3. Detect GitHub owner/repo references (avoid matching URLs or mime types)
    const repoRegex = /\b([a-zA-Z0-9_.-]{2,39}\/[a-zA-Z0-9_.-]{2,60})\b/g;
    const seenRepos = new Set<string>();
    const ignoredPrefixes = new Set(["api", "v1", "v2", "http", "https", "application", "text"]);
    for (const match of text.matchAll(repoRegex)) {
      const repo = match[1];
      const [owner] = repo.split("/");
      if (
        !ignoredPrefixes.has(owner.toLowerCase()) &&
        !repo.includes("..") &&
        !seenRepos.has(repo.toLowerCase())
      ) {
        seenRepos.add(repo.toLowerCase());
        plannedCalls.push({ name: "get_github_repo_overview", args: { repo } });

        const keywordMatch = lower.match(/\b(502|503|500|timeout|memory|crash|ssl|auth|cors|rate|bug|error)\b/);
        plannedCalls.push({
          name: "search_github_issues",
          args: { repo, query: keywordMatch ? keywordMatch[1] : "", state: "open" },
        });
      }
    }

    // Default diagnostic sweep if the user asked a general status question
    if (plannedCalls.length === 0) {
      plannedCalls.push({ name: "check_vendor_status", args: { vendor: "github" } });
      plannedCalls.push({ name: "check_vendor_status", args: { vendor: "cloudflare" } });
    }

    input.callbacks?.onStep?.({
      stepType: "claude_turn",
      name: "simulated_planner_turn",
      status: "info",
      latencyMs: 2,
      output: {
        mode: "simulated-live-apis",
        plannedTools: plannedCalls.map((c) => c.name),
        note: "Set ANTHROPIC_API_KEY for full Claude AI reasoning.",
      },
    });

    const traces = await Promise.all(
      plannedCalls.slice(0, 8).map((c) => this.tools.execute(c.name, c.args))
    );

    const evidence: TriageReport["evidence"] = [];
    const actions: string[] = [];
    let severity: TriageReport["severity"] = "INFO";
    let criticalCount = 0;
    let warningCount = 0;

    for (const trace of traces) {
      input.callbacks?.onStep?.({
        stepType: "tool_call",
        name: trace.toolName,
        status: trace.ok ? (trace.cached ? "cached" : "ok") : "error",
        latencyMs: trace.latencyMs,
        input: trace.input,
        output: trace.output,
      });

      const out = trace.output as Record<string, unknown>;
      if (!trace.ok) {
        warningCount += 1;
        evidence.push({
          source: trace.toolName,
          finding: `Upstream call failed: ${String(out.error || "Unknown error")}`,
          status: "warning",
        });
        continue;
      }

      if (trace.toolName === "check_vendor_status") {
        const indicator = String(out.indicator || "none");
        const displayName = String(out.displayName || trace.input.vendor);
        const incidents = (out.activeIncidents as unknown[]) || [];
        const degraded = (out.degradedComponents as unknown[]) || [];
        const isCritical = indicator === "critical" || indicator === "major";
        const isWarn = indicator === "minor" || degraded.length > 0 || incidents.length > 0;
        if (isCritical) criticalCount += 1;
        else if (isWarn) warningCount += 1;

        evidence.push({
          source: `Statuspage (${displayName})`,
          finding: `${String(out.description)} — ${incidents.length} active incident(s), ${degraded.length} degraded component(s).`,
          status: isCritical ? "critical" : isWarn ? "warning" : "ok",
        });
        if (isCritical || isWarn) {
          actions.push(
            `Monitor ${displayName} status page and activate vendor failover / circuit breakers if error rates spike.`
          );
        }
      } else if (trace.toolName === "check_package_vulnerabilities") {
        const count = Number(out.vulnerabilityCount ?? 0);
        const pkgLabel = `${String(out.packageName)}${out.version ? `@${String(out.version)}` : ""}`;
        const vulns = (out.vulnerabilities as Array<{ id: string; aliases: string[]; fixedVersions: string[] }>) || [];
        if (count > 0) {
          criticalCount += 1;
          const topIds = vulns
            .slice(0, 3)
            .map((v) => v.aliases[0] || v.id)
            .join(", ");
          const fixVer = vulns.find((v) => v.fixedVersions.length > 0)?.fixedVersions[0];
          evidence.push({
            source: `OSV.dev (${pkgLabel})`,
            finding: `Found ${count} known vulnerability(ies): ${topIds}${fixVer ? ` (fixed in ${fixVer}+)` : ""}.`,
            status: "critical",
          });
          actions.push(
            `Upgrade ${String(out.packageName)} immediately${fixVer ? ` to >= ${fixVer}` : ""} to remediate ${count} OSV advisory(ies).`
          );
        } else {
          evidence.push({
            source: `OSV.dev (${pkgLabel})`,
            finding: "0 known vulnerabilities reported in OSV database.",
            status: "ok",
          });
        }
      } else if (trace.toolName === "lookup_package_registry") {
        const pkg = String(out.packageName);
        const latest = String(out.latestVersion || "unknown");
        const outdated = Boolean(out.isOutdated);
        const deprecated = out.deprecated ? String(out.deprecated) : null;
        if (deprecated || outdated) warningCount += 1;
        evidence.push({
          source: `${String(out.registry).toUpperCase()} Registry (${pkg})`,
          finding: `Latest version is ${latest}${out.requestedVersion ? ` (deployed: ${String(out.requestedVersion)})` : ""}${deprecated ? ` — DEPRECATED: ${deprecated}` : ""}.`,
          status: deprecated ? "critical" : outdated ? "warning" : "ok",
        });
        if (outdated) {
          actions.push(`Plan upgrade of ${pkg} from ${String(out.requestedVersion)} to latest stable ${latest}.`);
        }
      } else if (trace.toolName === "get_github_repo_overview") {
        const rel = out.latestRelease as { tagName?: string } | null;
        evidence.push({
          source: `GitHub (${String(out.repo)})`,
          finding: `${Number(out.stars ?? 0).toLocaleString()} stars, ${Number(out.openIssuesCount ?? 0).toLocaleString()} open issues, latest release: ${rel?.tagName ?? "none"}.`,
          status: out.archived ? "warning" : "ok",
        });
      } else if (trace.toolName === "search_github_issues") {
        const total = Number(out.totalCount ?? 0);
        const issues = (out.issues as Array<{ number: number; title: string }>) || [];
        const top = issues[0] ? ` Top match: #${issues[0].number} "${issues[0].title}"` : "";
        evidence.push({
          source: `GitHub Issues (${String(out.repo)})`,
          finding: `${total} matching open issue(s).${top}`,
          status: total > 0 ? "warning" : "ok",
        });
        if (issues[0]) {
          actions.push(
            `Inspect GitHub issue #${issues[0].number} in ${String(out.repo)} for workarounds or regression context.`
          );
        }
      }
    }

    if (criticalCount > 0) severity = "P1";
    else if (warningCount > 0) severity = "P2";
    else severity = "INFO";

    if (actions.length === 0) {
      actions.push("All queried external services and dependencies appear healthy; inspect application-level logs and metrics.");
    }

    const headline =
      criticalCount > 0
        ? `Action Required: ${criticalCount} critical finding(s) across ${traces.length} live API checks`
        : warningCount > 0
          ? `Warnings Detected: ${warningCount} advisory/degradation signal(s) found`
          : `All Clear: ${traces.length} live external API checks passed`;

    const summary = `Executed ${traces.length} live external API check(s) across ${
      new Set(traces.map((t) => t.toolName)).size
    } integration(s). Found ${criticalCount} critical issue(s) and ${warningCount} warning(s).`;

    const rootCauseHypothesis =
      criticalCount > 0
        ? "Critical security vulnerability or major vendor degradation detected in upstream telemetry."
        : warningCount > 0
          ? "Outdated dependency, open upstream bug, or minor vendor issue may be contributing to the reported symptoms."
          : "No upstream vendor outage or known CVE detected; issue is likely isolated to internal configuration or application code.";

    const replyText = [
      `[${severity}] ${headline}`,
      "",
      summary,
      "",
      "Key Findings:",
      ...evidence.map((e) => `• ${e.source}: ${e.finding}`),
      "",
      "Recommended Next Steps:",
      ...actions.map((a, idx) => `${idx + 1}. ${a}`),
    ].join("\n");

    return {
      severity,
      headline,
      summary,
      rootCauseHypothesis,
      recommendedActions: actions,
      evidence,
      replyText,
      orchestratorMode: "simulated-live-apis",
      model: "opsrelay-rule-orchestrator-v1",
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
}
