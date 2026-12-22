import { isolatedWorker, type WorkerPool } from "./isolation.ts";
import { publicFetch } from "./outbound.ts";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonSchema, WorkflowTrigger } from "../sdk/index.ts";
import { assertSafeHttpUrl, runBrowserHtml, runBrowserScrape } from "./browser.ts";
import type { EffectRecord, LogEntry, RunRecord, SlingrunStore } from "./store.ts";

const SELF_PATH = fileURLToPath(import.meta.url);
const __dirname = dirname(SELF_PATH);
const IS_COMPILED = SELF_PATH.endsWith(".js");
const CODE_ROOT = realpathSync(resolve(__dirname, ".."));
const PROJECT_ROOT = realpathSync(resolve(__dirname, "../.."));
const SDK_DIR = resolve(CODE_ROOT, "sdk");
const RUNTIME_DIR = resolve(CODE_ROOT, "runtime");
const PACKAGE_JSON = resolve(PROJECT_ROOT, "package.json");
const WORKER_PATH = resolve(__dirname, IS_COMPILED ? "./worker.js" : "./worker.ts");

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
  pool?: WorkerPool;
}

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

export function inspectWorkflowFile(filePath: string, pool?: WorkerPool, owner = "local"): Promise<WorkflowMetadata> {
  return pool ? pool.run(owner, () => inspect(filePath, pool.image)) : inspect(filePath);
}

