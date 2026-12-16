import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonSchema, WorkflowTrigger } from "../sdk/index.ts";
import type { EffectRecord, LogEntry, RunRecord, SlingrunStore } from "./store.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = realpathSync(resolve(__dirname, "../.."));
const SDK_DIR = resolve(PROJECT_ROOT, "src/sdk");
const RUNTIME_DIR = resolve(PROJECT_ROOT, "src/runtime");
const PACKAGE_JSON = resolve(PROJECT_ROOT, "package.json");
const WORKER_PATH = resolve(__dirname, "./worker.ts");

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB cap

export interface WorkflowMetadata {
  id: string;
  description: string;
  trigger: WorkflowTrigger;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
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

/**
 * Narrow filesystem read allowlist: only SDK, runtime worker, package.json (for self-ref import),
 * and the specific workflow directory. Excludes .env, .git, and .slingrun/state.db.
 */
function buildSandboxArgs(workflowFilePath: string): string[] {
  const wfDir = realpathSync(dirname(resolve(workflowFilePath)));
  const allowedReads = Array.from(new Set([SDK_DIR, RUNTIME_DIR, PACKAGE_JSON, wfDir]));
  return [
    "--no-warnings",
    "--experimental-strip-types",
    "--experimental-permission",
    ...allowedReads.map((p) => `--allow-fs-read=${p}`),
    "--max-old-space-size=128",
  ];
}

function minimalEnv(): Record<string, string> {
  return {
    NODE_ENV: "sandbox",
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
  };
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0") {
    return true;
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    const parts = host.split(".").map((p) => Number.parseInt(p, 10));
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  }
  if (ipVersion === 6) {
    if (host === "::1" || host === "::" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) {
      return true;
    }
  }
  return false;
}

