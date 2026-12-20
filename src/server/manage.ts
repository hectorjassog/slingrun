import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { executeWorkflowFile, inspectWorkflowFile } from "../runtime/sandbox.ts";
import { validateWorkflowId } from "../sdk/index.ts";
import type { RunRecord } from "../runtime/store.ts";
import type { WorkflowMetadata } from "../runtime/sandbox.ts";
import { VERSION } from "../version.ts";
import { validateCron } from "./cron.ts";

type Account = { url: string; token: string };
type Args = Record<string, unknown>;
const source = { type: "string", description: "Reviewed single-file workflow TypeScript, without credentials" };
const input = { type: "object" };
const id = { type: "string" };
const approved = { type: "boolean", const: true, description: "Only after explicit user approval" };
function tool(name: string, description: string, properties: Args = {}, optional: string[] = []) {
  const required = Object.keys(properties).filter((key) => !optional.includes(key));
  return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } };
}
const tools = [
  tool("capabilities", "Show operations and connection status"),
  tool("validate", "Inspect reviewed source locally in the worker", { source }),
  tool(
    "dry-run",
    "Preview locally. Public reads can be live. Returns status and effect types only.",
    { source, input },
    ["input"],
  ),
  tool("workflows", "List account workflows and schedules"),
  tool("runs", "Recent account execution statuses", { limit: { type: "integer", minimum: 1, maximum: 100 } }, [
    "limit",
  ]),
  tool("deploy", "Create or replace a Cloud workflow", { source, approved }),
  tool(
    "share",
    "Create a public immutable link with sanitized sample data",
    { source, approved, title: { type: "string" }, sampleOutput: {} },
    ["title", "sampleOutput"],
  ),
  tool(
    "config",
    "Edit default input or schedule. Null removes schedule. Keep secrets out of inputs.",
    { id, approved, input, cron: { type: ["string", "null"] } },
    ["input", "cron"],
  ),
  ...["pause", "resume", "delete"].map((name) => tool(name, name + " an account workflow", { id, approved })),
];

function failure(code: string, nextAction: string, retryable = false) {
  return { ok: false, code, retryable, requiresUserInput: !retryable, nextAction };
}
const login = failure(
  "AUTH_REQUIRED",
  "Run slingrun login privately for the intended Cloud URL and restart the adapter.",
);
const invalid = failure("INVALID_ARGUMENTS", "Review the tool schema, workflow ID and schedule.");

