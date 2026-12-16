import { s, SchemaValidationError } from "./schema.ts";
import type { Infer, JsonSchema, Schema } from "./schema.ts";

export { s, SchemaValidationError };
export type { Infer, JsonSchema, Schema };

export interface WorkflowTrigger {
  /** Standard 5-field cron expression (e.g. "0 9 * * 1") */
  cron?: string;
  /** Default input payload when triggered by cron */
  defaultInput?: Record<string, unknown>;
  /** Expose as POST /run/:id webhook (default: true) */
  webhook?: boolean;
  /** Expose as an MCP tool at POST /mcp (default: true) */
  mcp?: boolean;
}

export interface StateClient {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailClient {
  send(message: EmailMessage): Promise<{ delivered: boolean; dryRun: boolean; id: string }>;
}

export interface HttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text: string;
  json<T = unknown>(): T;
}

export interface HttpClient {
  fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<HttpResponse>;
}

export interface WorkflowContext<TInput> {
  readonly runId: string;
  readonly workflowId: string;
  readonly input: TInput;
  readonly dryRun: boolean;
  readonly state: StateClient;
  readonly email: EmailClient;
  readonly http: HttpClient;
  log(message: string, data?: unknown): void;
}

export interface WorkflowDefinition<TInput = Record<string, unknown>, TOutput = unknown> {
  readonly __slingrunWorkflow: true;
  readonly id: string;
  readonly description: string;
  readonly trigger: WorkflowTrigger;
  readonly input: Schema<TInput>;
  readonly timeoutMs: number;
  readonly run: (ctx: WorkflowContext<TInput>) => Promise<TOutput> | TOutput;
}

export interface DefineWorkflowOptions<TInput, TOutput> {
  /** Unique kebab-case identifier (used for webhook path & MCP tool name) */
  id: string;
  /** Clear description surfaced to humans and MCP AI agents */
  description?: string;
  /** Cron, webhook, and MCP exposure configuration */
  trigger?: WorkflowTrigger;
  /** Typed input schema (defaults to empty object) */
  input?: Schema<TInput>;
  /** Hard execution timeout in milliseconds (default: 15000, max: 60000) */
  timeoutMs?: number;
  /** Deterministic workflow handler */
  run: (ctx: WorkflowContext<TInput>) => Promise<TOutput> | TOutput;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,62}$/;

export function defineWorkflow<
  TInput = Record<string, never>,
  TOutput = unknown,
>(options: DefineWorkflowOptions<TInput, TOutput>): WorkflowDefinition<TInput, TOutput> {
  if (!ID_PATTERN.test(options.id)) {
    throw new Error(
      `Invalid workflow id "${options.id}". Use 2-63 lowercase letters, digits, hyphens, or underscores.`,
    );
  }

  const inputSchema = (options.input ?? s.object({})) as Schema<TInput>;

  return {
    __slingrunWorkflow: true,
    id: options.id,
    description: options.description ?? `Run workflow ${options.id}`,
    trigger: {
      webhook: true,
      mcp: true,
      ...options.trigger,
    },
    input: inputSchema,
    timeoutMs: Math.min(Math.max(options.timeoutMs ?? 15_000, 500), 60_000),
    run: options.run,
  };
}