function inspect(filePath: string, image?: string): Promise<WorkflowMetadata> {
  const absPath = realpathSync(resolve(filePath));
  return new Promise((resolvePromise, rejectPromise) => {
    const child = image ? isolatedWorker(image, absPath) : fork(WORKER_PATH, [], {
      execArgv: buildSandboxArgs(absPath),
      env: minimalEnv(),
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });

    let settled = false;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (!image && stderr.length < 8_192) stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if ("terminate" in child && typeof child.terminate === "function") child.terminate();
      else child.kill("SIGKILL");
      rejectPromise(new Error(`Timed out inspecting workflow "${absPath}"`));
    }, 5_000);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on("message", (msg: { type: string; ok?: boolean; metadata?: WorkflowMetadata; error?: string }) => {
      if (!msg || msg.type !== "inspect_result" || settled) return;
      settled = true;
      clearTimeout(timer);
      if ("terminate" in child && typeof child.terminate === "function") child.terminate();
      else child.kill("SIGKILL");
      if (msg.ok && msg.metadata) resolvePromise(msg.metadata);
      else rejectPromise(new Error(msg.error ?? "Failed to inspect workflow"));
    });

    child.on(image ? "close" : "exit", (code: number | null) => {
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
  const pool = options.pool;
  const owner = options.workflowId?.split(":")[0] ?? "local";
  return pool ? pool.run(owner, () => execute(options, pool.image)) : execute(options);
}

function execute(options: ExecuteOptions, image?: string): Promise<RunRecord> {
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

  const boundWorkflowId = options.workflowId ?? absPath;
  const DELETED = Symbol("deleted");
  const dryRunOverlay = new Map<string, unknown | typeof DELETED>();

  return new Promise((resolvePromise) => {
    const child = image ? isolatedWorker(image, absPath) : fork(WORKER_PATH, [], {
      execArgv: buildSandboxArgs(absPath),
      env: minimalEnv(),
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });

    let settled = false;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (!image && stderr.length < 8_192) stderr += chunk.toString();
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
        if ("terminate" in child && typeof child.terminate === "function") child.terminate();
        else child.kill("SIGKILL");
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

    let calls = 0;
    let inFlight = 0;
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
        if (settled || !msg) return;

        if (msg.type === "log" && msg.entry) {
          if (logs.length < 200) logs.push(msg.entry);
          return;
        }

        if (msg.type === "rpc_request" && msg.rpcId != null && msg.method) {
          if (++calls > 128 || inFlight >= 4) {
            finalize({ workflowId: boundWorkflowId, status: "error", output: null, error: "Workflow operation limit reached" });
            return;
          }
          inFlight++;
          try {
            if (options.pool && ["http.fetch", "browser.html", "browser.scrape"].includes(msg.method)) {
              const owner = options.workflowId?.split(":")[0] ?? "local";
              if (!options.pool.allowOutbound(owner, String(msg.params?.url))) {
                throw Error("Hosted request limit reached. Try again next minute.");
              }
            }
            const result = await handleRpc(msg.method, msg.params ?? {}, {
              workflowId: boundWorkflowId,
              store: options.store,
              dryRun,
              dryRunOverlay,
              deletedSentinel: DELETED,
              logs,
              effects,
              hosted: !!options.pool,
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
          } finally { inFlight--; }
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

    child.on(image ? "close" : "exit", (code: number | null) => {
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
    hosted: boolean;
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
    case "secrets.get": {
      const key = String(params.key);
      if (!ctx.store) return null;
      return ctx.store.getSecret(ctx.workflowId, key);
    }
    case "notify.send": {
      const channel = params.channel === "discord" ? "discord" : "slack";
      const webhookUrl = String(params.webhookUrl ?? "");
      const text = String(params.text ?? "");
      assertSafeHttpUrl(webhookUrl);

      if (ctx.dryRun) {
        ctx.effects.push({
          type: "notify.send",
          status: "suppressed",
          detail: { channel, preview: text.slice(0, 120) },
        });
        ctx.logs.push({
          ts: new Date().toISOString(),
          level: "info",
          message: `[dry-run] ${channel} notification suppressed`,
        });
        return { status: "suppressed", delivered: false, channel, dryRun: true };
      }

      const payload = channel === "discord" ? { content: text } : { text };
      const res = await publicFetch(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]),
      });
      if (!res.ok) {
        throw new Error(`${channel} webhook returned HTTP ${res.status}`);
      }
      ctx.effects.push({
        type: "notify.send",
        status: "applied",
        detail: { channel, status: res.status },
      });
      ctx.logs.push({
        ts: new Date().toISOString(),
        level: "info",
        message: `[notify] sent ${channel} message (HTTP ${res.status})`,
      });
      return { status: "sent", delivered: true, channel, dryRun: false };
    }
    case "email.send": {
      const message = params.message as { to: string; subject: string; text: string; html?: string };
      const fallbackId = `msg_${randomUUID().slice(0, 10)}`;
      if (ctx.dryRun) {
        ctx.effects.push({
          type: "email.send",
          status: "suppressed",
          detail: { id: fallbackId, to: message.to, subject: message.subject },
        });
        ctx.logs.push({
          ts: new Date().toISOString(),
          level: "info",
          message: `[dry-run] email suppressed -> to=${message.to} subject="${message.subject}"`,
        });
        return { status: "suppressed", delivered: false, provider: "dry-run", dryRun: true, id: fallbackId };
      }

      // In hosted multi-tenant mode, NEVER allow untrusted user workflows to send
      // via the operator's RESEND_API_KEY (spam/phishing/domain-reputation risk).
      // Hosted workflows may only send via their own scoped RESEND_API_KEY secret
      // (with their own verified EMAIL_FROM) or fall back to the local outbox.
      const resendKey = ctx.hosted
        ? (ctx.store?.getSecret(ctx.workflowId, "RESEND_API_KEY") ?? null)
        : (process.env.RESEND_API_KEY ?? null);
      if (resendKey) {
        const from = ctx.hosted
          ? (ctx.store?.getSecret(ctx.workflowId, "EMAIL_FROM") ?? "Slingrun <onboarding@resend.dev>")
          : (process.env.SLINGRUN_EMAIL_FROM ?? "Slingrun <onboarding@resend.dev>");
        const res = await publicFetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            authorization: `Bearer ${resendKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            from,
            to: [message.to],
            subject: message.subject,
            text: message.text,
            ...(message.html ? { html: message.html } : {}),
          }),
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]),
        });
        const body = (await res.json()) as { id?: string; message?: string };
        if (!res.ok) {
          throw new Error(`Resend API error (${res.status}): ${body.message ?? "unknown"}`);
        }
        const id = body.id ?? fallbackId;
        ctx.effects.push({
          type: "email.send",
          status: "applied",
          detail: { id, provider: "resend", to: message.to, subject: message.subject },
        });
        ctx.logs.push({
          ts: new Date().toISOString(),
          level: "info",
          message: `[resend] email sent -> to=${message.to} id=${id}`,
        });
        return { status: "sent", delivered: true, provider: "resend", dryRun: false, id };
      }

      ctx.store?.recordOutbox({
        id: fallbackId,
        workflowId: ctx.workflowId,
        to: message.to,
        subject: message.subject,
        text: message.text,
        createdAt: new Date().toISOString(),
      });
      ctx.effects.push({
        type: "email.send",
        status: "simulated",
        detail: { id: fallbackId, provider: "local-outbox", to: message.to, subject: message.subject },
      });
      ctx.logs.push({
        ts: new Date().toISOString(),
        level: "info",
        message: `[local-outbox] email simulated (set RESEND_API_KEY to send live) -> to=${message.to}`,
      });
      return { status: "simulated", delivered: false, provider: "local-outbox", dryRun: false, id: fallbackId };
    }
    case "browser.scrape": {
      const url = String(params.url);
      const selectors = (params.selectors ?? {}) as Record<string, string>;
      const res = await runBrowserScrape(url, selectors, ctx.signal, ctx.hosted);
      ctx.effects.push({
        type: "http.fetch",
        status: "applied",
        detail: { kind: "browser.scrape", engine: res.engine, url, status: res.status },
      });
      return res;
    }
    case "browser.html": {
      const url = String(params.url);
      const res = await runBrowserHtml(url, ctx.signal, ctx.hosted);
      ctx.effects.push({
        type: "http.fetch",
        status: "applied",
        detail: { kind: "browser.html", engine: res.engine, url, status: res.status },
      });
      return res;
    }
    case "http.fetch": {
      const url = String(params.url);
      assertSafeHttpUrl(url);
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
      const res = await publicFetch(url, {
        method: methodName,
        headers: init.headers,
        body: init.body,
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
