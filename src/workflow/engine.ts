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
  private readonly queue: Array<{ id: string; attempts: number }> = [];
  private readonly timers = new Set<NodeJS.Timeout>();
  private stopping = false;
  private onIdle?: () => void;
  private activeWorkers = 0;

  constructor(
    private readonly store: OpsRelayStore,
    private readonly orchestrator: ClaudeBotOrchestrator,
    private readonly dispatcher: WebhookDispatcher,
    private readonly options: { concurrency: number; maxRetries: number }
  ) {
    super();
  }

  recover(): void {
    for (const row of this.store.recoverPending()) {
      if (row.status === "retrying") this.scheduleRetry(row);
      else this.queue.push({ id: row.id, attempts: row.attempts });
    }
    this.pump();
  }

  stop(onIdle: () => void): void {
    if (this.stopping) return;
    this.stopping = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    if (this.activeWorkers === 0) onIdle();
    else this.onIdle = onIdle;
  }

  private scheduleRetry(row: WorkflowRecord): void {
    if (this.stopping) return;
    const delay = Math.min(500 * 2 ** (row.attempts - 1), 4000);
    const remaining = Math.min(delay, Math.max(0, Date.parse(row.updatedAt) + delay - Date.now()));
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.stopping) return;
      this.queue.push({ id: row.id, attempts: row.attempts });
      this.pump();
    }, remaining);
    this.timers.add(timer);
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
    this.queue.push({ id, attempts: workflow.attempts });
    this.pump();

    return { workflow, deduplicated: false };
  }

  retryWorkflow(workflowId: string): WorkflowRecord | null {
    const wf = this.store.getWorkflow(workflowId);
    if (!wf) return null;
    // The backoff timer already owns the next attempt while retrying.
    if (wf.status === "running" || wf.status === "queued" || wf.status === "retrying") {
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
    this.queue.push({ id: workflowId, attempts: updated.attempts });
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
    while (!this.stopping && this.activeWorkers < this.options.concurrency && this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.activeWorkers += 1;
      void this.executeWorkflow(next.id, next.attempts).finally(() => {
        this.activeWorkers -= 1;
        if (this.activeWorkers === 0) this.onIdle?.();
        this.pump();
      });
    }
  }

  private async executeWorkflow(workflowId: string, previousAttempts: number): Promise<void> {
    const wf = this.store.claimAttempt(workflowId, previousAttempts);
    if (!wf) return;
    const attempt = wf.attempts;
    const start = Date.now();
    this.emit("workflow_updated", { workflow: wf });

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

        this.scheduleRetry(retrying);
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
