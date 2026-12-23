import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type WorkflowStatus = "queued" | "running" | "retrying" | "completed" | "failed";
export type ChannelType = "web" | "api" | "slack" | "discord" | "webhook";

export interface TriageReport {
  severity: "P0" | "P1" | "P2" | "P3" | "INFO";
  headline: string;
  summary: string;
  rootCauseHypothesis: string;
  recommendedActions: string[];
  evidence: Array<{
    source: string;
    finding: string;
    status: "ok" | "warning" | "critical";
  }>;
  replyText: string;
  orchestratorMode: "claude-live" | "simulated-live-apis";
  model: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
}

export interface WorkflowRecord {
  id: string;
  idempotencyKey: string | null;
  sessionId: string;
  channel: ChannelType;
  sender: string;
  message: string;
  replyTargetUrl: string | null;
  status: WorkflowStatus;
  attempts: number;
  maxRetries: number;
  result: TriageReport | null;
  error: string | null;
  durationMs: number | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface WorkflowStepRecord {
  id: number;
  workflowId: string;
  stepType: "lifecycle" | "claude_turn" | "tool_call" | "outbound_delivery" | "error";
  name: string;
  status: "ok" | "error" | "cached" | "info";
  latencyMs: number | null;
  inputJson: string | null;
  outputJson: string | null;
  createdAt: string;
}

export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}

