import type { WorkerPool } from "../runtime/isolation.ts";
import { VERSION } from "../version.ts";
import { createInterface } from "node:readline";
import { executeWorkflowFile } from "../runtime/sandbox.ts";
import type { WorkflowMetadata } from "../runtime/sandbox.ts";
import type { SlingrunStore } from "../runtime/store.ts";

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export interface McpResponse {
  status: number;
  payload: unknown | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function handleMcpMessage(
  body: unknown,
  byId: Map<string, WorkflowMetadata>,
  store: SlingrunStore,
  options: { stateNamespacePrefix?: string; pool?: WorkerPool } = {},
): Promise<McpResponse> {
  if (!isPlainObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return {
      status: 400,
      payload: {
        jsonrpc: "2.0",
        id: isPlainObject(body) && (typeof body.id === "string" || typeof body.id === "number") ? body.id : null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      },
    };
  }

  const hasId = "id" in body && body.id !== undefined;
  const id = hasId ? (body.id as string | number | null) : null;
  const method = body.method;
  const params = isPlainObject(body.params) ? body.params : {};

  // JSON-RPC notifications (no id) must not receive a response body
  if (!hasId || method.startsWith("notifications/")) {
    return { status: 202, payload: null };
  }

  if (method === "initialize") {
    const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    const negotiated = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : SUPPORTED_PROTOCOL_VERSIONS[0];

    return {
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: { tools: {} },
          serverInfo: { name: "slingrun", version: VERSION },
        },
      },
    };
  }

  if (method === "ping") {
    return { status: 200, payload: { jsonrpc: "2.0", id, result: {} } };
  }

  if (method === "tools/list") {
    const tools = Array.from(byId.values())
      .filter((wf) => wf.trigger.mcp !== false)
      .map((wf) => ({
        name: wf.id,
        description: wf.description,
        inputSchema: wf.inputSchema,
        ...(wf.outputSchema ? { outputSchema: wf.outputSchema } : {}),
      }));
    return { status: 200, payload: { jsonrpc: "2.0", id, result: { tools } } };
  }

  if (method === "tools/call") {
    const name = typeof params.name === "string" ? params.name : "";
    const args = isPlainObject(params.arguments) ? params.arguments : {};
    const wf = byId.get(name);
    if (!wf || wf.trigger.mcp === false) {
      return {
        status: 200,
        payload: {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown MCP tool "${name}"` },
        },
      };
    }

    const scopedId = options.stateNamespacePrefix
      ? `${options.stateNamespacePrefix}:${wf.id}`
      : wf.id;

    const record = await executeWorkflowFile({
      filePath: wf.filePath,
      pool: options.pool,
      workflowId: scopedId,
      input: args,
      trigger: "mcp",
      timeoutMs: wf.timeoutMs,
      store,
    });

    if (record.status !== "ok") {
      return {
        status: 200,
        payload: {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: record.error ?? "Workflow execution failed" }],
          },
        },
      };
    }

    return {
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(record.output, null, 2) }],
          ...(isPlainObject(record.output) ? { structuredContent: record.output } : {}),
        },
      },
    };
  }

  return {
    status: 200,
    payload: {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    },
  };
}

/**
 * Runs Slingrun as a stdio MCP server (newline-delimited JSON-RPC 2.0 on stdin/stdout).
 * Allows Claude Code, Cursor, and Antigravity to launch Slingrun directly with zero background daemon.
 */
export function startMcpStdioServer(
  workflows: WorkflowMetadata[],
  store: SlingrunStore,
): Promise<void> {
  const byId = new Map(workflows.map((wf) => [wf.id, wf]));
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  return new Promise((resolve) => {
    rl.on("line", async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: invalid JSON" },
          }) + "\n",
        );
        return;
      }

      const { payload } = await handleMcpMessage(parsed, byId, store);
      if (payload !== null) {
        process.stdout.write(JSON.stringify(payload) + "\n");
      }
    });

    rl.on("close", () => resolve());
  });
}
