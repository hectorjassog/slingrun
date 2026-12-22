import { forecastCloudCron } from "../server/cron.ts";
import { VERSION } from "../version.ts";
import { DIRECTORY_RECIPES } from "./recipes.ts";

function tool(name: string, title: string, description: string, properties: Record<string, unknown> = {}) {
  return {
    name,
    title,
    description,
    inputSchema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  };
}

const tools = [
  tool(
    "list_recipes",
    "List Slingrun recipes",
    "List available public Slingrun workflow templates with their purposes and default UTC schedules. No account or private scripts are accessed.",
  ),
  tool(
    "inspect_recipe",
    "Inspect a Slingrun recipe",
    "Return editable example inputs, runtime features and a 30-day forecast for one public Slingrun template. Does not run it.",
    {
      slug: {
        type: "string",
        enum: DIRECTORY_RECIPES.map((r) => r.slug),
        description: "Public recipe identifier from list_recipes.",
      },
    },
  ),
  tool(
    "preview_schedule",
    "Preview a Slingrun schedule",
    "Validate a five-field Slingrun Cloud cron expression in UTC. Calculate up to five upcoming times and the number of scheduled runs in the next 30 days. Does not schedule a job.",
    {
      cron: {
        type: "string",
        maxLength: 120,
        description: "Five numeric cron fields in UTC, such as 0 9 * * 1-5. No URLs, credentials or source code.",
      },
    },
  ),
];

export interface OwnerStatus {
  workflows: () => unknown;
  runs: () => unknown;
}
const statusTools = [
  tool(
    "workflows",
    "Workflow status",
    "List workflow identifiers, schedules and pause state for the authenticated account.",
  ),
  tool(
    "runs",
    "Run status",
    "List the last 20 run statuses for the authenticated account without logs, inputs or outputs.",
  ),
];

function result(value: object, isError = false) {
  return { isError, structuredContent: value, content: [{ type: "text", text: JSON.stringify(value) }] };
}

function call(name: string, args: Record<string, unknown>, owner?: OwnerStatus) {
  const invalid = result(
    {
      ok: false,
      code: "INVALID_ARGUMENTS",
      retryable: false,
      requiresUserInput: true,
      nextAction: "Use a listed recipe slug or a valid five-field UTC schedule. Check the tool schema.",
    },
    true,
  );
  const schema = (owner ? statusTools : tools).find((t) => t.name === name)?.inputSchema;
  if (
    !schema ||
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    Object.keys(args).length !== schema.required.length ||
    !schema.required.every((k) => Object.hasOwn(args, k))
  )
    return invalid;
  if (owner) return result(name === "runs" ? { runs: owner.runs() } : { workflows: owner.workflows() });
  if (name === "list_recipes")
    return result({
      recipes: DIRECTORY_RECIPES.map(({ slug, name, tagline, schedule }) => ({ slug, name, tagline, schedule })),
      timezone: "UTC",
    });
  if (name === "inspect_recipe") {
    const r = typeof args.slug === "string" && DIRECTORY_RECIPES.find((recipe) => recipe.slug === args.slug);
    if (!r) return invalid;
    return result({
      slug: r.slug,
      name: r.name,
      description: r.description,
      exampleInputs: r.defaultInput,
      features: r.primitives,
      forecast: forecastCloudCron(r.schedule),
    });
  }
  if (typeof args.cron !== "string" || args.cron.length > 120 || !/^[0-9*,/ -]+$/.test(args.cron)) return invalid;
  try {
    return result(forecastCloudCron(args.cron));
  } catch {
    return invalid;
  }
}

// Stateless Streamable HTTP. There is deliberately no workflow loader or execution tool here.
export function directoryRpc(raw: string, owner?: OwnerStatus) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
  }
  if (
    msg?.jsonrpc !== "2.0" ||
    typeof msg.method !== "string" ||
    (msg.id !== undefined && typeof msg.id !== "string" && !Number.isSafeInteger(msg.id))
  ) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
  }
  if (msg.id === undefined) return;
  const envelope = { jsonrpc: "2.0", id: msg.id };
  switch (msg.method) {
    case "initialize": {
      const version = msg.params?.protocolVersion;
      return {
        ...envelope,
        result: {
          protocolVersion: ["2025-03-26", "2025-06-18", "2025-11-25"].includes(version) ? version : "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: owner ? "slingrun-status" : "slingrun", version: VERSION },
        },
      };
    }
    case "ping":
      return { ...envelope, result: {} };
    case "tools/list":
      return { ...envelope, result: { tools: owner ? statusTools : tools } };
    case "tools/call":
      return { ...envelope, result: call(msg.params?.name, msg.params?.arguments ?? {}, owner) };
    default:
      return { ...envelope, error: { code: -32601, message: "Method not found" } };
  }
}
