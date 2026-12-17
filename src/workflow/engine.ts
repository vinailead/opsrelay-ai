import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { ClaudeBotOrchestrator } from "../ai/orchestrator.js";
import {
  ChannelType,
  OpsRelayStore,
  WorkflowRecord,
  WorkflowStepRecord,
} from "../core/db.js";
import { logger } from "../core/logger.js";
import { WebhookDispatcher } from "../integrations/webhooks.js";

export interface EnqueueWorkflowInput {
  message: string;
  sessionId?: string;
  channel?: ChannelType;
  sender?: string;
  idempotencyKey?: string;
  replyTargetUrl?: string;
}

export interface EnqueueResult {
  workflow: WorkflowRecord;
  deduplicated: boolean;
}

export interface WorkflowEngineEvents {
  workflow_updated: { workflow: WorkflowRecord };
  step_added: { workflowId: string; step: WorkflowStepRecord };
}

export class WorkflowEngine extends EventEmitter {
  private readonly queue: string[] = [];
  private activeWorkers = 0;

  constructor(
    private readonly store: OpsRelayStore,
    private readonly orchestrator: ClaudeBotOrchestrator,
    private readonly dispatcher: WebhookDispatcher,
    private readonly options: { concurrency: number; maxRetries: number }
  ) {
    super();
  }

  enqueue(input: EnqueueWorkflowInput): EnqueueResult {
    if (input.idempotencyKey) {
      const existing = this.store.findByIdempotencyKey(input.idempotencyKey);
      if (existing) {
        return { workflow: existing, deduplicated: true };
      }
    }

    const id = `wf_${crypto.randomBytes(6).toString("hex")}`;
    const workflow = this.store.createWorkflow({
      id,
      idempotencyKey: input.idempotencyKey ?? null,
      sessionId: input.sessionId?.trim() || `sess_${crypto.randomBytes(4).toString("hex")}`,
      channel: input.channel ?? "api",
      sender: input.sender?.trim() || "operator",
      message: input.message.trim(),
      replyTargetUrl: input.replyTargetUrl?.trim() || null,
      maxRetries: this.options.maxRetries,
    });

    this.recordStep(id, {
      stepType: "lifecycle",
      name: "workflow_queued",
      status: "info",
      input: { channel: workflow.channel, sender: workflow.sender, sessionId: workflow.sessionId },
    });

    this.emit("workflow_updated", { workflow });
    this.queue.push(id);
    this.pump();

    return { workflow, deduplicated: false };
  }

  retryWorkflow(workflowId: string): WorkflowRecord | null {
    const wf = this.store.getWorkflow(workflowId);
    if (!wf) return null;
    if (wf.status === "running" || wf.status === "queued") {
      return wf;
    }

    const updated = this.store.updateWorkflow(workflowId, {
      status: "queued",
      error: null,
      completedAt: null,
    })!;

    this.recordStep(workflowId, {
      stepType: "lifecycle",
      name: "manual_retry_queued",
      status: "info",
    });

    this.emit("workflow_updated", { workflow: updated });
    this.queue.push(workflowId);
    this.pump();
    return updated;
  }

  getQueueDepth(): { queued: number; activeWorkers: number; concurrency: number } {
    return {
      queued: this.queue.length,
      activeWorkers: this.activeWorkers,
      concurrency: this.options.concurrency,
    };
  }

  async waitForCompletion(workflowId: string, timeoutMs = 20_000): Promise<WorkflowRecord | null> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const wf = this.store.getWorkflow(workflowId);
      if (!wf) return null;
      if (wf.status === "completed" || wf.status === "failed") {
        return wf;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    return this.store.getWorkflow(workflowId);
  }

  private pump(): void {
    while (this.activeWorkers < this.options.concurrency && this.queue.length > 0) {
      const nextId = this.queue.shift()!;
      this.activeWorkers += 1;
      void this.executeWorkflow(nextId).finally(() => {
        this.activeWorkers -= 1;
        this.pump();
      });
    }
  }

  private async executeWorkflow(workflowId: string): Promise<void> {
    const wf = this.store.getWorkflow(workflowId);
    if (!wf) return;

    const attempt = wf.attempts + 1;
    const start = Date.now();

    const running = this.store.updateWorkflow(workflowId, {
      status: "running",
      attempts: attempt,
      error: null,
    })!;
    this.emit("workflow_updated", { workflow: running });

    this.recordStep(workflowId, {
      stepType: "lifecycle",
      name: `worker_started_attempt_${attempt}`,
      status: "info",
    });

    try {
      const history = this.store.getConversationHistory(wf.sessionId, 8);
      const report = await this.orchestrator.triage({
        message: wf.message,
        history,
        callbacks: {
          onStep: (s) => this.recordStep(workflowId, s),
        },
      });

      this.store.appendConversation(wf.sessionId, "user", wf.message);
      this.store.appendConversation(wf.sessionId, "assistant", report.replyText);

      // Outbound channel webhook dispatch (Slack / Discord / custom webhook)
      const delivery = await this.dispatcher.dispatchReply({
        workflowId,
        channel: wf.channel,
        replyTargetUrl: wf.replyTargetUrl,
        report,
      });

      if (delivery.target !== "none") {
        this.recordStep(workflowId, {
          stepType: "outbound_delivery",
          name: `dispatch_${delivery.target}`,
          status: delivery.ok ? "ok" : "error",
          latencyMs: delivery.latencyMs,
          output: delivery,
        });
      }

      const durationMs = Date.now() - start;
      const completed = this.store.updateWorkflow(workflowId, {
        status: "completed",
        result: report,
        error: null,
        durationMs,
        completedAt: new Date().toISOString(),
      })!;

      this.recordStep(workflowId, {
        stepType: "lifecycle",
        name: "workflow_completed",
        status: "ok",
        latencyMs: durationMs,
        output: { severity: report.severity, mode: report.orchestratorMode },
      });

      this.emit("workflow_updated", { workflow: completed });
      logger.info("Workflow completed", {
        workflowId,
        severity: report.severity,
        durationMs,
        mode: report.orchestratorMode,
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const durationMs = Date.now() - start;

      this.recordStep(workflowId, {
        stepType: "error",
        name: `attempt_${attempt}_failed`,
        status: "error",
        latencyMs: durationMs,
        output: { error: errorMessage },
      });

      if (attempt <= wf.maxRetries) {
        const retrying = this.store.updateWorkflow(workflowId, {
          status: "retrying",
          error: errorMessage,
        })!;
        this.emit("workflow_updated", { workflow: retrying });

        const delayMs = Math.min(500 * 2 ** (attempt - 1), 4000);
        setTimeout(() => {
          this.queue.push(workflowId);
          this.pump();
        }, delayMs);
      } else {
        const failed = this.store.updateWorkflow(workflowId, {
          status: "failed",
          error: errorMessage,
          durationMs,
          completedAt: new Date().toISOString(),
        })!;
        this.emit("workflow_updated", { workflow: failed });
        logger.error("Workflow exhausted retries", { workflowId, error: errorMessage });
      }
    }
  }

  private recordStep(
    workflowId: string,
    step: {
      stepType: WorkflowStepRecord["stepType"];
      name: string;
      status: WorkflowStepRecord["status"];
      latencyMs?: number;
      input?: unknown;
      output?: unknown;
    }
  ): void {
    const saved = this.store.addStep({ workflowId, ...step });
    this.emit("step_added", { workflowId, step: saved });
  }
}
