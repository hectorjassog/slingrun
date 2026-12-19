import { BusyError, WorkerPool } from "../runtime/isolation.ts";
import { VERSION } from "../version.ts";
import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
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
import { CronScheduler, validateCron } from "../server/cron.ts";
import { handleMcpMessage } from "../server/mcp.ts";
import { getSeoPageHtml, renderLlmsFullTxt, renderLlmsTxt, renderRobotsTxt, renderSitemapXml } from "./pages.ts";
import { PUBLIC_RECIPES, getPublicRecipe } from "./recipes.ts";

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

    CREATE TABLE IF NOT EXISTS waitlist (
      email TEXT PRIMARY KEY,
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

  function authenticate(req: IncomingMessage): string | null {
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

  function listTenantWorkflows(tenant: string): WorkflowMetadata[] {
    const rows = db
      .prepare("SELECT metadata_json FROM deployments WHERE tenant = ? ORDER BY workflow_id ASC")
      .all(tenant) as Array<{ metadata_json: string }>;
    return rows.map((r) => JSON.parse(r.metadata_json) as WorkflowMetadata);
  }

  function getTenantWorkflow(tenant: string, workflowId: string): WorkflowMetadata | null {
    const row = db
      .prepare("SELECT metadata_json FROM deployments WHERE tenant = ? AND workflow_id = ?")
      .get(tenant, workflowId) as { metadata_json: string } | undefined;
    return row ? (JSON.parse(row.metadata_json) as WorkflowMetadata) : null;
  }

  function listAllScheduledWorkflows(): WorkflowMetadata[] {
    const rows = db
      .prepare("SELECT tenant, metadata_json FROM deployments")
      .all() as Array<{ tenant: string; metadata_json: string }>;
    return rows.map((r) => {
      const meta = JSON.parse(r.metadata_json) as WorkflowMetadata;
      return { ...meta, id: `${r.tenant}:${meta.id}` };
    });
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

const OG_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="#09090b"/><rect x="44" y="44" width="1112" height="542" rx="14" fill="#0e0e11" stroke="#27272a" stroke-width="2"/><g transform="translate(94, 82) scale(0.18)"><polygon points="8,28 36,28 60,56 32,56" fill="#52525b"/><polygon points="54,28 210,28 256,82 100,82" fill="#f4f4f5"/><polygon points="0,114 156,114 202,168 46,168" fill="#4ade80"/></g><text x="154" y="110" fill="#f4f4f5" font-family="'Space Grotesk',Inter,system-ui,sans-serif" font-size="30" font-weight="700" letter-spacing="-1.2">slingrun</text><text x="96" y="245" fill="#f4f4f5" font-family="'Space Grotesk',Inter,system-ui,sans-serif" font-size="60" font-weight="700" letter-spacing="-1.8">Watch anything on the web.</text><text x="96" y="315" fill="#71717a" font-family="'Space Grotesk',Inter,system-ui,sans-serif" font-size="52" font-weight="700" letter-spacing="-1.4">Without cloud boilerplate or AI overkill.</text><rect x="96" y="382" width="1008" height="74" rx="8" fill="#131317" stroke="#34343e" stroke-width="2"/><text x="124" y="428" fill="#4ade80" font-family="'JetBrains Mono',ui-monospace,Menlo,monospace" font-size="24">$ npx slingrun watch https://example.com --selector title --every 1h --deploy</text><text x="96" y="528" fill="#a1a1aa" font-family="'JetBrains Mono',ui-monospace,Menlo,monospace" font-size="22">1 TypeScript file  ·  Webhook + Cron + KV State + Browser + Remote MCP  ·  0 AI tokens</text></svg>`;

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
          path.startsWith("/v1/workflows/") ||
          path.startsWith("/t/") ||
          path.startsWith("/v1/auth/"))
      ) {
        sendJson(res, 503, { error: "Tenant execution paused. Configure isolated workers before enabling hosting." });
        return;
      }
      const effectiveBase = baseUrl || `http://${req.headers.host ?? "127.0.0.1"}`;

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

      if (req.method === "POST" && path === "/v1/demo/watch") {
        if (!checkRateLimit(req, "demo-watch", 15)) {
          sendJson(res, 429, { error: "Rate limit exceeded. Try again in a minute." });
          return;
        }
        const raw = await readBody(req, 4_096);
        const body = JSON.parse(raw || "{}") as { url?: string; selector?: string };
        const targetUrl = String(body.url ?? "https://news.ycombinator.com").trim();
        const selector = String(body.selector ?? "title").trim();
        if (!targetUrl || !selector || targetUrl.length > 500 || selector.length > 120) {
          sendJson(res, 400, { error: "Provide a valid http(s) url and CSS selector." });
          return;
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
          const safeSel = /[^a-zA-Z0-9._#-]/.test(selector) ? JSON.stringify(selector) : selector;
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
              ? { command: `npx slingrun watch ${targetUrl} --selector ${safeSel} --every 1h --deploy` }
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
          webhookUrl: `${effectiveBase}/t/${tenant}/run/${pub.id}`,
          mcpUrl: `${effectiveBase}/t/${tenant}/mcp`,
        }));
        sendJson(res, 200, { ok: true, tenant, workflows });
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
