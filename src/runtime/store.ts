import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface LogEntry {
  ts: string;
  level: "info" | "error";
  message: string;
  data?: unknown;
}

export interface RunRecord {
  id: string;
  workflowId: string;
  trigger: "cli" | "webhook" | "cron" | "mcp";
  status: "ok" | "error" | "timeout";
  dryRun: boolean;
  input: unknown;
  output: unknown;
  error: string | null;
  logs: LogEntry[];
  durationMs: number;
  createdAt: string;
}

export class SlingrunStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.init();
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv_state (
        workflow_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workflow_id, key)
      );

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        dry_run INTEGER NOT NULL,
        input_json TEXT NOT NULL,
        output_json TEXT,
        error TEXT,
        logs_json TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_runs_workflow_created
        ON runs (workflow_id, created_at DESC);
    `);
  }

  getState<T = unknown>(workflowId: string, key: string): T | null {
    const row = this.db
      .prepare("SELECT value_json FROM kv_state WHERE workflow_id = ? AND key = ?")
      .get(workflowId, key) as { value_json: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.value_json) as T;
  }

  setState(workflowId: string, key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO kv_state (workflow_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workflow_id, key)
         DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(workflowId, key, JSON.stringify(value), new Date().toISOString());
  }

  deleteState(workflowId: string, key: string): void {
    this.db
      .prepare("DELETE FROM kv_state WHERE workflow_id = ? AND key = ?")
      .run(workflowId, key);
  }

  recordRun(run: RunRecord): void {
    this.db
      .prepare(
        `INSERT INTO runs (
           id, workflow_id, trigger, status, dry_run,
           input_json, output_json, error, logs_json, duration_ms, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.workflowId,
        run.trigger,
        run.status,
        run.dryRun ? 1 : 0,
        JSON.stringify(run.input ?? {}),
        run.output === undefined ? null : JSON.stringify(run.output),
        run.error,
        JSON.stringify(run.logs),
        run.durationMs,
        run.createdAt,
      );
  }

  listRuns(options: { workflowId?: string; limit?: number } = {}): RunRecord[] {
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 200);
    const rows = options.workflowId
      ? (this.db
          .prepare(
            "SELECT * FROM runs WHERE workflow_id = ? ORDER BY created_at DESC LIMIT ?",
          )
          .all(options.workflowId, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?")
          .all(limit) as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      id: String(r.id),
      workflowId: String(r.workflow_id),
      trigger: r.trigger as RunRecord["trigger"],
      status: r.status as RunRecord["status"],
      dryRun: Boolean(r.dry_run),
      input: JSON.parse(String(r.input_json)),
      output: r.output_json == null ? null : JSON.parse(String(r.output_json)),
      error: r.error == null ? null : String(r.error),
      logs: JSON.parse(String(r.logs_json)) as LogEntry[],
      durationMs: Number(r.duration_ms),
      createdAt: String(r.created_at),
    }));
  }

  close(): void {
    this.db.close();
  }
}