export class OpsRelayStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        session_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        sender TEXT NOT NULL,
        message TEXT NOT NULL,
        reply_target_url TEXT,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 2,
        result_json TEXT,
        error TEXT,
        duration_ms INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_workflows_created_at ON workflows(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_workflows_status ON workflows(status);
      CREATE INDEX IF NOT EXISTS idx_workflows_session ON workflows(session_id);

      CREATE TABLE IF NOT EXISTS workflow_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
        step_type TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        latency_ms INTEGER,
        input_json TEXT,
        output_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_steps_workflow ON workflow_steps(workflow_id, id);

      CREATE TABLE IF NOT EXISTS conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_session ON conversations(session_id, id);
    `);
  }

  close(): void {
    this.db.close();
  }

  findByIdempotencyKey(key: string): WorkflowRecord | null {
    const row = this.db
      .prepare("SELECT * FROM workflows WHERE idempotency_key = ?")
      .get(key) as Record<string, unknown> | undefined;
    return row ? this.mapWorkflow(row) : null;
  }

  createWorkflow(input: {
    id: string;
    idempotencyKey?: string | null;
    sessionId: string;
    channel: ChannelType;
    sender: string;
    message: string;
    replyTargetUrl?: string | null;
    maxRetries: number;
  }): WorkflowRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workflows (
          id, idempotency_key, session_id, channel, sender, message,
          reply_target_url, status, attempts, max_retries, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)`
      )
      .run(
        input.id,
        input.idempotencyKey ?? null,
        input.sessionId,
        input.channel,
        input.sender,
        input.message,
        input.replyTargetUrl ?? null,
        input.maxRetries,
        now,
        now
      );
    return this.getWorkflow(input.id)!;
  }

  getWorkflow(id: string): WorkflowRecord | null {
    const row = this.db
      .prepare("SELECT * FROM workflows WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapWorkflow(row) : null;
  }

  // One process owns a database. Never automatically re-send an interrupted
  // attempt, since it may already have reached an external delivery target.
  recoverPending(): WorkflowRecord[] {
    const now = new Date().toISOString();
    this.db.prepare(
      `UPDATE workflows SET status = 'failed', completed_at = ?, updated_at = ?, error = ?
       WHERE status = 'running'`
    ).run(now, now, "Worker interrupted. Check prior side effects before manually retrying.");
    const rows = this.db.prepare(
      "SELECT * FROM workflows WHERE status IN ('queued', 'retrying') ORDER BY created_at, rowid"
    ).all() as Record<string, unknown>[];
    return rows.map(row => this.mapWorkflow(row));
  }

  claimAttempt(id: string, previousAttempts: number): WorkflowRecord | null {
    const row = this.db.prepare(
      `UPDATE workflows SET status = 'running', attempts = attempts + 1, error = NULL, updated_at = ?
       WHERE id = ? AND attempts = ? AND status IN ('queued', 'retrying') RETURNING *`
    ).get(new Date().toISOString(), id, previousAttempts) as Record<string, unknown> | undefined;
    return row ? this.mapWorkflow(row) : null;
  }

  listWorkflows(limit = 30): WorkflowRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM workflows ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapWorkflow(r));
  }

  updateWorkflow(
    id: string,
    patch: {
      status?: WorkflowStatus;
      attempts?: number;
      result?: TriageReport | null;
      error?: string | null;
      durationMs?: number | null;
      completedAt?: string | null;
    }
  ): WorkflowRecord | null {
    const current = this.getWorkflow(id);
    if (!current) return null;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE workflows
         SET status = ?, attempts = ?, result_json = ?, error = ?, duration_ms = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`
      )
      .run(
        patch.status ?? current.status,
        patch.attempts ?? current.attempts,
        patch.result !== undefined
          ? patch.result
            ? JSON.stringify(patch.result)
            : null
          : current.result
            ? JSON.stringify(current.result)
            : null,
        patch.error !== undefined ? patch.error : current.error,
        patch.durationMs !== undefined ? patch.durationMs : current.durationMs,
        now,
        patch.completedAt !== undefined ? patch.completedAt : current.completedAt,
        id
      );

    return this.getWorkflow(id);
  }

  addStep(input: {
    workflowId: string;
    stepType: WorkflowStepRecord["stepType"];
    name: string;
    status: WorkflowStepRecord["status"];
    latencyMs?: number | null;
    input?: unknown;
    output?: unknown;
  }): WorkflowStepRecord {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO workflow_steps (
          workflow_id, step_type, name, status, latency_ms, input_json, output_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.workflowId,
        input.stepType,
        input.name,
        input.status,
        input.latencyMs ?? null,
        input.input !== undefined ? JSON.stringify(input.input) : null,
        input.output !== undefined ? JSON.stringify(input.output) : null,
        now
      );

    return {
      id: Number(res.lastInsertRowid),
      workflowId: input.workflowId,
      stepType: input.stepType,
      name: input.name,
      status: input.status,
      latencyMs: input.latencyMs ?? null,
      inputJson: input.input !== undefined ? JSON.stringify(input.input) : null,
      outputJson: input.output !== undefined ? JSON.stringify(input.output) : null,
      createdAt: now,
    };
  }

  getSteps(workflowId: string): WorkflowStepRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM workflow_steps WHERE workflow_id = ? ORDER BY id ASC")
      .all(workflowId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      workflowId: String(r.workflow_id),
      stepType: r.step_type as WorkflowStepRecord["stepType"],
      name: String(r.name),
      status: r.status as WorkflowStepRecord["status"],
      latencyMs: r.latency_ms !== null ? Number(r.latency_ms) : null,
      inputJson: r.input_json !== null ? String(r.input_json) : null,
      outputJson: r.output_json !== null ? String(r.output_json) : null,
      createdAt: String(r.created_at),
    }));
  }

  appendConversation(sessionId: string, role: "user" | "assistant", content: string): void {
    this.db
      .prepare(
        "INSERT INTO conversations (session_id, role, content, created_at) VALUES (?, ?, ?, ?)"
      )
      .run(sessionId, role, content, new Date().toISOString());
  }

  getConversationHistory(sessionId: string, limit = 10): ConversationMessage[] {
    const rows = this.db
      .prepare(
        `SELECT role, content, created_at FROM (
           SELECT id, role, content, created_at FROM conversations
           WHERE session_id = ?
           ORDER BY id DESC LIMIT ?
         ) ORDER BY id ASC`
      )
      .all(sessionId, limit) as Record<string, unknown>[];

    return rows.map((r) => ({
      role: r.role as "user" | "assistant",
      content: String(r.content),
      createdAt: String(r.created_at),
    }));
  }

  getStats(): {
    total: number;
    completed: number;
    failed: number;
    queuedOrRunning: number;
    avgDurationMs: number;
  } {
    const row = this.db
      .prepare(
        `SELECT
          COUNT(*) as total,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
          SUM(CASE WHEN status IN ('queued', 'running', 'retrying') THEN 1 ELSE 0 END) as active,
          AVG(CASE WHEN duration_ms IS NOT NULL THEN duration_ms END) as avg_duration
         FROM workflows`
      )
      .get() as Record<string, unknown>;

    return {
      total: Number(row.total ?? 0),
      completed: Number(row.completed ?? 0),
      failed: Number(row.failed ?? 0),
      queuedOrRunning: Number(row.active ?? 0),
      avgDurationMs: Math.round(Number(row.avg_duration ?? 0)),
    };
  }

  private mapWorkflow(row: Record<string, unknown>): WorkflowRecord {
    return {
      id: String(row.id),
      idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
      sessionId: String(row.session_id),
      channel: row.channel as ChannelType,
      sender: String(row.sender),
      message: String(row.message),
      replyTargetUrl: row.reply_target_url ? String(row.reply_target_url) : null,
      status: row.status as WorkflowStatus,
      attempts: Number(row.attempts ?? 0),
      maxRetries: Number(row.max_retries ?? 2),
      result: row.result_json ? (JSON.parse(String(row.result_json)) as TriageReport) : null,
      error: row.error ? String(row.error) : null,
      durationMs: row.duration_ms !== null ? Number(row.duration_ms) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
    };
  }
}
