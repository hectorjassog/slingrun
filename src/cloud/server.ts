import { onboardingRecipe } from "./starters.ts";
import { BusyError, WorkerPool } from "../runtime/isolation.ts";
import { assertSafeHttpUrl, publicFetch } from "../runtime/outbound.ts";
import { VERSION } from "../version.ts";
import { createHmac, createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { runBrowserScrape } from "../runtime/browser.ts";
import { executeWorkflowFile, inspectWorkflowFile } from "../runtime/sandbox.ts";
import type { WorkflowMetadata } from "../runtime/sandbox.ts";
import { SlingrunStore } from "../runtime/store.ts";
import { validateWorkflowId } from "../sdk/index.ts";
import { CronScheduler, nextCronRun, validateCron } from "../server/cron.ts";
import { handleMcpMessage } from "../server/mcp.ts";
import { getSeoPageHtml, renderLlmsFullTxt, renderLlmsTxt, renderRobotsTxt, renderSitemapXml } from "./pages.ts";
import { directoryRpc, type OwnerStatus } from "./directory.ts";
import { PUBLIC_RECIPES, getPublicRecipe } from "./recipes.ts";
import { renderDashboardHtml, renderSharePageHtml } from "./share-ui.ts";
import type { ShareRecord } from "./share-ui.ts";

const SELF_PATH = fileURLToPath(import.meta.url);
const __dirname = dirname(SELF_PATH);
const IS_COMPILED = SELF_PATH.endsWith(".js");
const PROJECT_ROOT = resolve(__dirname, "../..");
const LANDING_HTML_PATH = resolve(PROJECT_ROOT, "site/index.html");
const DEMO_WORKFLOW_PATH = resolve(
  __dirname,
  IS_COMPILED ? "../cli/demo-workflow.js" : "../cli/demo-workflow.ts",
);

const TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/;
const MAX_BODY_BYTES = 512_000;
class BodyLimitError extends Error {
  limit: number;
  constructor(limit: number) {
    super(`Request exceeds ${limit} byte limit`);
    this.limit = limit;
  }
}
const MAX_SOURCE_BYTES = 256 * 1024;

export interface CloudServerOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  publicUrl?: string;
}

export interface RunningCloudServer {
  server: Server;
  url: string;
  port: number;
  close(): Promise<void>;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (Number(req.headers["content-length"]) > maxBytes) {
      req.resume();
      rejectPromise(new BodyLimitError(maxBytes));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      if (size > maxBytes) return;
      size += chunk.length;
      if (size > maxBytes) {
        chunks.length = 0;
        rejectPromise(new BodyLimitError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > maxBytes) return;
      try {
        resolvePromise(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)));
      } catch { rejectPromise(new SyntaxError("Invalid UTF-8")); }
    });
    req.on("error", rejectPromise);
  });
}

function extractBearer(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) return null;
  const tok = auth.slice("Bearer ".length).trim();
  return tok.length > 0 ? tok : null;
}

