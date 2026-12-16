import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonSchema, WorkflowTrigger } from "../sdk/index.ts";
import type { LogEntry, RunRecord, SlingrunStore } from "./store.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = realpathSync(resolve(__dirname, "../.."));
const WORKER_PATH = resolve(__dirname, "./worker.ts");

export interface WorkflowMetadata {
  id: string;
  description: string;
  trigger: WorkflowTrigger;
  inputSchema: JsonSchema;
  timeoutMs: number;
  filePath: string;
}

export interface ExecuteOptions {
  filePath: string;
  workflowId?: string;
  input?: unknown;
  dryRun?: boolean;
  trigger?: RunRecord["trigger"];
  timeoutMs?: number;
  store?: SlingrunStore;
}

function buildSandboxArgs(workflowFilePath: string): string[] {
  const wfDir = realpathSync(dirname(resolve(workflowFilePath)));
  const allowedReads = Array.from(new Set([PROJECT_ROOT, wfDir]));
  return [
    "--no-warnings",
    "--experimental-strip-types",
    "--experimental-permission",
    ...allowedReads.map((dir) => `--allow-fs-read=${dir}`),
    "--max-old-space-size=128",
  ];
}

function minimalEnv(): Record<string, string> {
  return {
    NODE_ENV: "sandbox",
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
  };
}

export function inspectWorkflowFile(filePath: string): Promise<WorkflowMetadata> {
  const absPath = realpathSync(resolve(filePath));
  return new Promise((resolvePromise, rejectPromise) => {
    const child = fork(WORKER_PATH, [], {
      execArgv: buildSandboxArgs(absPath),
      env: minimalEnv(),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });

    let settled = false;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectPromise(new Error(`Timed out inspecting workflow "${absPath}"`));
    }, 5_000);

    child.on("message", (msg: { type: string; ok?: boolean; metadata?: WorkflowMetadata; error?: string }) => {
      if (msg.type !== "inspect_result" || settled) return;
      settled = true;
      clearTimeout(timer);
      if (msg.ok && msg.metadata) resolvePromise(msg.metadata);
      else rejectPromise(new Error(msg.error ?? "Failed to inspect workflow"));
    });

    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(
        new Error(
          `Workflow inspect exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`,
        ),
      );
    });

    child.send({ type: "inspect", filePath: absPath });
  });
}

export function executeWorkflowFile(options: ExecuteOptions): Promise<RunRecord> {
  const absPath = realpathSync(resolve(options.filePath));
  const runId = `run_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const trigger = options.trigger ?? "cli";
  const dryRun = Boolean(options.dryRun);
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 15_000, 500), 60_000);
  const startedAt = Date.now();
  const createdAt = new Date(startedAt).toISOString();
  const logs: LogEntry[] = [];

  return new Promise((resolvePromise) => {
    const child = fork(WORKER_PATH, [], {
      execArgv: buildSandboxArgs(absPath),
      env: minimalEnv(),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });

    let settled = false;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const finalize = (partial: {
      workflowId: string;
      status: RunRecord["status"];
      output: unknown;
      error: string | null;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const record: RunRecord = {
        id: runId,
        workflowId: partial.workflowId,
        trigger,
        status: partial.status,
        dryRun,
        input: options.input ?? {},
        output: partial.output,
        error: partial.error,
        logs,
        durationMs: Date.now() - startedAt,
        createdAt,
      };
      options.store?.recordRun(record);
      resolvePromise(record);
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finalize({
        workflowId: options.workflowId ?? absPath,
        status: "timeout",
        output: null,
        error: `Workflow exceeded timeout of ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.on(
      "message",
      async (msg: {
        type: string;
        rpcId?: number;
        method?: string;
        params?: Record<string, unknown>;
        entry?: LogEntry;
        ok?: boolean;
        workflowId?: string;
        output?: unknown;
        error?: string;
      }) => {
        if (msg.type === "log" && msg.entry) {
          logs.push(msg.entry);
          return;
        }

        if (msg.type === "rpc_request" && msg.rpcId != null && msg.method) {
          try {
            const result = await handleRpc(msg.method, msg.params ?? {}, {
              store: options.store,
              dryRun,
              logs,
            });
            child.send({ type: "rpc_response", rpcId: msg.rpcId, ok: true, result });
          } catch (err) {
            child.send({
              type: "rpc_response",
              rpcId: msg.rpcId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }

        if (msg.type === "execute_result") {
          finalize({
            workflowId: msg.workflowId ?? options.workflowId ?? absPath,
            status: msg.ok ? "ok" : "error",
            output: msg.ok ? (msg.output ?? null) : null,
            error: msg.ok ? null : (msg.error ?? "Unknown execution error"),
          });
        }
      },
    );

    child.on("exit", (code) => {
      if (settled) return;
      finalize({
        workflowId: options.workflowId ?? absPath,
        status: "error",
        output: null,
        error: `Sandbox worker exited unexpectedly (code ${code})${stderr ? `: ${stderr.trim()}` : ""}`,
      });
    });

    child.send({
      type: "execute",
      filePath: absPath,
      runId,
      input: options.input ?? {},
      dryRun,
    });
  });
}

async function handleRpc(
  method: string,
  params: Record<string, unknown>,
  ctx: { store?: SlingrunStore; dryRun: boolean; logs: LogEntry[] },
): Promise<unknown> {
  switch (method) {
    case "state.get": {
      if (!ctx.store) return null;
      return ctx.store.getState(String(params.workflowId), String(params.key));
    }
    case "state.set": {
      if (ctx.dryRun) {
        ctx.logs.push({
          ts: new Date().toISOString(),
          level: "info",
          message: `[dry-run] skipped state.set("${String(params.key)}")`,
        });
        return { ok: true };
      }
      ctx.store?.setState(String(params.workflowId), String(params.key), params.value);
      return { ok: true };
    }
    case "state.delete": {
      if (!ctx.dryRun) {
        ctx.store?.deleteState(String(params.workflowId), String(params.key));
      }
      return { ok: true };
    }
    case "email.send": {
      const message = params.message as { to: string; subject: string; text: string };
      const emailId = `msg_${randomUUID().slice(0, 10)}`;
      ctx.logs.push({
        ts: new Date().toISOString(),
        level: "info",
        message: ctx.dryRun
          ? `[dry-run] email suppressed -> to=${message.to} subject="${message.subject}"`
          : `[local-dev] email queued -> to=${message.to} subject="${message.subject}"`,
      });
      return { delivered: !ctx.dryRun, dryRun: ctx.dryRun, id: emailId };
    }
    case "http.fetch": {
      const url = String(params.url);
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Disallowed URL protocol: ${parsed.protocol}`);
      }
      const init = (params.init ?? {}) as {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      };
      const res = await fetch(url, {
        method: init.method ?? "GET",
        headers: init.headers,
        body: init.body,
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k] = v;
      });
      return { status: res.status, ok: res.ok, headers, text };
    }
    default:
      throw new Error(`Unknown RPC method: ${method}`);
  }
}