async function preview(source: string, run: boolean, input: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "slingrun-preview-"));
  try {
    const filePath = join(dir, "workflow.ts");
    writeFileSync(filePath, source);
    const meta = await inspectWorkflowFile(filePath);
    if (
      typeof meta.id !== "string" ||
      typeof meta.description !== "string" ||
      !meta.trigger ||
      !Number.isFinite(meta.timeoutMs)
    )
      return invalid;
    validateWorkflowId(meta.id);
    if (meta.trigger.cron !== undefined) validateCron(meta.trigger.cron);
    const summary = {
      ok: true,
      id: meta.id,
      cron: meta.trigger.cron ?? null,
      webhook: !!meta.trigger.webhook,
      mcp: !!meta.trigger.mcp,
    };
    if (!run) return summary;
    const record = await executeWorkflowFile({
      filePath,
      workflowId: meta.id,
      dryRun: true,
      timeoutMs: meta.timeoutMs,
      input: input ?? meta.trigger.defaultInput ?? {},
    });
    if (record.status !== "ok")
      return failure("PREVIEW_FAILED", "Check input and run slingrun test privately with --dry-run.");
    return { ...summary, effects: record.effects.map(({ type, status }) => ({ type, status })) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function call(account: Account | null, name: string, args: Args) {
  const schema = tools.find((t) => t.name === name)?.inputSchema;
  if (!args || typeof args !== "object" || Array.isArray(args)) return invalid;
  if (!schema) return failure("UNKNOWN_TOOL", "Use tools/list.");
  if (schema.properties.approved && args.approved !== true)
    return failure("APPROVAL_REQUIRED", "Confirm this change with the user first.");
  if (
    schema.required.some((k) => !Object.hasOwn(args, k)) ||
    Object.keys(args).some((k) => !Object.hasOwn(schema.properties, k))
  )
    return invalid;
  if (name === "capabilities")
    return { ok: true, configured: !!account?.token, tools: tools.map((t) => t.name), maxSourceBytes: 262144 };
  const { approved, id, ...body } = args;
  if (id !== undefined) {
    if (typeof id !== "string") return invalid;
    validateWorkflowId(id);
  }
  if (args.input !== undefined && (!args.input || typeof args.input !== "object" || Array.isArray(args.input)))
    return invalid;
  if (args.title !== undefined && typeof args.title !== "string") return invalid;
  if (args.cron != null) {
    if (typeof args.cron !== "string") return invalid;
    validateCron(args.cron);
  }
  if (name === "config" && !Object.keys(body).length) return invalid;
  if (schema.properties.source) {
    if (typeof args.source !== "string" || !args.source.trim() || Buffer.byteLength(args.source) > 262144)
      return invalid;
    if (name === "validate" || name === "dry-run") return preview(args.source, name === "dry-run", args.input);
  }
  if (!account?.token) return login;
  const base = new URL(account.url);
  if (
    base.protocol !== "https:" &&
    !(base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname))
  )
    return login;
  const limit = args.limit === undefined ? 20 : args.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) return invalid;
  const path =
    name === "runs"
      ? "runs?limit=" + limit
      : name === "share"
        ? "shares"
        : id
          ? "workflows/" + id + (name === "delete" ? "" : "/" + name)
          : name;
  const method = ["runs", "workflows"].includes(name)
    ? "GET"
    : name === "config"
      ? "PATCH"
      : name === "delete"
        ? "DELETE"
        : "POST";
  try {
    const res = await fetch(new URL("/v1/" + path, base), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: { authorization: "Bearer " + account.token, "content-type": "application/json" },
      body: ["POST", "PATCH"].includes(method) ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) return login;
    if (!res.ok) {
      const retry = res.status === 429 || res.status >= 500;
      return failure(
        "CLOUD_" + res.status,
        retry
          ? "Check current state before retrying after backoff."
          : "Check account scope, quota, workflow and settings in /app.",
        retry,
      );
    }
    // Never forward arbitrary API fields, error strings, logs, outputs or trigger defaults.
    const data = await res.json();
    if (name === "workflows")
      return {
        ok: true,
        workflows: data.workflows.map((w: WorkflowMetadata & { paused: boolean; nextRunAt: string | null }) => ({
          id: w.id,
          paused: w.paused,
          cron: w.trigger.cron ?? null,
          nextRunAt: w.nextRunAt,
        })),
      };
    if (name === "runs")
      return {
        ok: true,
        runs: data.runs.map(({ workflowId, trigger, status, durationMs, createdAt, dryRun }: RunRecord) => ({
          workflowId,
          trigger,
          status,
          durationMs,
          createdAt,
          dryRun,
        })),
      };
    if (name === "share") {
      if (!/^[a-f0-9]{12}$/.test(data.shareId)) throw Error();
      return { ok: true, shareUrl: base.origin + "/s/" + data.shareId };
    }
    return { ok: true, id: id ?? data.id, paused: data.paused, nextRunAt: data.nextRunAt };
  } catch {
    return failure(
      "CLOUD_UNAVAILABLE",
      "Check connection and verify state before repeating a write.",
      method === "GET",
    );
  }
}

export async function managementRpc(raw: string, account: Account | null) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
  }
  const envelope = { jsonrpc: "2.0", id: msg?.id ?? null };
  if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string")
    return { ...envelope, error: { code: -32600, message: "Invalid request" } };
  if (msg.id === undefined) return;
  let result;
  switch (msg.method) {
    case "initialize":
      result = {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "slingrun-manage", version: VERSION },
      };
      break;
    case "ping":
      result = {};
      break;
    case "tools/list":
      result = { tools };
      break;
    case "tools/call": {
      const value = await call(account, msg.params?.name, msg.params?.arguments ?? {}).catch(() => invalid);
      const text = JSON.stringify(value);
      const safe =
        /sr_live_/i.test(text) || (account?.token && text.includes(account.token))
          ? failure("REDACTED", "Review the account privately.")
          : value;
      result = { isError: !safe.ok, structuredContent: safe, content: [{ type: "text", text: JSON.stringify(safe) }] };
      break;
    }
    default:
      return { ...envelope, error: { code: -32601, message: "Method not found" } };
  }
  return { ...envelope, result };
}

export async function startManagement(account: Account | null, port?: number) {
  if (port === undefined) {
    for await (const line of createInterface({ input: process.stdin })) {
      const response = await managementRpc(line, account);
      if (response) console.log(JSON.stringify(response));
    }
    return;
  }
  const key = process.env.SLINGRUN_MANAGE_TOKEN;
  if (!account?.token || !key || key.length < 32 || key === account.token)
    throw Error("HTTP requires Cloud login and a separate SLINGRUN_MANAGE_TOKEN (32+ characters).");
  const server = createServer(async (req, res) => {
    if (req.url !== "/mcp") return res.writeHead(404).end();
    if (req.headers.origin || req.headers.authorization !== "Bearer " + key) return res.writeHead(401).end();
    if (req.method !== "POST") return res.writeHead(405).end();
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > 1048576) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const reply = await managementRpc(Buffer.concat(chunks).toString(), account);
      if (!reply) return res.writeHead(202).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address !== "string")
      console.error("Management MCP http://127.0.0.1:" + address.port + "/mcp");
  });
  return server;
}