function parseCookie(req: IncomingMessage, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

function validateInputAgainstSchema(
  schema: Record<string, unknown>,
  input: Record<string, unknown>,
): string | null {
  const properties = (schema.properties ?? {}) as Record<
    string,
    {
      type?: string;
      minimum?: number;
      maximum?: number;
      exclusiveMinimum?: number;
      exclusiveMaximum?: number;
      minLength?: number;
      maxLength?: number;
      enum?: unknown[];
      format?: string;
    }
  >;
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  for (const key of required) {
    const val = input[key];
    if (val === undefined || val === null || val === "") {
      return `Missing required field "${key}".`;
    }
  }
  for (const [key, prop] of Object.entries(properties)) {
    const val = input[key];
    if (val === undefined || val === null) continue;
    if (prop.type === "number" || prop.type === "integer") {
      if (typeof val !== "number" || !Number.isFinite(val)) return `Field "${key}" must be a valid number.`;
      if (prop.type === "integer" && !Number.isInteger(val)) return `Field "${key}" must be a whole number.`;
      if (typeof prop.minimum === "number" && val < prop.minimum) return `Field "${key}" must be at least ${prop.minimum}.`;
      if (typeof prop.maximum === "number" && val > prop.maximum) return `Field "${key}" must be at most ${prop.maximum}.`;
      if (typeof prop.exclusiveMinimum === "number" && val <= prop.exclusiveMinimum) return `Field "${key}" must be greater than ${prop.exclusiveMinimum}.`;
      if (typeof prop.exclusiveMaximum === "number" && val >= prop.exclusiveMaximum) return `Field "${key}" must be less than ${prop.exclusiveMaximum}.`;
    } else if (prop.type === "boolean") {
      if (typeof val !== "boolean") return `Field "${key}" must be true or false.`;
    } else if (prop.type === "string") {
      if (typeof val !== "string") return `Field "${key}" must be text.`;
      if (typeof prop.minLength === "number" && val.length < prop.minLength) return `Field "${key}" must be at least ${prop.minLength} characters.`;
      if (typeof prop.maxLength === "number" && val.length > prop.maxLength) return `Field "${key}" must be at most ${prop.maxLength} characters.`;
      if (prop.format === "uri" && val.length > 0) {
        try {
          assertSafeHttpUrl(val);
        } catch (err) {
          return `Field "${key}": ${err instanceof Error ? err.message : "invalid URL"}`;
        }
      }
    }
    if (Array.isArray(prop.enum) && prop.enum.length > 0 && !prop.enum.includes(val)) {
      return `Field "${key}" must be one of: ${prop.enum.join(", ")}.`;
    }
  }
  return null;
}

export async function startCloudServer(options: CloudServerOptions = {}): Promise<RunningCloudServer> {
  const bindHost = options.host ?? "127.0.0.1";
  const isLoopbackHost = ["127.0.0.1", "localhost", "::1"].includes(bindHost);
  const image = process.env.SLINGRUN_WORKER_IMAGE;
  const pool = new WorkerPool(image);
  const demoPool = new WorkerPool();
  const localDevelopment = isLoopbackHost && !options.publicUrl && process.env.NODE_ENV !== "production";
  let executionEnabled = !!image || localDevelopment;
  if (image && !localDevelopment) {
    try {
      // Verify the configured engine with a fixed, bundled workflow before accepting tenants.
      await inspectWorkflowFile(resolve(PROJECT_ROOT, "examples/calc-metrics.ts"), pool, "startup");
    } catch {
      executionEnabled = false;
      console.warn("Hosted execution paused. Check the worker engine and preloaded image.");
    }
  }
  const hosting = !executionEnabled ? "paused" : image ? "isolated" : "local-trusted";
  const dataDir = resolve(options.dataDir ?? ".slingrun-cloud");
  const tenantsDir = join(dataDir, "tenants");
  mkdirSync(tenantsDir, { recursive: true });

  const db = new DatabaseSync(join(dataDir, "cloud.db"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      tenant TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deployments (
      tenant TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant, workflow_id)
    );

    CREATE TABLE IF NOT EXISTS webhook_keys (
      tenant TEXT NOT NULL, workflow_id TEXT NOT NULL, secret TEXT NOT NULL,
      PRIMARY KEY (tenant, workflow_id)
    );
    CREATE TABLE IF NOT EXISTS webhook_receipts (
      signature TEXT PRIMARY KEY, expires INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS onboarding_counts (
      day TEXT NOT NULL, stage TEXT NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY(day, stage)
    );

    CREATE TABLE IF NOT EXISTS waitlist (
      email TEXT PRIMARY KEY,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS email_codes (
      email TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      expires INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      tenant TEXT NOT NULL,
      email TEXT NOT NULL,
      expires INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS email_tenants (
      email TEXT PRIMARY KEY,
      tenant TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS shares (
      id TEXT PRIMARY KEY,
      owner_tenant TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      source TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      sample_output_json TEXT,
      created_at TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS share_activations (
      idempotency_key TEXT PRIMARY KEY,
      tenant TEXT NOT NULL,
      share_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Legacy public_selectors lacks upstream status. Keep it untouched, outside the verified pool.
    CREATE TABLE IF NOT EXISTS verified_selectors_v2 (
      host TEXT NOT NULL,
      path TEXT NOT NULL,
      selector TEXT NOT NULL,
      engine TEXT NOT NULL,
      hits INTEGER NOT NULL DEFAULT 1,
      avg_latency_ms INTEGER NOT NULL DEFAULT 0,
      last_verified_at TEXT NOT NULL,
      PRIMARY KEY (host, path, selector)
    );
  `);

  try {
    db.exec("ALTER TABLE deployments ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;");
  } catch {
    // Column already exists
  }

  // Preserve setup time across config edits and redeploys. Older rows have unknown setup.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('deployments') WHERE name='created_at'").get()) {
    db.exec("ALTER TABLE deployments ADD COLUMN created_at TEXT");
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS deployment_setup AFTER INSERT ON deployments
    BEGIN
      UPDATE deployments SET created_at = NEW.updated_at WHERE tenant = NEW.tenant AND workflow_id = NEW.workflow_id;
    END`);

  const seedSelector = db.prepare(`
    INSERT OR IGNORE INTO verified_selectors_v2 (host, path, selector, engine, hits, avg_latency_ms, last_verified_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const seedNow = new Date().toISOString();
  seedSelector.run("news.ycombinator.com", "/", "title", "fetch-lite", 12, 140, seedNow);
  seedSelector.run("example.com", "/", "title", "fetch-lite", 10, 95, seedNow);
  seedSelector.run("slingrun.com", "/", "h1", "fetch-lite", 8, 85, seedNow);

  function recordVerifiedSelector(targetUrl: string, selector: string, engine: string, latencyMs: number): void {
    try {
      const parsed = new URL(targetUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
      const host = parsed.hostname.toLowerCase();
      const normPath = parsed.pathname || "/";
      const existing = db
        .prepare("SELECT hits, avg_latency_ms FROM verified_selectors_v2 WHERE host = ? AND path = ? AND selector = ?")
        .get(host, normPath, selector) as { hits: number; avg_latency_ms: number } | undefined;
      const now = new Date().toISOString();
      if (existing) {
        const nextHits = existing.hits + 1;
        const nextAvg = Math.round((existing.avg_latency_ms * existing.hits + latencyMs) / nextHits);
        db.prepare(
          "UPDATE verified_selectors_v2 SET engine = ?, hits = ?, avg_latency_ms = ?, last_verified_at = ? WHERE host = ? AND path = ? AND selector = ?",
        ).run(engine, nextHits, nextAvg, now, host, normPath, selector);
      } else {
        db.prepare(
          "INSERT INTO verified_selectors_v2 (host, path, selector, engine, hits, avg_latency_ms, last_verified_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
        ).run(host, normPath, selector, engine, Math.round(latencyMs), now);
      }
    } catch {
      // Ignore malformed URLs
    }
  }

  const runtimeStore = new SlingrunStore(join(dataDir, "runtime.db"));
  const landingHtml = existsSync(LANDING_HTML_PATH)
    ? readFileSync(LANDING_HTML_PATH, "utf-8")
    : "<h1>slingrun cloud</h1>";

  const demoPath = resolve(PROJECT_ROOT, "site/directory-demo.mp4");
  const directoryDemo = existsSync(demoPath) ? readFileSync(demoPath) : null;

  function authenticateSession(req: IncomingMessage): { tenant: string; email: string } | null {
    const rawCookie = parseCookie(req, "sr_session");
    if (!rawCookie) return null;
    const h = hashToken(rawCookie);
    const now = Math.floor(Date.now() / 1000);
    const row = db
      .prepare("SELECT tenant, email, expires FROM sessions WHERE token_hash = ?")
      .get(h) as { tenant: string; email: string; expires: number } | undefined;
    if (!row || row.expires < now) return null;
    return { tenant: row.tenant, email: row.email };
  }

  function isSameOriginForCookie(req: IncomingMessage): boolean {
    const method = req.method ?? "GET";
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
    const origin = req.headers.origin;
    if (!origin) return localDevelopment;
    try {
      const parsedOrigin = new URL(origin);
      const expected = new URL(baseUrl || `http://${req.headers.host ?? "127.0.0.1"}`);
      return parsedOrigin.origin === expected.origin;
    } catch {
      return false;
    }
  }

  function authenticate(req: IncomingMessage): string | null {
    if (req.headers.authorization !== undefined) {
      const token = extractBearer(req);
      if (!token) return null;
      const h = hashToken(token);
      const rows = db.prepare("SELECT tenant, token_hash FROM tenants").all() as Array<{
        tenant: string;
        token_hash: string;
      }>;
      const hBuf = Buffer.from(h, "hex");
      for (const row of rows) {
        const rowBuf = Buffer.from(row.token_hash, "hex");
        if (rowBuf.length === hBuf.length && timingSafeEqual(rowBuf, hBuf)) {
          return row.tenant;
        }
      }
      return null;
    }
    if (!isSameOriginForCookie(req)) return null;
    return authenticateSession(req)?.tenant ?? null;
  }

  function listTenantWorkflows(tenant: string): Array<WorkflowMetadata & { paused: boolean }> {
    const rows = db
      .prepare("SELECT metadata_json, paused FROM deployments WHERE tenant = ? ORDER BY workflow_id ASC")
      .all(tenant) as Array<{ metadata_json: string; paused: number }>;
    return rows.map((r) => ({ ...(JSON.parse(r.metadata_json) as WorkflowMetadata), paused: Boolean(r.paused) }));
  }

  function getTenantWorkflow(tenant: string, workflowId: string): (WorkflowMetadata & { paused: boolean }) | null {
    const row = db
      .prepare("SELECT metadata_json, paused FROM deployments WHERE tenant = ? AND workflow_id = ?")
      .get(tenant, workflowId) as { metadata_json: string; paused: number } | undefined;
    return row ? { ...(JSON.parse(row.metadata_json) as WorkflowMetadata), paused: Boolean(row.paused) } : null;
  }

  function listAllScheduledWorkflows(): WorkflowMetadata[] {
    const rows = db
      .prepare("SELECT tenant, metadata_json FROM deployments WHERE paused = 0")
      .all() as Array<{ tenant: string; metadata_json: string }>;
    return rows.map((r) => {
      const meta = JSON.parse(r.metadata_json) as WorkflowMetadata;
      return { ...meta, id: `${r.tenant}:${meta.id}` };
    });
  }

  function getShareById(shareId: string): ShareRecord | null {
    const row = db
      .prepare(
        "SELECT id, owner_tenant, workflow_id, title, description, source, metadata_json, sample_output_json, created_at, revoked FROM shares WHERE id = ?",
      )
      .get(shareId) as
      | {
          id: string;
          owner_tenant: string;
          workflow_id: string;
          title: string;
          description: string;
          source: string;
          metadata_json: string;
          sample_output_json: string | null;
          created_at: string;
          revoked: number;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      ownerTenant: row.owner_tenant,
      workflowId: row.workflow_id,
      title: row.title,
      description: row.description,
      source: row.source,
      metadata: JSON.parse(row.metadata_json) as WorkflowMetadata,
      sampleOutput: row.sample_output_json ? JSON.parse(row.sample_output_json) : null,
      createdAt: row.created_at,
      revoked: Boolean(row.revoked),
    };
  }

  const cron = new CronScheduler(listAllScheduledWorkflows(), (wf) => {
    if (!executionEnabled) return;
    void executeWorkflowFile({
      pool,
      filePath: wf.filePath,
      workflowId: wf.id,
      input: wf.trigger.defaultInput ?? {},
      trigger: "cron",
      timeoutMs: wf.timeoutMs,
      store: runtimeStore,
    }).catch(err => console.warn("Cron execution skipped", err instanceof BusyError ? "capacity" : "worker unavailable"));
  });

  let baseUrl = options.publicUrl ?? "";

  // Simple in-memory per-IP rate limiter (sliding window) for public endpoints
  const ipHits = new Map<string, { count: number; resetAt: number }>();
  function checkRateLimit(req: IncomingMessage, bucket: string, maxRequests: number, windowMs = 60_000): boolean {
    const ip = process.env.FLY_APP_NAME && req.headers["fly-client-ip"]
      ? String(req.headers["fly-client-ip"])
      : req.socket.remoteAddress ?? "unknown";
    const key = bucket.startsWith("hook:") ? bucket : `${bucket}:${ip}`;
    const now = Date.now();
    const entry = ipHits.get(key);
    if (!entry || now > entry.resetAt) {
      if (ipHits.size >= 10000) {
        for (const [id, hit] of ipHits) if (hit.resetAt <= now) ipHits.delete(id);
        if (ipHits.size >= 10000) return false;
      }
      ipHits.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (entry.count >= maxRequests) return false;
    entry.count++;
    return true;
  }

  const FREE_TENANT_MAX_WORKFLOWS = 5;

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#09090b"/><g transform="translate(8, 13) scale(0.19)"><polygon points="8,28 36,28 60,56 32,56" fill="#52525b"/><polygon points="54,28 210,28 256,82 100,82" fill="#f4f4f5"/><polygon points="0,114 156,114 202,168 46,168" fill="#4ade80"/></g></svg>`;

const OG_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="#09090b"/><rect x="44" y="44" width="1112" height="542" rx="14" fill="#0e0e11" stroke="#27272a" stroke-width="2"/><g transform="translate(94, 82) scale(0.18)"><polygon points="8,28 36,28 60,56 32,56" fill="#52525b"/><polygon points="54,28 210,28 256,82 100,82" fill="#f4f4f5"/><polygon points="0,114 156,114 202,168 46,168" fill="#4ade80"/></g><text x="154" y="110" fill="#f4f4f5" font-family="'Space Grotesk',Inter,system-ui,sans-serif" font-size="30" font-weight="700" letter-spacing="-1.2">slingrun</text><text x="96" y="245" fill="#f4f4f5" font-family="'Space Grotesk',Inter,system-ui,sans-serif" font-size="60" font-weight="700" letter-spacing="-1.8">Run scripts on a schedule.</text><text x="96" y="315" fill="#71717a" font-family="'Space Grotesk',Inter,system-ui,sans-serif" font-size="52" font-weight="700" letter-spacing="-1.4">Share a workflow or get a change alert.</text><rect x="96" y="382" width="1008" height="74" rx="8" fill="#131317" stroke="#34343e" stroke-width="2"/><text x="124" y="428" fill="#4ade80" font-family="'JetBrains Mono',ui-monospace,Menlo,monospace" font-size="24">$ npx slingrun watch https://example.com --selector title --every 1h --deploy</text><text x="96" y="528" fill="#a1a1aa" font-family="'JetBrains Mono',ui-monospace,Menlo,monospace" font-size="22">1 TypeScript file  ·  Webhook + Cron + KV State + Browser + Remote MCP  ·  0 AI tokens</text></svg>`;

  const countStage = db.prepare(`INSERT INTO onboarding_counts VALUES (date('now'), ?, 1)
    ON CONFLICT(day, stage) DO UPDATE SET count = count + 1`);

  const server = createServer(async (req, res) => {
    try {
      const hostHeader = String(req.headers.host ?? "").toLowerCase();
      if (hostHeader === "www.slingrun.com") {
        res.writeHead(301, { location: `https://slingrun.com${req.url ?? "/"}` });
        res.end();
        return;
      }

      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const path = url.pathname;
      if (
        !executionEnabled &&
        (path === "/v1/deploy" ||
          path === "/v1/secrets" ||
          path === "/v1/webhook-key" ||
          path === "/v1/shares" ||
          path.startsWith("/v1/shares/") ||
          path.startsWith("/v1/workflows/") ||
          path.startsWith("/t/") ||
          path.startsWith("/v1/auth/"))
      ) {
        sendJson(res, 503, { error: "Tenant execution paused. Configure isolated workers before enabling hosting." });
        return;
      }
      const effectiveBase = baseUrl || `http://${req.headers.host ?? "127.0.0.1"}`;

      if (directoryDemo && path === "/directory-demo.mp4" && (req.method === "GET" || req.method === "HEAD")) {
        const size = directoryDemo.length;
        const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
        const start = range ? Number(range[1]) : 0;
        const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        if (start > end) {
          res.writeHead(416, { "content-range": `bytes */${size}` }).end();
          return;
        }
        res.writeHead(range ? 206 : 200, {
          "content-type": "video/mp4",
          "content-length": end - start + 1,
          "accept-ranges": "bytes",
          ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
        });
        res.end(req.method === "HEAD" ? undefined : directoryDemo.subarray(start, end + 1));
        return;
      }

      if (path === "/.well-known/openai-apps-challenge" && process.env.OPENAI_APPS_CHALLENGE &&
          (req.method === "GET" || req.method === "HEAD")) {
        res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
        res.end(process.env.OPENAI_APPS_CHALLENGE);
        return;
      }

      if (path === "/mcp" || path === "/mcp/manage") {
        res.setHeader("cache-control", "no-store");
        if (req.headers.origin && req.headers.origin !== new URL(effectiveBase).origin) {
          sendJson(res, 403, { error: "Invalid origin" });
          return;
        }
        if (req.method !== "POST") {
          res.writeHead(405, { allow: "POST" }).end();
          return;
        }
        if (!checkRateLimit(req, "directory", 180)) {
          sendJson(res, 429, { error: "Try again later" });
          return;
        }
        let owner: OwnerStatus | undefined;
        if (path === "/mcp/manage") {
          const tenant = req.headers.authorization && authenticate(req);
          if (!tenant) {
            res.setHeader("www-authenticate", "Bearer");
            sendJson(res, 401, { error: "Cloud bearer token required" });
            return;
          }
          const prefix = tenant + ":";
          owner = {
            workflows: () => listTenantWorkflows(tenant).map(({ id, paused, trigger }) => ({
              id, paused, cron: trigger.cron ?? null,
            })),
            runs: () => runtimeStore.listRuns({ workflowIdPrefix: prefix, limit: 20 })
              .map(({ workflowId, trigger, status, durationMs, createdAt }) => ({
                workflowId: workflowId.slice(prefix.length), trigger, status, durationMs, createdAt,
              })),
          };
        }
        const reply = directoryRpc(await readBody(req, 16384), owner);
        if (!reply) res.writeHead(202).end();
        else sendJson(res, 200, reply);
        return;
      }

      if ((req.method === "GET" || req.method === "HEAD") && path === "/favicon.ico") {
        res.writeHead(200, {
          "content-type": "image/svg+xml",
          "cache-control": "public, max-age=86400",
          "content-length": Buffer.byteLength(FAVICON_SVG),
        });
        res.end(req.method === "HEAD" ? undefined : FAVICON_SVG);
        return;
      }

      if ((req.method === "GET" || req.method === "HEAD") && path === "/og.svg") {
        res.writeHead(200, {
          "content-type": "image/svg+xml",
          "cache-control": "public, max-age=86400",
          "content-length": Buffer.byteLength(OG_SVG),
        });
        res.end(req.method === "HEAD" ? undefined : OG_SVG);
        return;
      }

      if ((req.method === "GET" || req.method === "HEAD") && path === "/") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(landingHtml),
        });
        res.end(req.method === "HEAD" ? undefined : landingHtml);
        return;
      }

      if ((req.method === "GET" || req.method === "HEAD") && path === "/robots.txt") {
        const txt = renderRobotsTxt();
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": Buffer.byteLength(txt),
        });
        res.end(req.method === "HEAD" ? undefined : txt);
        return;
      }

      if ((req.method === "GET" || req.method === "HEAD") && path === "/sitemap.xml") {
        const xml = renderSitemapXml();
        res.writeHead(200, {
          "content-type": "application/xml; charset=utf-8",
          "content-length": Buffer.byteLength(xml),
        });
        res.end(req.method === "HEAD" ? undefined : xml);
        return;
      }

      if ((req.method === "GET" || req.method === "HEAD") && (path === "/llms.txt" || path === "/llms-full.txt")) {
        const md = path === "/llms.txt" ? renderLlmsTxt() : renderLlmsFullTxt();
        res.writeHead(200, {
          "content-type": "text/markdown; charset=utf-8",
          "content-length": Buffer.byteLength(md),
        });
        res.end(req.method === "HEAD" ? undefined : md);
        return;
      }

      if ((req.method === "GET" || req.method === "HEAD") && path === "/vs/n8n-val-town-lambda") {
        res.writeHead(301, { location: "/vs/alternatives" });
        res.end();
        return;
      }

      if ((req.method === "GET" || req.method === "HEAD") && path === "/app") {
        const html = renderDashboardHtml();
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "frame-ancestors 'none'",
          "x-frame-options": "DENY",
          "content-length": Buffer.byteLength(html),
        });
        res.end(req.method === "HEAD" ? undefined : html);
        return;
      }

      if ((req.method === "GET" || req.method === "HEAD") && path.startsWith("/s/")) {
        let shareId = "";
        try {
          shareId = decodeURIComponent(path.slice("/s/".length)).replace(/\/$/, "");
        } catch {
          sendJson(res, 404, { error: "Shared automation not found or no longer available." });
          return;
        }
        const share = /^[a-z0-9_-]{6,32}$/i.test(shareId) ? getShareById(shareId) : null;
        if (!share || share.revoked) {
          sendJson(res, 404, { error: "Shared automation not found or no longer available." });
          return;
        }
        const html = renderSharePageHtml(share);
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "frame-ancestors 'none'",
          "x-frame-options": "DENY",
          "content-length": Buffer.byteLength(html),
        });
        res.end(req.method === "HEAD" ? undefined : html);
        return;
      }

      if (req.method === "GET" || req.method === "HEAD") {
        const seoHtml = getSeoPageHtml(path);
        if (seoHtml) {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-length": Buffer.byteLength(seoHtml),
          });
          res.end(req.method === "HEAD" ? undefined : seoHtml);
          return;
        }
      }

      if (req.method === "GET" && path === "/health") {
        sendJson(res, 200, { ok: true, service: "slingrun-cloud", version: VERSION, hosting });
        return;
      }

      if (req.method === "GET" && path === "/v1/admin/stats") {
        const requiredSecret = process.env.SLINGRUN_CLOUD_SIGNUP_SECRET;
        if (!requiredSecret || req.headers["x-signup-secret"] !== requiredSecret) {
          sendJson(res, 403, { error: "Forbidden" });
          return;
        }
        const waitlist = db
          .prepare("SELECT email, created_at FROM waitlist ORDER BY created_at DESC LIMIT 100")
          .all();
        const tenants = db.prepare("SELECT COUNT(*) as c FROM tenants").get() as { c: number };
        const deployments = db.prepare("SELECT COUNT(*) as c FROM deployments").get() as { c: number };
        const recentRuns = runtimeStore.listRuns({ limit: 15 });
        sendJson(res, 200, {
          ok: true,
          counts: {
            waitlist: waitlist.length,
            tenants: tenants.c,
            deployments: deployments.c,
          },
          waitlist,
          recentRuns,
        });
        return;
      }

      if (req.method === "GET" && path === "/v1/recipes") {
        sendJson(res, 200, {
          ok: true,
          recipes: PUBLIC_RECIPES.map(({ source: _source, ...meta }) => ({
            ...meta,
            url: `${effectiveBase}/r/${meta.slug}`,
            command: `npx slingrun clone ${meta.slug} --deploy`,
          })),
        });
        return;
      }

      if (req.method === "GET" && path.startsWith("/v1/recipes/")) {
        const slug = decodeURIComponent(path.slice("/v1/recipes/".length));
        const recipe = getPublicRecipe(slug);
        if (!recipe) {
          sendJson(res, 404, { error: `Recipe "${slug}" not found` });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          recipe: {
            ...recipe,
            url: `${effectiveBase}/r/${recipe.slug}`,
            command: `npx slingrun clone ${recipe.slug} --deploy`,
          },
        });
        return;
      }

      if (req.method === "GET" && path === "/v1/selectors/suggest") {
        const rawUrl = url.searchParams.get("url") ?? "";
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          sendJson(res, 400, { error: "Provide a valid ?url=https://... query parameter." });
          return;
        }
        const host = parsed.hostname.toLowerCase();
        const normPath = parsed.pathname || "/";
        const exact = db
          .prepare(
            "SELECT selector, engine, hits, avg_latency_ms, last_verified_at FROM verified_selectors_v2 WHERE host = ? AND path = ? ORDER BY hits DESC, avg_latency_ms ASC LIMIT 5",
          )
          .all(host, normPath) as Array<{
          selector: string;
          engine: string;
          hits: number;
          avg_latency_ms: number;
          last_verified_at: string;
        }>;
        const suggestions =
          exact.length > 0
            ? exact
            : (db
                .prepare(
                  "SELECT selector, engine, hits, avg_latency_ms, last_verified_at FROM verified_selectors_v2 WHERE host = ? ORDER BY hits DESC, avg_latency_ms ASC LIMIT 5",
                )
                .all(host) as Array<{
                selector: string;
                engine: string;
                hits: number;
                avg_latency_ms: number;
                last_verified_at: string;
              }>);
        sendJson(res, 200, {
          ok: true,
          host,
          path: normPath,
          suggestions,
        });
        return;
      }

      if (req.method === "POST" && (path === "/v1/demo/starter" || path === "/v1/demo/event")) {
        if (!isSameOriginForCookie(req) || !req.headers["content-type"]?.startsWith("application/json")) {
          return sendJson(res, 403, { error: "Same-origin JSON required." });
        }
        if (!checkRateLimit(req, "starter", 60)) return sendJson(res, 429, { error: "Retry in one minute." });
        const draft = JSON.parse(await readBody(req, 4096));
        if (path === "/v1/demo/event") {
          if (!["visit", "preview", "continue"].includes(draft?.stage)) return sendJson(res, 400, { error: "Invalid event." });
          countStage.run(draft.stage);
          return sendJson(res, 200, { ok: true });
        }
        const recipe = onboardingRecipe(draft ?? {});
        if (!recipe) return sendJson(res, 400, { error: "Check your example settings and try again." });
        return sendJson(res, 200, { recipe });
      }

      if (req.method === "POST" && path === "/v1/demo/watch") {
        if (!checkRateLimit(req, "demo-watch", 15)) {
          sendJson(res, 429, { error: "Rate limit exceeded. Try again in a minute." });
          return;
        }
        const raw = await readBody(req, 4_096);
        const body = JSON.parse(raw || "{}") as { url?: string; selector?: string };
        const targetUrl = String(body.url ?? "https://slingrun.com").trim();
        const selector = String(body.selector ?? "title").trim();
        if (!targetUrl || !selector || targetUrl.length > 500 || selector.length > 120) {
          sendJson(res, 400, { error: "Provide a valid http(s) url and CSS selector." });
          return;
        }
        const target = URL.parse(targetUrl);
        if (!target || !["http:", "https:"].includes(target.protocol) || target.username || target.password ||
            target.search || target.hash || /[\x00-\x1f\x7f]/.test(targetUrl + selector)) {
          return sendJson(res, 400, { ok: false, error: "Use a public HTTP(S) page without credentials, query parameters or fragments." });
        }
        // Shared across visitors on this controller. Bound both origin traffic and overall work.
        if (!checkRateLimit(req, "hook:watch-host:" + target.hostname.replace(/\.$/, ""), 12) ||
            !checkRateLimit(req, "hook:watch-total", 90)) {
          res.setHeader("retry-after", "60");
          return sendJson(res, 429, { ok: false, error: "Public preview capacity reached. Retry in a minute." });
        }
        const t0 = Date.now();
        try {
          const resScrape = await demoPool.run("watch", () => runBrowserScrape(
            targetUrl,
            { value: selector },
            AbortSignal.timeout(8_000), true,
          ));
          const durationMs = Date.now() - t0;
          const healthy = resScrape.status >= 200 && resScrape.status < 300;
          const extracted = healthy ? resScrape.data.value?.trim() || null : null;
          const hint = resScrape.engine === "fetch-lite"
            ? " fetch-lite reads static HTML. If JavaScript renders this content, run locally with Playwright and Chromium installed."
            : "";
          if (extracted !== null) {
            recordVerifiedSelector(targetUrl, selector, resScrape.engine, durationMs);
          }
          const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
          sendJson(res, 200, {
            ok: extracted !== null,
            url: targetUrl,
            selector,
            extracted,
            engine: resScrape.engine,
            status: resScrape.status,
            durationMs,
            llmTokensUsed: 0,
            ...(extracted
              ? { command: `npx slingrun watch ${quote(targetUrl)} --selector ${quote(selector)} --every 1h --deploy` }
              : { error: healthy
                  ? `Selector "${selector}" matched no text on ${targetUrl}.${hint}`
                  : `Target returned HTTP ${resScrape.status}. Check the URL before deploying.` }),
          });
        } catch (err) {
          if (err instanceof BusyError) throw err;
          sendJson(res, 422, {
            ok: false,
            url: targetUrl,
            selector,
            durationMs: Date.now() - t0,
            llmTokensUsed: 0,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (req.method === "POST" && path === "/v1/demo/run") {
        if (!checkRateLimit(req, "demo", 20)) {
          sendJson(res, 429, { error: "Rate limit exceeded. Try again in a minute." });
          return;
        }
        const raw = await readBody(req, 8_192);
        let input: Record<string, unknown> = { arpuMonthly: 49, grossMarginPct: 80, monthlyChurnPct: 3.5, cac: 320 };
        if (raw.trim()) {
          const parsed = JSON.parse(raw) as { input?: Record<string, unknown> };
          if (parsed.input && typeof parsed.input === "object") {
            input = parsed.input;
          }
        }
        const record = await executeWorkflowFile({
          filePath: DEMO_WORKFLOW_PATH,
          pool: demoPool,
          workflowId: "demo:calc-metrics",
          input,
          dryRun: true,
          trigger: "webhook",
          timeoutMs: 5_000,
        });
        sendJson(res, record.status === "ok" ? 200 : 422, {
          ok: record.status === "ok",
          workflow: "calc-metrics",
          durationMs: record.durationMs,
          llmTokensUsed: 0,
          output: record.output,
          error: record.error,
        });
        return;
      }

      if (req.method === "POST" && path === "/v1/waitlist") {
        if (!checkRateLimit(req, "waitlist", 10)) {
          sendJson(res, 429, { error: "Too many requests" });
          return;
        }
        const raw = await readBody(req, 16_384);
        const parsed = JSON.parse(raw || "{}") as { email?: string };
        const email = String(parsed.email ?? "").trim().toLowerCase();
        if (!email.includes("@") || email.length < 5 || email.length > 200) {
          sendJson(res, 400, { error: "Valid email is required" });
          return;
        }
        db.prepare("INSERT OR IGNORE INTO waitlist (email, created_at) VALUES (?, ?)").run(
          email,
          new Date().toISOString(),
        );
        sendJson(res, 201, { ok: true, email });
        return;
      }

      // Passwordless email 6-digit code browser sign-in
      if (req.method === "POST" && path === "/v1/auth/email/start") {
        if (!isSameOriginForCookie(req) || !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
          sendJson(res, 403, { error: "Same-origin application/json request required." });
          return;
        }
        if (!checkRateLimit(req, "email-auth-start", 30, 60 * 60_000)) {
          sendJson(res, 429, { error: "Too many sign-in code requests from this network. Try again later." });
          return;
        }
        const raw = await readBody(req, 4_096);
        const parsed = JSON.parse(raw || "{}") as { email?: string };
        const email = String(parsed.email ?? "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
          sendJson(res, 400, { error: "Provide a valid email address." });
          return;
        }
        if (!checkRateLimit(req, `hook:email-otp:${hashToken(email).slice(0, 16)}`, 3, 10 * 60_000)) {
          sendJson(res, 429, { error: "Please wait a few minutes before requesting another code for this email." });
          return;
        }
        const resendKey = process.env.RESEND_API_KEY;
        if (!resendKey && !localDevelopment) {
          sendJson(res, 503, { error: "Email sign-in is not configured on this server yet." });
          return;
        }
        const code = String(randomInt(100_000, 1_000_000));
        const expires = Math.floor(Date.now() / 1000) + 600;
        db.prepare(
          `INSERT INTO email_codes (email, code_hash, expires, attempts)
           VALUES (?, ?, ?, 0)
           ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires = excluded.expires, attempts = 0`,
        ).run(email, hashToken(code), expires);

        if (resendKey) {
          const from = process.env.SLINGRUN_EMAIL_FROM ?? "Slingrun <hello@slingrun.com>";
          const mailRes = await publicFetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              authorization: `Bearer ${resendKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              from,
              to: [email],
              subject: `Your Slingrun sign-in code: ${code}`,
              text: `Your 6-digit Slingrun sign-in code is: ${code}\n\nIt expires in 10 minutes. If you didn't request this, you can safely ignore this email.`,
            }),
            signal: AbortSignal.timeout(10_000),
          });
          if (!mailRes.ok) {
            sendJson(res, 502, { error: "Could not send sign-in email. Please try again." });
            return;
          }
          sendJson(res, 200, { ok: true, email });
          return;
        }
        sendJson(res, 200, { ok: true, email, devCode: code });
        return;
      }

      if (req.method === "POST" && path === "/v1/auth/email/verify") {
        if (!isSameOriginForCookie(req) || !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
          sendJson(res, 403, { error: "Same-origin application/json request required." });
          return;
        }
        if (!checkRateLimit(req, "email-auth-verify", 15, 15 * 60_000)) {
          sendJson(res, 429, { error: "Too many verification attempts. Try again later." });
          return;
        }
        const raw = await readBody(req, 4_096);
        const parsed = JSON.parse(raw || "{}") as { email?: string; code?: string; starter?: boolean };
        const email = String(parsed.email ?? "").trim().toLowerCase();
        const code = String(parsed.code ?? "").trim();
        if (!email || !/^\d{6}$/.test(code)) {
          sendJson(res, 400, { error: "Provide your email and 6-digit code." });
          return;
        }
        const now = Math.floor(Date.now() / 1000);
        db.prepare("DELETE FROM email_codes WHERE expires < ?").run(now);
        db.prepare("DELETE FROM sessions WHERE expires < ?").run(now);
        const row = db
          .prepare("SELECT code_hash, expires, attempts FROM email_codes WHERE email = ?")
          .get(email) as { code_hash: string; expires: number; attempts: number } | undefined;
        if (!row || row.expires < now || row.attempts >= 5) {
          db.prepare("DELETE FROM email_codes WHERE email = ?").run(email);
          sendJson(res, 401, { error: "Code expired or invalid. Request a new code." });
          return;
        }
        const candidateHash = Buffer.from(hashToken(code), "hex");
        const storedHash = Buffer.from(row.code_hash, "hex");
        if (candidateHash.length !== storedHash.length || !timingSafeEqual(candidateHash, storedHash)) {
          db.prepare("UPDATE email_codes SET attempts = attempts + 1 WHERE email = ?").run(email);
          sendJson(res, 401, { error: "Invalid code. Please try again." });
          return;
        }
        db.prepare("DELETE FROM email_codes WHERE email = ?").run(email);

        let mapping = db
          .prepare("SELECT tenant FROM email_tenants WHERE email = ?")
          .get(email) as { tenant: string } | undefined;
        if (!mapping) {
          const tenant = `u-${randomBytes(4).toString("hex")}`;
          const createdAt = new Date().toISOString();
          const apiToken = `sr_live_${randomBytes(24).toString("hex")}`;
          db.prepare("INSERT INTO tenants (tenant, token_hash, created_at) VALUES (?, ?, ?)").run(
            tenant,
            hashToken(apiToken),
            createdAt,
          );
          db.prepare("INSERT INTO email_tenants (email, tenant, created_at) VALUES (?, ?, ?)").run(
            email,
            tenant,
            createdAt,
          );
          mapping = { tenant };
          if (parsed.starter === true) countStage.run("signup");
        }

        const sessionToken = `sr_sess_${randomBytes(24).toString("hex")}`;
        const sessionExpires = now + 14 * 24 * 60 * 60;
        db.prepare("INSERT INTO sessions (token_hash, tenant, email, expires) VALUES (?, ?, ?, ?)").run(
          hashToken(sessionToken),
          mapping.tenant,
          email,
          sessionExpires,
        );
        const isSecure = effectiveBase.startsWith("https://");
        res.setHeader(
          "set-cookie",
          `sr_session=${encodeURIComponent(sessionToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${14 * 24 * 60 * 60}${isSecure ? "; Secure" : ""}`,
        );
        sendJson(res, 200, { ok: true, tenant: mapping.tenant, email });
        return;
      }

      if (req.method === "POST" && path === "/v1/auth/logout") {
        if (!isSameOriginForCookie(req)) {
          sendJson(res, 403, { error: "Forbidden Origin" });
          return;
        }
        const rawCookie = parseCookie(req, "sr_session");
        if (rawCookie) {
          db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(rawCookie));
        }
        const isSecure = effectiveBase.startsWith("https://");
        res.setHeader(
          "set-cookie",
          `sr_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${isSecure ? "; Secure" : ""}`,
        );
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && path === "/v1/auth/me") {
        const sess = authenticateSession(req);
        if (!sess) {
          sendJson(res, 401, { error: "Not signed in" });
          return;
        }
        sendJson(res, 200, { ok: true, tenant: sess.tenant, email: sess.email });
        return;
      }

      // Zero-friction instant free-tier provisioning (strictly rate-limited per IP)
      if (req.method === "POST" && path === "/v1/auth/instant") {
        if (!localDevelopment && process.env.SLINGRUN_ALLOW_INSTANT !== "1") {
          sendJson(res, 403, { error: "Instant signup is paused. Ask the operator for access." });
          return;
        }
        if (!checkRateLimit(req, "instant-auth", 3, 24 * 60 * 60_000)) {
          sendJson(res, 429, {
            error: "Daily free-tier provisioning limit reached for this IP. Reuse your saved ~/.slingrun/config.json token.",
          });
          return;
        }
        const tenant = `u-${randomBytes(4).toString("hex")}`;
        const token = `sr_live_${randomBytes(24).toString("hex")}`;
        db.prepare("INSERT INTO tenants (tenant, token_hash, created_at) VALUES (?, ?, ?)").run(
          tenant,
          hashToken(token),
          new Date().toISOString(),
        );
        sendJson(res, 201, {
          ok: true,
          tenant,
          token,
          tier: "free",
          limits: { maxWorkflows: FREE_TENANT_MAX_WORKFLOWS },
        });
        return;
      }

      if (req.method === "POST" && path === "/v1/secrets") {
        const tenant = authenticate(req);
        if (!tenant) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const raw = await readBody(req, 16_384);
        const body = JSON.parse(raw || "{}") as { workflowId?: string; key?: string; value?: string };
        const wfId = String(body.workflowId ?? "").trim();
        const key = String(body.key ?? "").trim();
        const value = String(body.value ?? "");
        if (!wfId || !key || !value) {
          sendJson(res, 400, { error: "workflowId, key, and value are required" });
          return;
        }
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) {
          sendJson(res, 400, { error: "Invalid secret key format" });
          return;
        }
        if (Buffer.byteLength(value, "utf-8") > 8_192) {
          throw new BodyLimitError(8_192);
        }
        try { validateWorkflowId(wfId); } catch { sendJson(res, 400, { error: "Invalid workflow ID" }); return; }
        runtimeStore.setSecret(`${tenant}:${wfId}`, key, value);
        sendJson(res, 200, { ok: true, tenant, workflowId: wfId, key });
        return;
      }

      if (req.method === "POST" && path === "/v1/auth/register") {
        const requiredSecret = process.env.SLINGRUN_CLOUD_SIGNUP_SECRET;
        if (!localDevelopment && !requiredSecret) {
          sendJson(res, 403, {
            error: "Open registration is disabled on non-loopback hosts. Set SLINGRUN_CLOUD_SIGNUP_SECRET.",
          });
          return;
        }
        if (requiredSecret && req.headers["x-signup-secret"] !== requiredSecret) {
          sendJson(res, 403, { error: "Invalid signup secret" });
          return;
        }
        const raw = await readBody(req, 16_384);
        const parsed = JSON.parse(raw || "{}") as { tenant?: string };
        const tenant = String(parsed.tenant ?? "").trim().toLowerCase();
        if (!TENANT_PATTERN.test(tenant)) {
          sendJson(res, 400, {
            error: "Invalid tenant slug. Use 2-32 lowercase letters, digits, or hyphens.",
          });
          return;
        }
        const existing = db.prepare("SELECT tenant FROM tenants WHERE tenant = ?").get(tenant);
        if (existing) {
          sendJson(res, 409, { error: `Tenant "${tenant}" already exists` });
          return;
        }
        const token = `sr_live_${randomBytes(24).toString("hex")}`;
        db.prepare("INSERT INTO tenants (tenant, token_hash, created_at) VALUES (?, ?, ?)").run(
          tenant,
          hashToken(token),
          new Date().toISOString(),
        );
        sendJson(res, 201, { ok: true, tenant, token });
        return;
      }

      if (req.method === "GET" && path === "/v1/workflows") {
        const tenant = authenticate(req);
        if (!tenant) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const workflows = listTenantWorkflows(tenant).map(({ filePath: _fp, ...pub }) => ({
          ...pub,
          nextRunAt: !pub.paused && pub.trigger.cron ? nextCronRun(pub.trigger.cron) : null,
          webhookUrl: `${effectiveBase}/t/${tenant}/run/${pub.id}`,
          mcpUrl: `${effectiveBase}/t/${tenant}/mcp`,
        }));
        sendJson(res, 200, { ok: true, tenant, workflows });
        return;
      }

      const configMatch = path.match(/^\/v1\/workflows\/([a-z0-9_-]+)\/config$/);
      if (configMatch && req.method === "PATCH") {
        const tenant = authenticate(req);
        if (!tenant) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const wfId = configMatch[1];
        const existing = getTenantWorkflow(tenant, wfId);
        if (!existing) {
          sendJson(res, 404, { error: `Workflow "${wfId}" not found for tenant "${tenant}"` });
          return;
        }
        const raw = await readBody(req, 32_768);
        const body = JSON.parse(raw || "{}") as {
          input?: Record<string, unknown>;
          cron?: string | null;
          alertWebhookUrl?: string | null;
        };

        let nextInput = existing.trigger.defaultInput;
        if (body.input !== undefined) {
          if (!body.input || typeof body.input !== "object" || Array.isArray(body.input)) {
            sendJson(res, 400, { error: "input must be a JSON object" });
            return;
          }
          const errMsg = validateInputAgainstSchema(
            (existing.inputSchema ?? {}) as Record<string, unknown>,
            body.input,
          );
          if (errMsg) {
            sendJson(res, 400, { error: errMsg });
            return;
          }
          nextInput = body.input;
        }

        let nextCron = existing.trigger.cron;
        if (body.cron !== undefined) {
          if (body.cron === null || body.cron === "") {
            nextCron = undefined;
          } else {
            try {
              validateCron(body.cron);
              nextCron = body.cron.trim();
            } catch (err) {
              sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid cron schedule" });
              return;
            }
          }
        }

        if (typeof body.alertWebhookUrl === "string" && body.alertWebhookUrl.trim().length > 0) {
          const hook = body.alertWebhookUrl.trim();
          try {
            assertSafeHttpUrl(hook);
          } catch (err) {
            sendJson(res, 400, { error: `Invalid alert webhook URL: ${err instanceof Error ? err.message : String(err)}` });
            return;
          }
          const isDiscord = hook.includes("discord.com/api/webhooks/");
          runtimeStore.setSecret(`${tenant}:${wfId}`, isDiscord ? "DISCORD_WEBHOOK_URL" : "SLACK_WEBHOOK_URL", hook);
        }

        const { paused: _paused, ...metaWithoutPaused } = existing;
        const updatedMeta: WorkflowMetadata = {
          ...metaWithoutPaused,
          trigger: {
            ...existing.trigger,
            cron: nextCron,
            defaultInput: nextInput,
          },
        };
        db.prepare("UPDATE deployments SET metadata_json = ?, updated_at = ? WHERE tenant = ? AND workflow_id = ?").run(
          JSON.stringify(updatedMeta),
          new Date().toISOString(),
          tenant,
          wfId,
        );
        cron.updateWorkflows(listAllScheduledWorkflows());
        sendJson(res, 200, {
          ok: true,
          tenant,
          workflowId: wfId,
          cron: nextCron ?? null,
          nextRunAt: !existing.paused && nextCron ? nextCronRun(nextCron) : null,
          defaultInput: nextInput ?? {},
        });
        return;
      }

      if (req.method === "GET" && path === "/v1/runs") {
        const tenant = authenticate(req);
        if (!tenant) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const limit = Math.min(Math.max(Number.parseInt(url.searchParams.get("limit") ?? "20", 10) || 20, 1), 100);
        const prefix = `${tenant}:`;
        const runs = runtimeStore
          .listRuns({ workflowIdPrefix: prefix, limit })
          .map((r) => ({ ...r, workflowId: r.workflowId.slice(prefix.length) }));
        sendJson(res, 200, { ok: true, tenant, runs });
        return;
      }

      const pauseMatch = path.match(/^\/v1\/workflows\/([a-z0-9_-]+)\/(pause|resume)$/);
      if (pauseMatch && req.method === "POST") {
        const tenant = authenticate(req);
        if (!tenant) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const [, wfId, action] = pauseMatch;
        const existing = getTenantWorkflow(tenant, wfId);
        if (!existing) {
          sendJson(res, 404, { error: `Workflow "${wfId}" not found for tenant "${tenant}"` });
          return;
        }
        const paused = action === "pause" ? 1 : 0;
        db.prepare("UPDATE deployments SET paused = ? WHERE tenant = ? AND workflow_id = ?").run(paused, tenant, wfId);
        cron.updateWorkflows(listAllScheduledWorkflows());
        sendJson(res, 200, { ok: true, tenant, workflowId: wfId, paused: Boolean(paused) });
        return;
      }

      if (req.method === "POST" && path === "/v1/shares") {
        const tenant = authenticate(req);
        if (!tenant) {
          sendJson(res, 401, { error: "Unauthorized. Run `slingrun login` first." });
          return;
        }
        if (!checkRateLimit(req, `hook:share-create:${tenant}`, 10, 60 * 60_000)) {
          sendJson(res, 429, { error: "Share creation rate limit reached. Try again later." });
          return;
        }
        const shareCount = (
          db.prepare("SELECT COUNT(*) as c FROM shares WHERE owner_tenant = ? AND revoked = 0").get(tenant) as { c: number }
        ).c;
        if (shareCount >= 20) {
          sendJson(res, 403, { error: "Active share link limit reached (20 per account). Revoke an old share link first." });
          return;
        }
        const raw = await readBody(req, MAX_SOURCE_BYTES + 32_768);
        const body = JSON.parse(raw || "{}") as { source?: string; title?: string; sampleOutput?: unknown };
        if (typeof body.source !== "string" || body.source.trim().length === 0) {
          sendJson(res, 400, { error: "Missing workflow TypeScript source" });
          return;
        }
        if (Buffer.byteLength(body.source, "utf-8") > MAX_SOURCE_BYTES) {
          throw new BodyLimitError(MAX_SOURCE_BYTES);
        }

        const tenantDir = join(tenantsDir, tenant);
        mkdirSync(tenantDir, { recursive: true });
        const stagingPath = join(tenantDir, `_share_${randomBytes(6).toString("hex")}.ts`);
        writeFileSync(stagingPath, body.source, "utf-8");

        let meta: WorkflowMetadata;
        try {
          meta = await inspectWorkflowFile(stagingPath, pool, tenant);
          validateWorkflowId(meta.id);
          if (!meta.trigger || typeof meta.trigger !== "object" || typeof meta.description !== "string" ||
              typeof meta.timeoutMs !== "number" || !Number.isFinite(meta.timeoutMs)) throw Error("Invalid workflow metadata");
          if (meta.trigger.cron) validateCron(meta.trigger.cron);
        } catch (err) {
          if (err instanceof BusyError) throw err;
          sendJson(res, 422, {
            error: `Workflow validation failed: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        } finally {
          rmSync(stagingPath, { force: true });
        }

        const shareId = randomBytes(6).toString("hex");
        const title = String(body.title ?? meta.id).trim().slice(0, 120) || meta.id;
        let sampleJson: string | null = null;
        if (body.sampleOutput !== undefined) {
          const serialized = JSON.stringify(body.sampleOutput);
          if (Buffer.byteLength(serialized, "utf-8") <= 32_768) {
            sampleJson = serialized;
          }
        }
        const sanitizedMeta: WorkflowMetadata = { ...meta, filePath: "" };
        db.prepare(
          `INSERT INTO shares (id, owner_tenant, workflow_id, title, description, source, metadata_json, sample_output_json, created_at, revoked)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        ).run(
          shareId,
          tenant,
          meta.id,
          title,
          meta.description,
          body.source,
          JSON.stringify(sanitizedMeta),
          sampleJson,
          new Date().toISOString(),
        );
        const shareUrl = `${effectiveBase}/s/${shareId}`;
        sendJson(res, 201, {
          ok: true,
          shareId,
          workflowId: meta.id,
          title,
          shareUrl,
          markdownLink: `[Configure & run ${title} on Slingrun](${shareUrl})`,
        });
        return;
      }

      const shareRevokeMatch = path.match(/^\/v1\/shares\/([a-z0-9_-]{6,32})$/i);
      if (shareRevokeMatch && req.method === "DELETE") {
        const tenant = authenticate(req);
        if (!tenant) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const shareId = shareRevokeMatch[1];
        const result = db
          .prepare("UPDATE shares SET revoked = 1 WHERE id = ? AND owner_tenant = ?")
          .run(shareId, tenant);
        if (!result.changes) {
          sendJson(res, 404, { error: "Share link not found" });
          return;
        }
        sendJson(res, 200, { ok: true, shareId, revoked: true });
        return;
      }

      const sharePreviewMatch = path.match(/^\/v1\/shares\/([a-z0-9_-]{6,32})\/preview$/i);
      if (sharePreviewMatch && req.method === "POST") {
        if (!isSameOriginForCookie(req) || !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
          sendJson(res, 403, { error: "Same-origin application/json request required." });
          return;
        }
        if (!checkRateLimit(req, "share-preview", 10) || !checkRateLimit(req, "hook:preview-total", 60)) {
          res.setHeader("retry-after", "60");
          sendJson(res, 429, { error: "Preview rate limit reached. Try again in a minute." });
          return;
        }
        const shareId = sharePreviewMatch[1];
        const share = getShareById(shareId);
        if (!share || share.revoked) {
          sendJson(res, 404, { error: "Shared automation not found or no longer available." });
          return;
        }
        const raw = await readBody(req, 16_384);
        const body = JSON.parse(raw || "{}") as { input?: Record<string, unknown> };
        const previewInput = body.input && typeof body.input === "object" && !Array.isArray(body.input)
          ? body.input
          : ((share.metadata.trigger.defaultInput ?? {}) as Record<string, unknown>);
        const inputErr = validateInputAgainstSchema(
          (share.metadata.inputSchema ?? {}) as Record<string, unknown>,
          previewInput,
        );
        if (inputErr) {
          sendJson(res, 400, { error: inputErr });
          return;
        }
        const previewDir = join(tenantsDir, "_preview");
        mkdirSync(previewDir, { recursive: true });
        const previewPath = join(previewDir, `${shareId}_${randomBytes(6).toString("hex")}.ts`);
        writeFileSync(previewPath, share.source, "utf-8");
        try {
          const record = await executeWorkflowFile({
            filePath: previewPath,
            pool,
            workflowId: `preview:${share.workflowId}`,
            input: previewInput,
            dryRun: true,
            trigger: "webhook",
            timeoutMs: 6_000,
          });
          sendJson(res, record.status === "ok" ? 200 : 422, {
            ok: record.status === "ok",
            dryRun: true,
            durationMs: record.durationMs,
            llmTokensUsed: 0,
            output: record.output,
            error: record.error,
          });
        } finally {
          rmSync(previewPath, { force: true });
        }
        return;
      }

      const shareActivateMatch = path.match(/^\/v1\/shares\/([a-z0-9_-]{6,32})\/activate$/i);
      if (shareActivateMatch && req.method === "POST") {
        const tenant = authenticate(req);
        if (!tenant) {
          sendJson(res, 401, { error: "Sign in required to activate your copy." });
          return;
        }
        if (!checkRateLimit(req, "hook:activate:" + tenant, 20)) {
          res.setHeader("retry-after", "60");
          return sendJson(res, 429, { error: "Activation limit reached. Retry in a minute." });
        }
        const shareId = shareActivateMatch[1];
        const share = getShareById(shareId);
        if (!share || share.revoked) {
          sendJson(res, 404, { error: "Shared automation not found or no longer available." });
          return;
        }
        const raw = await readBody(req, 32_768);
        const body = JSON.parse(raw || "{}") as {
          input?: Record<string, unknown>;
          cron?: string | null;
          alertWebhookUrl?: string | null;
          idempotencyKey?: string;
        };

        const idemKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim().slice(0, 128) : "";
        const scopedIdemKey = idemKey ? `${tenant}:${shareId}:${idemKey}` : "";
        if (scopedIdemKey) {
          const prior = db
            .prepare("SELECT workflow_id FROM share_activations WHERE idempotency_key = ? AND tenant = ? AND share_id = ?")
            .get(scopedIdemKey, tenant, shareId) as { workflow_id: string } | undefined;
          if (prior && getTenantWorkflow(tenant, prior.workflow_id)) {
            sendJson(res, 200, {
              ok: true,
              idempotentReplay: true,
              tenant,
              workflowId: prior.workflow_id,
              webhookUrl: `${effectiveBase}/t/${tenant}/run/${prior.workflow_id}`,
              mcpUrl: `${effectiveBase}/t/${tenant}/mcp`,
              dashboardUrl: `${effectiveBase}/app`,
            });
            return;
          }
        }

        const recipientInput = body.input && typeof body.input === "object" && !Array.isArray(body.input)
          ? body.input
          : ((share.metadata.trigger.defaultInput ?? {}) as Record<string, unknown>);
        const inputErr = validateInputAgainstSchema(
          (share.metadata.inputSchema ?? {}) as Record<string, unknown>,
          recipientInput,
        );
        if (inputErr) {
          sendJson(res, 400, { error: inputErr });
          return;
        }

        let chosenCron: string | undefined = share.metadata.trigger.cron;
        if (body.cron !== undefined) {
          if (body.cron === null || body.cron === "") {
            chosenCron = undefined;
          } else {
            try {
              validateCron(body.cron);
              chosenCron = body.cron.trim();
            } catch (err) {
              sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid schedule" });
              return;
            }
          }
        }

        let alertWebhook: string | null = null;
        if (typeof body.alertWebhookUrl === "string" && body.alertWebhookUrl.trim().length > 0) {
          try {
            assertSafeHttpUrl(body.alertWebhookUrl.trim());
            alertWebhook = body.alertWebhookUrl.trim();
          } catch (err) {
            sendJson(res, 400, { error: `Invalid alert webhook URL: ${err instanceof Error ? err.message : String(err)}` });
            return;
          }
        }

        const currentWorkflows = listTenantWorkflows(tenant);
        if (currentWorkflows.length >= FREE_TENANT_MAX_WORKFLOWS) {
          sendJson(res, 403, {
            error: `Free tier limit reached (${FREE_TENANT_MAX_WORKFLOWS} workflows). Delete an existing automation in /app to free a slot.`,
          });
          return;
        }

        const existingIds = new Set(currentWorkflows.map((w) => w.id));
        let wfId = share.workflowId;
        if (existingIds.has(wfId)) {
          wfId = `${share.workflowId.slice(0, 40)}-${randomBytes(3).toString("hex")}`;
        }

        const tenantDir = join(tenantsDir, tenant);
        mkdirSync(tenantDir, { recursive: true });
        const finalPath = join(tenantDir, `${wfId}.ts`);
        writeFileSync(finalPath, share.source, "utf-8");

        const recipientMeta: WorkflowMetadata = {
          ...share.metadata,
          id: wfId,
          filePath: finalPath,
          trigger: {
            ...share.metadata.trigger,
            cron: chosenCron,
            defaultInput: recipientInput,
          },
        };

        db.prepare(
          `INSERT INTO deployments (tenant, workflow_id, file_path, metadata_json, updated_at, paused)
           VALUES (?, ?, ?, ?, ?, 0)`,
        ).run(tenant, wfId, finalPath, JSON.stringify(recipientMeta), new Date().toISOString());

        if (alertWebhook) {
          const isDiscord = alertWebhook.includes("discord.com/api/webhooks/");
          runtimeStore.setSecret(`${tenant}:${wfId}`, isDiscord ? "DISCORD_WEBHOOK_URL" : "SLACK_WEBHOOK_URL", alertWebhook);
        }

        // Keyless API clients still create attributable copies. Only caller keys can replay.
        db.prepare(
          "INSERT OR REPLACE INTO share_activations (idempotency_key, tenant, share_id, workflow_id, created_at) VALUES (?, ?, ?, ?, ?)",
        ).run(scopedIdemKey || randomBytes(16).toString("hex"), tenant, shareId, wfId, new Date().toISOString());

        cron.updateWorkflows(listAllScheduledWorkflows());

        sendJson(res, 201, {
          ok: true,
          tenant,
          workflowId: wfId,
          cron: chosenCron ?? null,
          webhookUrl: `${effectiveBase}/t/${tenant}/run/${wfId}`,
          mcpUrl: `${effectiveBase}/t/${tenant}/mcp`,
          dashboardUrl: `${effectiveBase}/app`,
        });
        return;
      }

      if (req.method === "DELETE" && path.startsWith("/v1/workflows/")) {
        const tenant = authenticate(req);
        if (!tenant) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const wfId = decodeURIComponent(path.slice("/v1/workflows/".length));
        try {
          validateWorkflowId(wfId);
        } catch {
          sendJson(res, 400, { error: "Invalid workflow ID" });
          return;
        }
        const existing = getTenantWorkflow(tenant, wfId);
        if (!existing) {
          sendJson(res, 404, { error: `Workflow "${wfId}" not found for tenant "${tenant}"` });
          return;
        }
        db.prepare("DELETE FROM deployments WHERE tenant = ? AND workflow_id = ?").run(tenant, wfId);
        db.prepare("DELETE FROM webhook_keys WHERE tenant = ? AND workflow_id = ?").run(tenant, wfId);
        db.prepare("DELETE FROM share_activations WHERE tenant = ? AND workflow_id = ?").run(tenant, wfId);
        runtimeStore.purgeWorkflowData(`${tenant}:${wfId}`);
        rmSync(existing.filePath, { force: true });
        cron.updateWorkflows(listAllScheduledWorkflows());
        sendJson(res, 200, { ok: true, tenant, deleted: wfId });
        return;
      }

      if (req.method === "POST" && path === "/v1/deploy") {
        const tenant = authenticate(req);
        if (!tenant) {
          sendJson(res, 401, { error: "Unauthorized. Run `slingrun login` first." });
          return;
        }
        if (!checkRateLimit(req, "hook:deploy:" + tenant, 30)) {
          res.setHeader("retry-after", "60");
          return sendJson(res, 429, { error: "Deployment limit reached. Retry in a minute." });
        }
        const raw = await readBody(req, MAX_SOURCE_BYTES + 16_384);
        const body = JSON.parse(raw || "{}") as { source?: string };
        if (typeof body.source !== "string" || body.source.trim().length === 0) {
          sendJson(res, 400, { error: "Missing workflow TypeScript source" });
          return;
        }
        if (Buffer.byteLength(body.source, "utf-8") > MAX_SOURCE_BYTES) {
          throw new BodyLimitError(MAX_SOURCE_BYTES);
        }

        const tenantDir = join(tenantsDir, tenant);
        mkdirSync(tenantDir, { recursive: true });
        const stagingPath = join(tenantDir, `_staging_${randomBytes(6).toString("hex")}.ts`);
        writeFileSync(stagingPath, body.source, "utf-8");

        let meta: WorkflowMetadata;
        try {
          meta = await inspectWorkflowFile(stagingPath, pool, tenant);
          validateWorkflowId(meta.id);
          if (!meta.trigger || typeof meta.trigger !== "object" || typeof meta.description !== "string" ||
              typeof meta.timeoutMs !== "number" || !Number.isFinite(meta.timeoutMs)) throw Error("Invalid workflow metadata");
          if (meta.trigger.cron) validateCron(meta.trigger.cron);
        } catch (err) {
          if (err instanceof BusyError) throw err;
          sendJson(res, 422, {
            error: `Workflow validation failed: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        } finally {
          rmSync(stagingPath, { force: true });
        }

        const existingWorkflow = getTenantWorkflow(tenant, meta.id);
        if (existingWorkflow && req.headers["if-none-match"] === "*") {
          return sendJson(res, 412, { error: "This workflow already exists. Refresh to see your existing schedule." });
        }
        if (!existingWorkflow) {
          const currentCount = listTenantWorkflows(tenant).length;
          if (currentCount >= FREE_TENANT_MAX_WORKFLOWS) {
            sendJson(res, 403, {
              error: `Free tier limit reached (${FREE_TENANT_MAX_WORKFLOWS} workflows per tenant). Update an existing workflow with the same id or remove one via "slingrun rm <id>".`,
            });
            return;
          }
        }

        const finalPath = join(tenantDir, `${meta.id}.ts`);
        writeFileSync(finalPath, body.source, "utf-8");
        const storedMeta: WorkflowMetadata = { ...meta, filePath: finalPath };

        db.prepare(
          `INSERT INTO deployments (tenant, workflow_id, file_path, metadata_json, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(tenant, workflow_id)
           DO UPDATE SET file_path = excluded.file_path, metadata_json = excluded.metadata_json, updated_at = excluded.updated_at`,
        ).run(tenant, meta.id, finalPath, JSON.stringify(storedMeta), new Date().toISOString());

        cron.updateWorkflows(listAllScheduledWorkflows());

        sendJson(res, 200, {
          ok: true,
          tenant,
          id: meta.id,
          description: meta.description,
          webhookUrl: `${effectiveBase}/t/${tenant}/run/${meta.id}`,
          mcpUrl: `${effectiveBase}/t/${tenant}/mcp`,
          cron: meta.trigger.cron ?? null,
          nextRunAt: meta.trigger.cron ? nextCronRun(meta.trigger.cron) : null,
        });
        return;
      }

      // Per-tenant Remote MCP endpoint: POST /t/:tenant/mcp
      const mcpMatch = path.match(/^\/t\/([a-z0-9-]+)\/mcp$/);
      if (mcpMatch) {
        if (req.method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const tenant = authenticate(req);
        if (!tenant || tenant !== mcpMatch[1]) {
          sendJson(res, 401, { error: "Unauthorized for this tenant MCP endpoint" });
          return;
        }
        const raw = await readBody(req);
        let rpcBody: unknown;
        try {
          rpcBody = raw.trim() ? JSON.parse(raw) : null;
        } catch {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: invalid JSON" },
          });
          return;
        }

        const wfs = listTenantWorkflows(tenant);
        const byId = new Map(wfs.map((wf) => [wf.id, wf]));
        const { status, payload } = await handleMcpMessage(rpcBody, byId, runtimeStore, {
          pool,
          stateNamespacePrefix: tenant,
        });
        if (payload === null) {
          res.writeHead(status);
          res.end();
        } else {
          sendJson(res, status, payload);
        }
        return;
      }

      if (path === "/v1/webhook-key" && (req.method === "POST" || req.method === "DELETE")) {
        const tenant = authenticate(req);
        if (!tenant) return sendJson(res, 401, { error: "Unauthorized" });
        const id = url.searchParams.get("workflowId") ?? "";
        if (!getTenantWorkflow(tenant, id)) return sendJson(res, 404, { error: "Unknown workflow" });
        res.setHeader("cache-control", "no-store");
        if (req.method === "DELETE") {
          db.prepare("DELETE FROM webhook_keys WHERE tenant=? AND workflow_id=?").run(tenant, id);
          return sendJson(res, 200, { ok: true });
        }
        const secret = randomBytes(32).toString("hex");
        db.prepare("INSERT OR REPLACE INTO webhook_keys VALUES (?,?,?)").run(tenant, id, secret);
        return sendJson(res, 200, { secret });
      }

      // Per-tenant Webhook endpoint: POST /t/:tenant/run/:id
      const runMatch = path.match(/^\/t\/([a-z0-9-]+)\/run\/([a-z0-9_-]+)$/);
      if (runMatch && req.method === "POST") {
        const [, tenant, workflowId] = runMatch;
        const owner = authenticate(req) === tenant;
        const signature = String(req.headers["x-slingrun-signature"] ?? "");
        const timestamp = String(req.headers["x-slingrun-timestamp"] ?? "");
        const nonce = String(req.headers["x-slingrun-nonce"] ?? "");
        const now = Math.floor(Date.now() / 1000);
        if (!owner && (req.headers.authorization !== undefined || !/^[a-f0-9]{64}$/.test(signature) ||
            !/^[0-9]{10}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > 300 ||
            !/^[a-zA-Z0-9_-]{16,80}$/.test(nonce))) {
          return sendJson(res, 401, { error: "Owner bearer token or signed webhook required" });
        }
        const raw = await readBody(req);
        if (!owner) {
          const key = db.prepare("SELECT secret FROM webhook_keys WHERE tenant=? AND workflow_id=?")
            .get(tenant, workflowId) as { secret: string } | undefined;
          const expected = createHmac("sha256", key?.secret ?? "").update([timestamp, nonce, "POST", req.url, raw].join("\n")).digest();
          if (!key || !timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
            return sendJson(res, 401, { error: "Invalid webhook signature" });
          }
          db.prepare("DELETE FROM webhook_receipts WHERE expires < ?").run(now);
          if (!db.prepare("INSERT OR IGNORE INTO webhook_receipts VALUES (?,?)").run(signature, Number(timestamp) + 300).changes) {
            return sendJson(res, 409, { error: "Webhook already received" });
          }
        }
        if (!checkRateLimit(req, "hook:" + tenant + ":" + workflowId, 60)) {
          return sendJson(res, 429, { error: "Webhook rate limit exceeded" });
        }
        const wf = getTenantWorkflow(tenant, workflowId);
        if (!wf || wf.trigger.webhook === false) {
          sendJson(res, 404, { error: `Workflow "${workflowId}" not found for tenant "${tenant}"` });
          return;
        }
        let input: unknown;
        try {
          input = raw.trim() ? JSON.parse(raw) : (wf.trigger.defaultInput ?? {});
        } catch {
          sendJson(res, 400, { error: "Invalid JSON request body" });
          return;
        }
        const dryRun = url.searchParams.get("dryRun") === "true";
        const record = await executeWorkflowFile({
          filePath: wf.filePath,
          pool,
          workflowId: `${tenant}:${wf.id}`,
          input,
          dryRun,
          trigger: "webhook",
          timeoutMs: wf.timeoutMs,
          store: runtimeStore,
        });
        if (owner) {
          sendJson(res, record.status === "ok" ? 200 : 422, { ...record, workflowId: wf.id, tenant });
        } else {
          sendJson(res, record.status === "ok" ? 200 : 422, {
            id: record.id,
            tenant,
            workflowId: wf.id,
            status: record.status,
            durationMs: record.durationMs,
          });
        }
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${req.method} ${path}` });
    } catch (err) {
      if (err instanceof BodyLimitError) {
        if (!req.complete) {
          req.resume();
          await new Promise<void>((done) => {
            const t = setTimeout(done, 100);
            req.once("end", () => {
              clearTimeout(t);
              done();
            });
            req.once("error", () => {
              clearTimeout(t);
              done();
            });
          });
        }
        res.setHeader("connection", "close");
        sendJson(res, 413, { error: err.message, limitBytes: err.limit });
      } else if (err instanceof BusyError) {
        sendJson(res, 429, { error: err.message });
      } else if (err instanceof SyntaxError) {
        sendJson(res, 400, { error: "Invalid JSON request body" });
      } else {
        sendJson(res, 500, { error: "Internal service error" });
      }
    }
  });

  return new Promise((resolvePromise, rejectPromise) => {
    const port = options.port ?? 4200;
    const host = options.host ?? "127.0.0.1";
    server.on("error", rejectPromise);
    server.listen(port, host, () => {
      cron.start();
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      baseUrl = options.publicUrl ?? `http://${host}:${boundPort}`;
      resolvePromise({
        server,
        port: boundPort,
        url: baseUrl,
        async close() {
          cron.stop();
          await new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res())));
          runtimeStore.close();
          db.close();
        },
      });
    });
  });
}
