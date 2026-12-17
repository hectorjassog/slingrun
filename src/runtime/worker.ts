import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SchemaValidationError } from "../sdk/index.ts";
import type { EmailSendResult, NotifyResult, WorkflowContext, WorkflowDefinition } from "../sdk/index.ts";

// Allow any workflow file anywhere on disk to `import { defineWorkflow, s } from "slingrun"`
// whether running from compiled dist/ or raw src/, and even inside CommonJS projects (`npm init -y`).
const SELF_EXT = fileURLToPath(import.meta.url).endsWith(".js") ? ".js" : ".ts";
const SDK_ENTRY_URL = new URL(`../sdk/index${SELF_EXT}`, import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "slingrun" || specifier === "slingrun/sdk") {
      return { url: SDK_ENTRY_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file://") && url.endsWith(".ts") && !url.includes("/node_modules/")) {
      return {
        format: "module-typescript",
        shortCircuit: true,
        source: readFileSync(fileURLToPath(url), "utf-8"),
      };
    }
    return nextLoad(url, context);
  },
});

interface HostCommand {
  type: "inspect" | "execute";
  filePath: string;
  runId?: string;
  input?: unknown;
  dryRun?: boolean;
}

interface RpcResponse {
  type: "rpc_response";
  rpcId: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

let rpcSeq = 0;
const pendingRpc = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (err: Error) => void }
>();

function sendAndExit(payload: unknown, code: number): void {
  if (typeof process.send === "function" && process.connected) {
    process.send(payload, () => process.exit(code));
  } else {
    process.exit(code);
  }
}

function callHost(method: string, params: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const rpcId = ++rpcSeq;
    pendingRpc.set(rpcId, { resolve, reject });
    if (typeof process.send !== "function" || !process.connected) {
      pendingRpc.delete(rpcId);
      reject(new Error("Host IPC channel disconnected"));
      return;
    }
    process.send({ type: "rpc_request", rpcId, method, params });
  });
}

// Force user workflows to go through host-mediated ctx.http / ctx.browser
// rather than bypassing SSRF/size limits via direct global fetch/WebSocket.
const g = globalThis as Record<string, unknown>;
delete g.fetch;
delete g.WebSocket;

async function loadWorkflow(filePath: string): Promise<WorkflowDefinition> {
  const mod = (await import(pathToFileURL(filePath).href)) as { default?: WorkflowDefinition };
  const wf = mod.default;
  if (!wf || wf.__slingrunWorkflow !== true) {
    throw new Error(
      `Workflow file "${filePath}" must have a default export created with defineWorkflow().`,
    );
  }
  return wf;
}

process.on("message", async (msg: HostCommand | RpcResponse) => {
  if (msg.type === "rpc_response") {
    const entry = pendingRpc.get(msg.rpcId);
    if (!entry) return;
    pendingRpc.delete(msg.rpcId);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error ?? "RPC error"));
    return;
  }

  try {
    const wf = await loadWorkflow(msg.filePath);

    if (msg.type === "inspect") {
      sendAndExit(
        {
          type: "inspect_result",
          ok: true,
          metadata: {
            id: wf.id,
            description: wf.description,
            trigger: wf.trigger,
            inputSchema: wf.input.toJsonSchema(),
            ...(wf.output ? { outputSchema: wf.output.toJsonSchema() } : {}),
            timeoutMs: wf.timeoutMs,
            filePath: msg.filePath,
          },
        },
        0,
      );
      return;
    }

    if (msg.type === "execute") {
      const parsedInput = wf.input.parse(msg.input ?? {});
      const ctx: WorkflowContext<Record<string, unknown>> = {
        runId: msg.runId ?? "run_unknown",
        workflowId: wf.id,
        input: parsedInput,
        dryRun: Boolean(msg.dryRun),
        log(message: string, data?: unknown) {
          if (process.connected) {
            process.send?.({
              type: "log",
              entry: {
                ts: new Date().toISOString(),
                level: "info",
                message,
                ...(data !== undefined ? { data } : {}),
              },
            });
          }
        },
        state: {
          async get<T = unknown>(key: string): Promise<T | null> {
            return (await callHost("state.get", { key })) as T | null;
          },
          async set(key: string, value: unknown): Promise<void> {
            await callHost("state.set", { key, value });
          },
          async delete(key: string): Promise<void> {
            await callHost("state.delete", { key });
          },
        },
        secrets: {
          async get(key: string): Promise<string | null> {
            return (await callHost("secrets.get", { key })) as string | null;
          },
        },
        email: {
          async send(message) {
            return (await callHost("email.send", { message })) as EmailSendResult;
          },
        },
        notify: {
          async slack(webhookUrl: string, text: string): Promise<NotifyResult> {
            return (await callHost("notify.send", { channel: "slack", webhookUrl, text })) as NotifyResult;
          },
          async discord(webhookUrl: string, content: string): Promise<NotifyResult> {
            return (await callHost("notify.send", { channel: "discord", webhookUrl, text: content })) as NotifyResult;
          },
        },
        browser: {
          async text(url, selector) {
            const res = (await callHost("browser.scrape", {
              url,
              selectors: { value: selector },
            })) as { data: { value: string | null }; engine: "playwright" | "fetch-lite"; status: number };
            return { text: res.data.value ?? null, engine: res.engine, status: res.status };
          },
          async scrape(url, selectors) {
            return (await callHost("browser.scrape", { url, selectors })) as {
              data: Record<string, string | null>;
              engine: "playwright" | "fetch-lite";
              status: number;
            };
          },
          async html(url) {
            return (await callHost("browser.html", { url })) as {
              html: string;
              engine: "playwright" | "fetch-lite";
              status: number;
            };
          },
        },
        http: {
          async fetch(url, init) {
            const raw = (await callHost("http.fetch", { url, init })) as {
              status: number;
              ok: boolean;
              headers: Record<string, string>;
              text: string;
            };
            return {
              ...raw,
              json<T = unknown>(): T {
                return JSON.parse(raw.text) as T;
              },
            };
          },
        },
      };

      const rawOutput = await wf.run(ctx);
      const output = wf.output ? wf.output.parse(rawOutput, "$output") : rawOutput;

      sendAndExit(
        {
          type: "execute_result",
          ok: true,
          workflowId: wf.id,
          output: output === undefined ? null : output,
        },
        0,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const issues = err instanceof SchemaValidationError ? err.issues : undefined;
    sendAndExit(
      {
        type: msg.type === "inspect" ? "inspect_result" : "execute_result",
        ok: false,
        error: message,
        ...(issues ? { issues } : {}),
      },
      1,
    );
  }
});