export function inspectWorkflowFile(filePath: string): Promise<WorkflowMetadata> {
  const absPath = realpathSync(resolve(filePath));
  return new Promise((resolvePromise, rejectPromise) => {
    const child = fork(WORKER_PATH, [], {
      execArgv: buildSandboxArgs(absPath),
      env: minimalEnv(),
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });

    let settled = false;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 8_192) stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectPromise(new Error(`Timed out inspecting workflow "${absPath}"`));
    }, 5_000);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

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

    if (child.connected) {
      child.send({ type: "inspect", filePath: absPath });
    }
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
  const effects: EffectRecord[] = [];
  const abortController = new AbortController();

  // Host-owned workflow identity (never let worker IPC choose another workflow's namespace)
  const boundWorkflowId = options.workflowId ?? absPath;

  // Per-run read-your-writes KV overlay for dryRun mode (symbol marks deleted keys)
  const DELETED = Symbol("deleted");
  const dryRunOverlay = new Map<string, unknown | typeof DELETED>();

  return new Promise((resolvePromise) => {
    const child = fork(WORKER_PATH, [], {
      execArgv: buildSandboxArgs(absPath),
      env: minimalEnv(),
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });

    let settled = false;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 8_192) stderr += chunk.toString();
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
      abortController.abort();
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGKILL");
      }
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
        effects,
        durationMs: Date.now() - startedAt,
        createdAt,
      };
      options.store?.recordRun(record);
      resolvePromise(record);
    };

    const timer = setTimeout(() => {
      finalize({
        workflowId: boundWorkflowId,
        status: "timeout",
        output: null,
        error: `Workflow exceeded timeout of ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.on("error", (err) => {
      finalize({
        workflowId: boundWorkflowId,
        status: "error",
        output: null,
        error: `Sandbox worker error: ${err.message}`,
      });
    });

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
        if (settled) return;

        if (msg.type === "log" && msg.entry) {
          if (logs.length < 200) logs.push(msg.entry);
          return;
        }

        if (msg.type === "rpc_request" && msg.rpcId != null && msg.method) {
          try {
            const result = await handleRpc(msg.method, msg.params ?? {}, {
              workflowId: boundWorkflowId,
              store: options.store,
              dryRun,
              dryRunOverlay,
              deletedSentinel: DELETED,
              logs,
              effects,
              signal: abortController.signal,
            });
            if (!settled && child.connected) {
              child.send({ type: "rpc_response", rpcId: msg.rpcId, ok: true, result });
            }
          } catch (err) {
            if (!settled && child.connected) {
              child.send({
                type: "rpc_response",
                rpcId: msg.rpcId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          return;
        }

        if (msg.type === "execute_result") {
          finalize({
            workflowId: options.workflowId ?? msg.workflowId ?? boundWorkflowId,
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
        workflowId: boundWorkflowId,
        status: "error",
        output: null,
        error: `Sandbox worker exited unexpectedly (code ${code})${stderr ? `: ${stderr.trim()}` : ""}`,
      });
    });

    if (child.connected) {
      child.send({
        type: "execute",
        filePath: absPath,
        runId,
        input: options.input ?? {},
        dryRun,
      });
    }
  });
}

async function handleRpc(
  method: string,
  params: Record<string, unknown>,
  ctx: {
    workflowId: string;
    store?: SlingrunStore;
    dryRun: boolean;
    dryRunOverlay: Map<string, unknown>;
    deletedSentinel: symbol;
    logs: LogEntry[];
    effects: EffectRecord[];
    signal: AbortSignal;
  },
): Promise<unknown> {
  switch (method) {
    case "state.get": {
      const key = String(params.key);
      if (ctx.dryRun && ctx.dryRunOverlay.has(key)) {
        const val = ctx.dryRunOverlay.get(key);
        return val === ctx.deletedSentinel ? null : val;
      }
      if (!ctx.store) return null;
      return ctx.store.getState(ctx.workflowId, key);
    }
    case "state.set": {
      const key = String(params.key);
      if (ctx.dryRun) {
        ctx.dryRunOverlay.set(key, params.value);
        ctx.effects.push({ type: "state.set", status: "suppressed", detail: { key } });
        ctx.logs.push({
          ts: new Date().toISOString(),
          level: "info",
          message: `[dry-run] staged state.set("${key}") in memory overlay`,
        });
        return { ok: true };
      }
      ctx.store?.setState(ctx.workflowId, key, params.value);
      ctx.effects.push({ type: "state.set", status: "applied", detail: { key } });
      return { ok: true };
    }
    case "state.delete": {
      const key = String(params.key);
      if (ctx.dryRun) {
        ctx.dryRunOverlay.set(key, ctx.deletedSentinel);
        ctx.effects.push({ type: "state.delete", status: "suppressed", detail: { key } });
        return { ok: true };
      }
      ctx.store?.deleteState(ctx.workflowId, key);
      ctx.effects.push({ type: "state.delete", status: "applied", detail: { key } });
      return { ok: true };
    }
    case "email.send": {
      const message = params.message as { to: string; subject: string; text: string };
      const emailId = `msg_${randomUUID().slice(0, 10)}`;
      if (ctx.dryRun) {
        ctx.effects.push({
          type: "email.send",
          status: "suppressed",
          detail: { id: emailId, to: message.to, subject: message.subject },
        });
        ctx.logs.push({
          ts: new Date().toISOString(),
          level: "info",
          message: `[dry-run] email suppressed -> to=${message.to} subject="${message.subject}"`,
        });
        return { status: "suppressed", delivered: false, dryRun: true, id: emailId };
      }

      ctx.store?.recordOutbox({
        id: emailId,
        workflowId: ctx.workflowId,
        to: message.to,
        subject: message.subject,
        text: message.text,
        createdAt: new Date().toISOString(),
      });
      ctx.effects.push({
        type: "email.send",
        status: "simulated",
        detail: { id: emailId, to: message.to, subject: message.subject },
      });
      ctx.logs.push({
        ts: new Date().toISOString(),
        level: "info",
        message: `[local-outbox] email simulated (no SMTP provider configured) -> to=${message.to} subject="${message.subject}"`,
      });
      return { status: "simulated", delivered: false, dryRun: false, id: emailId };
    }
    case "http.fetch": {
      const url = String(params.url);
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Disallowed URL protocol: ${parsed.protocol}`);
      }
      if (isBlockedHost(parsed.hostname)) {
        ctx.effects.push({ type: "http.fetch", status: "blocked", detail: { url } });
        throw new Error(`Blocked outbound request to private/loopback host: ${parsed.hostname}`);
      }
      const init = (params.init ?? {}) as {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      };
      const methodName = (init.method ?? "GET").toUpperCase();
      if (ctx.dryRun && methodName !== "GET" && methodName !== "HEAD") {
        ctx.effects.push({ type: "http.fetch", status: "suppressed", detail: { method: methodName, url } });
        throw new Error(`[dry-run] Blocked mutating HTTP ${methodName} request to ${url}`);
      }

      const timeoutSignal = AbortSignal.timeout(10_000);
      const combinedSignal = AbortSignal.any([ctx.signal, timeoutSignal]);
      const res = await fetch(url, {
        method: methodName,
        headers: init.headers,
        body: init.body,
        redirect: "error",
        signal: combinedSignal,
      });

      const contentLen = Number.parseInt(res.headers.get("content-length") ?? "0", 10);
      if (contentLen > MAX_HTTP_RESPONSE_BYTES) {
        throw new Error(`HTTP response exceeds ${MAX_HTTP_RESPONSE_BYTES} byte limit`);
      }

      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > MAX_HTTP_RESPONSE_BYTES) {
        throw new Error(`HTTP response exceeds ${MAX_HTTP_RESPONSE_BYTES} byte limit`);
      }

      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k] = v;
      });
      ctx.effects.push({
        type: "http.fetch",
        status: "applied",
        detail: { method: methodName, url, status: res.status },
      });
      return { status: res.status, ok: res.ok, headers, text: buf.toString("utf-8") };
    }
    default:
      throw new Error(`Unknown RPC method: ${method}`);
  }
}
