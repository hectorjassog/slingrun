import { s, SchemaValidationError } from "./schema.ts";
import type { Infer, JsonSchema, Schema, ValidationIssue } from "./schema.ts";

export { s, SchemaValidationError };
export type { Infer, JsonSchema, Schema, ValidationIssue };

export interface WorkflowTrigger {
  /** Standard 5-field cron expression (e.g. "0 9 * * 1") */
  cron?: string;
  /** Default input payload used by cron and `slingrun test` when --input is omitted */
  defaultInput?: Record<string, unknown>;
  /** Expose as POST /run/:id webhook (default: true) */
  webhook?: boolean;
  /** Expose as an MCP tool (default: true) */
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

export interface EmailSendResult {
  status: "sent" | "simulated" | "suppressed";
  delivered: boolean;
  provider: "resend" | "local-outbox" | "dry-run";
  dryRun: boolean;
  id: string;
}

export interface EmailClient {
  send(message: EmailMessage): Promise<EmailSendResult>;
}

export interface NotifyResult {
  status: "sent" | "suppressed";
  delivered: boolean;
  channel: "slack" | "discord";
  dryRun: boolean;
}

export interface NotifyClient {
  slack(webhookUrl: string, text: string): Promise<NotifyResult>;
  discord(webhookUrl: string, content: string): Promise<NotifyResult>;
}

export interface SecretsClient {
  get(key: string): Promise<string | null>;
}

export interface BrowserClient {
  text(url: string, selector: string): Promise<{ text: string | null; engine: "playwright" | "fetch-lite"; status: number }>;
  scrape(
    url: string,
    selectors: Record<string, string>,
  ): Promise<{ data: Record<string, string | null>; engine: "playwright" | "fetch-lite"; status: number }>;
  html(url: string): Promise<{ html: string; engine: "playwright" | "fetch-lite"; status: number }>;
}

export interface HttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text: string;
  json<T = unknown>(): T;
}

export interface HttpClient {
  fetch(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<HttpResponse>;
}

export interface WorkflowContext<TInput> {
  readonly runId: string;
  readonly workflowId: string;
  readonly input: TInput;
  readonly dryRun: boolean;
  readonly state: StateClient;
  readonly secrets: SecretsClient;
  readonly email: EmailClient;
  readonly notify: NotifyClient;
  readonly browser: BrowserClient;
  readonly http: HttpClient;
  log(message: string, data?: unknown): void;
}

export interface WorkflowDefinition<TInput = Record<string, unknown>, TOutput = unknown> {
  readonly __slingrunWorkflow: true;
  readonly id: string;
  readonly description: string;
  readonly trigger: WorkflowTrigger;
  readonly input: Schema<TInput>;
  readonly output?: Schema<TOutput>;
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
  /** Optional typed output schema (validated at runtime & exposed as MCP outputSchema) */
  output?: Schema<TOutput>;
  /** Hard execution timeout in milliseconds (default: 15000, max: 60000) */
  timeoutMs?: number;
  /** Deterministic workflow handler */
  run: (ctx: WorkflowContext<TInput>) => Promise<TOutput> | TOutput;
}

export const WORKFLOW_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,62}$/;

export function validateWorkflowId(id: string): void {
  if (!WORKFLOW_ID_PATTERN.test(id)) {
    throw new Error(
      `Invalid workflow id "${id}". Use 2-63 lowercase letters, digits, hyphens, or underscores.`,
    );
  }
}

export function defineWorkflow<
  TInput = Record<string, never>,
  TOutput = unknown,
>(options: DefineWorkflowOptions<TInput, TOutput>): WorkflowDefinition<TInput, TOutput> {
  validateWorkflowId(options.id);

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
    output: options.output,
    timeoutMs: Math.min(Math.max(options.timeoutMs ?? 15_000, 500), 60_000),
    run: options.run,
  };
}
