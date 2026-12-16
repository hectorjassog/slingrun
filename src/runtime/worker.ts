import { pathToFileURL } from "node:url";
import type { WorkflowContext, WorkflowDefinition } from "../sdk/index.ts";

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

function callHost(method: string, params: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const rpcId = ++rpcSeq;
    pendingRpc.set(rpcId, { resolve, reject });
    process.send?.({ type: "rpc_request", rpcId, method, params });
  });
}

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
      process.send?.({
        type: "inspect_result",
        ok: true,
        metadata: {
          id: wf.id,
          description: wf.description,
          trigger: wf.trigger,
          inputSchema: wf.input.toJsonSchema(),
          timeoutMs: wf.timeoutMs,
          filePath: msg.filePath,
        },
      });
      process.exit(0);
    }

    if (msg.type === "execute") {
      const parsedInput = wf.input.parse(msg.input ?? {});
      const ctx: WorkflowContext<Record<string, unknown>> = {
        runId: msg.runId ?? "run_unknown",
        workflowId: wf.id,
        input: parsedInput,
        dryRun: Boolean(msg.dryRun),
        log(message: string, data?: unknown) {
          process.send?.({
            type: "log",
            entry: {
              ts: new Date().toISOString(),
              level: "info",
              message,
              ...(data !== undefined ? { data } : {}),
            },
          });
        },
        state: {
          async get<T = unknown>(key: string): Promise<T | null> {
            return (await callHost("state.get", { workflowId: wf.id, key })) as T | null;
          },
          async set(key: string, value: unknown): Promise<void> {
            await callHost("state.set", { workflowId: wf.id, key, value });
          },
          async delete(key: string): Promise<void> {
            await callHost("state.delete", { workflowId: wf.id, key });
          },
        },
        email: {
          async send(message) {
            return (await callHost("email.send", {
              workflowId: wf.id,
              dryRun: Boolean(msg.dryRun),
              message,
            })) as { delivered: boolean; dryRun: boolean; id: string };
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

      const output = await wf.run(ctx);
      process.send?.({
        type: "execute_result",
        ok: true,
        workflowId: wf.id,
        output: output === undefined ? null : output,
      });
      process.exit(0);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.send?.({
      type: msg.type === "inspect" ? "inspect_result" : "execute_result",
      ok: false,
      error: message,
    });
    process.exit(1);
  }
});
