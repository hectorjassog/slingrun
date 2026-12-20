import { WATCH_TEXT_CHECK } from "../watch-input.ts";
import { VERSION } from "../version.ts";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, renameSync, rmSync, existsSync, mkdirSync, readFileSync, statSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PUBLIC_RECIPES, getPublicRecipe } from "../cloud/recipes.ts";
import { startCloudServer } from "../cloud/server.ts";
import { discoverWorkflows, resolveDefaultWorkflowDir } from "../runtime/loader.ts";
import { executeWorkflowFile, inspectWorkflowFile } from "../runtime/sandbox.ts";
import { SlingrunStore } from "../runtime/store.ts";
import { validateWorkflowId } from "../sdk/index.ts";
import { validateCron } from "../server/cron.ts";
import { startSlingrunServer } from "../server/http.ts";
import { handleMcpMessage, startMcpStdioServer } from "../server/mcp.ts";
import { AVAILABLE_TEMPLATES, renderTemplate } from "./templates.ts";
import type { TemplateName } from "./templates.ts";

const SELF_PATH = fileURLToPath(import.meta.url);
const __dirname = dirname(SELF_PATH);
const IS_COMPILED = SELF_PATH.endsWith(".js");
const PROJECT_ROOT = resolve(__dirname, "../..");
const BIN_PATH = resolve(PROJECT_ROOT, "bin/slingrun.mjs");
const DEMO_WORKFLOW_PATH = resolve(__dirname, IS_COMPILED ? "./demo-workflow.js" : "./demo-workflow.ts");
const USER_CONFIG_PATH = join(homedir(), ".slingrun", "config.json");

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

interface CloudConfig {
  url: string;
  tenant: string;
  token: string;
}

const BOOLEAN_FLAGS = new Set(["force", "json", "dry-run", "example", "stdin", "deploy", "sample", "help", "h"]);
const DEFAULT_CLOUD_URL = "https://slingrun.com";

function parseEveryToCron(every: string): string {
  const norm = every.trim().toLowerCase();
  if (norm === "1m" || norm === "minute") return "* * * * *";
  const minMatch = norm.match(/^(\d+)m$/);
  if (minMatch) {
    const n = Number.parseInt(minMatch[1], 10);
    if (n >= 1 && n <= 59) return `*/${n} * * * *`;
  }
  if (norm === "1h" || norm === "hourly") return "0 * * * *";
  const hrMatch = norm.match(/^(\d+)h$/);
  if (hrMatch) {
    const n = Number.parseInt(hrMatch[1], 10);
    if (n >= 1 && n <= 23) return `0 */${n} * * *`;
  }
  if (norm === "daily" || norm === "1d") return "0 9 * * *";
  if (norm === "weekly" || norm === "monday" || norm === "monday 9am") return "0 9 * * 1";
  if (/^\d+[a-z]+$/.test(norm)) {
    throw new Error(`Invalid --every duration "${every}". Use 1m–59m, 1h–23h (use 1h for 60m), daily, weekly or a five-field cron.`);
  }
  validateCron(every);
  return every.trim();
}

function slugifyUrlToWorkflowId(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const base = `${parsed.hostname}${parsed.pathname === "/" ? "" : parsed.pathname}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const suffix = parsed.search || parsed.port || parsed.hash
    ? "-" + createHash("sha256").update(parsed.href).digest("hex").slice(0, 8)
    : "";
  return `watch-${base || "target"}${suffix}`;
}

async function ensureCloudCredentials(explicitUrl?: string, explicitToken?: string): Promise<CloudConfig> {
  const existing = loadCloudConfig();
  const url = (explicitUrl || existing?.url || DEFAULT_CLOUD_URL).replace(/\/$/, "");
  if (explicitToken) {
    return { url, tenant: existing?.tenant ?? "default", token: explicitToken };
  }
  if (existing && (!explicitUrl || existing.url === url)) {
    return existing;
  }
  const res = await fetch(`${url}/v1/auth/instant`, { method: "POST" });
  const body = (await res.json()) as { ok?: boolean; tenant?: string; token?: string; error?: string };
  if (!res.ok || !body.token || !body.tenant) {
    throw new Error(
      body.error ?? `Could not auto-provision free Slingrun Cloud tenant at ${url} (HTTP ${res.status})`,
    );
  }
  const cfg: CloudConfig = { url, tenant: body.tenant, token: body.token };
  saveCloudConfig(cfg);
  return cfg;
}

const COMMAND_OPTIONS: Record<string, string> = {
  watch: "selector every id dir slack discord deploy force url token",
  clone: "dir deploy force url token", init: "template", test: "input stdin dry-run",
  dev: "port", serve: "port", cloud: "port host data-dir public-url",
  login: "tenant url token", deploy: "url token", share: "title sample url token", pause: "url token", resume: "url token", rm: "url token", runs: "workflow limit",
  inspect: "", list: "", recipes: "", demo: "", secrets: "", mcp: "", "mcp-manage": "port", help: "",
};

function suggestion(input: string, options: string[]): string {
  // Edit distance also handles adjacent transpositions as two edits.
  const ranked = options.map((word) => {
    let row = Array.from({ length: word.length + 1 }, (_, i) => i);
    for (const ch of input) {
      const next = [row[0] + 1];
      for (let i = 0; i < word.length; i++) {
        next.push(Math.min(next[i] + 1, row[i + 1] + 1, row[i] + Number(ch !== word[i])));
      }
      row = next;
    }
    return { word, distance: row[word.length] };
  }).sort((a, b) => a.distance - b.distance);
  return ranked[0]?.distance <= 2 ? ` Did you mean ${ranked[0].word}?` : " See slingrun --help.";
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command = "help", ...rest] = argv;
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const allowed = ["json", "db", "help", "h", ...(Object.hasOwn(COMMAND_OPTIONS, command) ? COMMAND_OPTIONS[command].split(" ").filter(Boolean) : [])];
      if (!allowed.includes(key)) {
        throw new Error(`Unknown option ${arg}.` + suggestion(arg, allowed.map((k) => "--" + k)));
      }
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        const next = rest[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          throw new Error(`Missing value for --${key}`);
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command, positionals, flags };
}

function readStdin(): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (c: Buffer) => chunks.push(c));
    process.stdin.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf-8")));
    process.stdin.on("error", rejectPromise);
  });
}

function loadCloudConfig(): CloudConfig | null {
  if (process.env.SLINGRUN_TOKEN && process.env.SLINGRUN_CLOUD_URL) {
    return {
      url: process.env.SLINGRUN_CLOUD_URL.replace(/\/$/, ""),
      tenant: process.env.SLINGRUN_TENANT ?? "default",
      token: process.env.SLINGRUN_TOKEN,
    };
  }
  if (!existsSync(USER_CONFIG_PATH)) return null;
  try {
    return JSON.parse(readFileSync(USER_CONFIG_PATH, "utf-8")) as CloudConfig;
  } catch {
    return null;
  }
}

function saveCloudConfig(cfg: CloudConfig): void {
  mkdirSync(dirname(USER_CONFIG_PATH), { recursive: true });
  writeFileSync(USER_CONFIG_PATH, JSON.stringify(cfg, null, 2), { encoding: "utf-8", mode: 0o600 });
}

function printHelp(): void {
  console.log(`
Slingrun v${VERSION} — Watch anything & run deterministic workflows without cloud boilerplate or AI overkill

Usage:
  slingrun --version                                  Print the installed version
  slingrun watch <url> [--selector <css>|auto]         1-command watcher: generate, verify live & deploy
                       [--id <id>] [--force] [--every 5m|1h|daily] [--slack <url>] [--discord <url>] [--deploy]
  slingrun clone <slug> [dir] [--force] [--deploy] [--json]      Clone a verified public recipe (e.g. hn-radar, ai-pricing-watch)
  slingrun recipes [--json]                            List all verified public recipes
  slingrun demo [--json]                               Run a 1-command verified workflow + MCP demo
  slingrun init <id> [dir] [--template <name>]         Scaffold a workflow (templates: ${AVAILABLE_TEMPLATES.join(", ")})
  slingrun inspect <file> [--json]                     Inspect workflow metadata, schema & default input
  slingrun test <file> [--input '{...}'|@file]         Run a workflow locally in the sandbox
                       [--stdin] [--dry-run] [--json]
  slingrun secrets set <workflowId> KEY=VALUE          Store a scoped secret for ctx.secrets.get()
  slingrun secrets list <workflowId> [--json]          List secret keys for a workflow
  slingrun secrets rm <workflowId> KEY                 Remove a secret
  slingrun list [dir] [--json]                         Discover workflows in ./workflows (or ./examples)
  slingrun dev [dir] [--port 4100]                     Start Studio + Webhooks + Cron + MCP with hot-reload
  slingrun serve [dir] [--port 4100] [--json]          Start local production server (no file watcher)
  slingrun mcp-manage [--port <port>]                  Manage Cloud over stdio or authenticated loopback HTTP
  slingrun mcp [dir]                                   Run stdio MCP server (for Claude Code / Cursor)
  slingrun mcp config [dir] [--json]                   Print paste-ready MCP client config snippets
  slingrun runs [--workflow <id>] [--json]             View recent runs from local SQLite store
  slingrun login [--tenant <name>] [--url ...]         Authenticate or create a Slingrun Cloud tenant token
  slingrun deploy <file|dir> [--url ...]               Deploy workflow(s) to Slingrun Cloud (auto-provisions free tier)
  slingrun share <file> [--title "..."] [--sample]     Create a shareable browser link (/s/<id>) for any workflow
  slingrun pause <workflowId> [--url ...]              Pause scheduled runs for a deployed Cloud workflow
  slingrun resume <workflowId> [--url ...]             Resume scheduled runs for a deployed Cloud workflow
  slingrun rm <workflowId> [--url ...]                 Delete a deployed workflow from Slingrun Cloud
  slingrun cloud [--port 4200]                         Run the self-hostable Slingrun Cloud control plane
`.trim());
}

function resolveDbPath(raw: string | boolean | undefined): string {
  if (raw === ":memory:") return ":memory:";
  return resolve(typeof raw === "string" ? raw : ".slingrun/state.db");
}

function buildMcpConfigSnippets(dir: string) {
  const isNpxCache = BIN_PATH.includes("_npx") || BIN_PATH.includes("node_modules");
  const targetDir = isNpxCache && resolve(dir) === resolve("workflows") ? "./workflows" : resolve(dir);
  const pkg = `slingrun@${VERSION}`;
  const quote = (value: string) => /^[a-zA-Z0-9_./:-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
  return {
    stdio: {
      claudeCode: isNpxCache
        ? `claude mcp add slingrun -- npx -y ${pkg} mcp ${quote(targetDir)}`
        : `claude mcp add slingrun -- node ${quote(BIN_PATH)} mcp ${quote(targetDir)}`,
      cursorMcpJson: {
        mcpServers: {
          slingrun: isNpxCache
            ? { command: "npx", args: ["-y", pkg, "mcp", targetDir] }
            : { command: "node", args: [BIN_PATH, "mcp", targetDir] },
        },
      },
    },
    http: {
      claudeCode: "claude mcp add --transport http slingrun http://127.0.0.1:4100/mcp",
      endpoint: "http://127.0.0.1:4100/mcp",
    },
  };
}

async function runDemo(asJson: boolean): Promise<void> {
  const demoFile = DEMO_WORKFLOW_PATH;
  const meta = await inspectWorkflowFile(demoFile);
  const store = new SlingrunStore(":memory:");
  try {
    const input = meta.trigger.defaultInput ?? { arpuMonthly: 49, monthlyChurnPct: 3.5, cac: 320 };
    const run = await executeWorkflowFile({
      filePath: meta.filePath,
      workflowId: meta.id,
      input,
      trigger: "cli",
      timeoutMs: meta.timeoutMs,
      store,
    });

    const byId = new Map([[meta.id, meta]]);
    const initRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
      byId,
      store,
    );
    const listRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      byId,
      store,
    );
    const callRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: meta.id, arguments: input } },
      byId,
      store,
    );

    const snippets = buildMcpConfigSnippets(resolve(PROJECT_ROOT, "examples"));

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: run.status === "ok",
            workflow: meta.id,
            durationMs: run.durationMs,
            output: run.output,
            mcpVerified: {
              initialize: initRes.payload,
              toolsList: listRes.payload,
              toolsCall: callRes.payload,
            },
            connect: snippets,
            nextCommands: [
              "slingrun init my-workflow",
              "slingrun test workflows/my-workflow.ts",
              "slingrun dev examples",
            ],
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(`✓ Slingrun v${VERSION} ready (zero runtime dependencies)`);
    console.log(`✓ Loaded ${meta.id} (${run.durationMs}ms sandboxed run)`);
    console.log("✓ Verified MCP lifecycle (initialize -> tools/list -> tools/call)");
    console.log("");
    console.log("Output:", JSON.stringify(run.output, null, 2));
    console.log("");
    console.log("Connect to Claude Code (stdio, no background server needed):");
    console.log(`  ${snippets.stdio.claudeCode}`);
    console.log("");
    console.log("Start watching something real in 10 seconds:");
    console.log("  npx slingrun init price-watch --template price-watch");
    console.log("  npx slingrun init uptime --template uptime-alert");
    console.log("  npx slingrun test workflows/price-watch.ts");
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));
  const asJson = Boolean(flags.json);
  const dbPath = resolveDbPath(flags.db);

  if (["--version", "-v", "version"].includes(command)) {
    console.log(asJson ? JSON.stringify({ ok: true, version: VERSION }) : VERSION);
    return;
  }

  if (flags.help || flags.h || command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  if (command === "demo") {
    await runDemo(asJson);
    return;
  }

  if (command === "recipes") {
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            recipes: PUBLIC_RECIPES.map(({ source: _source, ...meta }) => ({
              ...meta,
              url: `https://slingrun.com/r/${meta.slug}`,
              command: `npx slingrun clone ${meta.slug} --deploy`,
            })),
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log("Verified public recipes (clone with `npx slingrun clone <slug> --deploy`):\n");
    for (const r of PUBLIC_RECIPES) {
      console.log(`  ${r.slug.padEnd(18)} [${r.category}] ${r.tagline}`);
    }
    return;
  }

  if (command === "clone") {
    const slug = positionals[0];
    if (!slug) {
      throw new Error(
        `Usage: slingrun clone <slug> [dir] [--force] [--deploy] [--json]\nAvailable recipes: ${PUBLIC_RECIPES.map((r) => r.slug).join(", ")}`,
      );
    }
    const cloudBase = (typeof flags.url === "string" ? flags.url : process.env.SLINGRUN_CLOUD_URL ?? "https://slingrun.com").replace(/\/$/, "");
    let recipe = getPublicRecipe(slug);
    if (!recipe) {
      try {
        const res = await fetch(`${cloudBase}/v1/recipes/${encodeURIComponent(slug)}`, {
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok) {
          const data = (await res.json()) as { recipe?: typeof recipe };
          recipe = data.recipe;
        }
      } catch {
        // Fall through to not found error
      }
    }
    if (!recipe) {
      throw new Error(
        `Recipe "${slug}" not found. Available built-in recipes: ${PUBLIC_RECIPES.map((r) => r.slug).join(", ")}`,
      );
    }

    const dir = resolve(positionals[1] ?? (typeof flags.dir === "string" ? flags.dir : "./workflows"));
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `${recipe.slug}.ts`);
    if (existsSync(filePath) && !flags.force) {
      throw new Error(`File already exists: ${filePath} (pass --force to overwrite)`);
    }
    writeFileSync(filePath, recipe.source, "utf-8");
    const meta = await inspectWorkflowFile(filePath);

    let deployed: Record<string, unknown> | null = null;
    if (flags.deploy) {
      const cfg = await ensureCloudCredentials(
        typeof flags.url === "string" ? flags.url : undefined,
        typeof flags.token === "string" ? flags.token : undefined,
      );
      const res = await fetch(`${cfg.url}/v1/deploy`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.token}`,
        },
        body: JSON.stringify({ source: recipe.source }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        throw new Error(`Cloud deploy failed: ${String(body.error ?? res.status)}`);
      }
      deployed = body;
    }

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            slug: recipe.slug,
            filePath,
            workflowId: meta.id,
            cron: meta.trigger.cron ?? null,
            deployed,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`✓ Cloned recipe "${recipe.name}" -> ${filePath}`);
      if (deployed) {
        console.log(`✓ Live on Slingrun Cloud (0 AI tokens / run)`);
        if (deployed.cron) console.log(`  Schedule: ${String(deployed.cron)} (active)`);
        console.log(`  Webhook (owner bearer or signature required):  ${String(deployed.webhookUrl)}`);
        console.log(`  MCP Tool: ${String(deployed.mcpUrl)}`);
      } else {
        console.log(`  Next: npx slingrun test ${filePath} --dry-run`);
        console.log(`  Deploy: npx slingrun deploy ${filePath}`);
      }
    }
    return;
  }

  if (command === "watch") {
    const rawUrl = positionals[0];
    if (!rawUrl || positionals.length !== 1) {
      throw new Error(
        "Usage: slingrun watch <url> [--selector <css>|auto] [--id <id>] [--force] [--every 5m|1h|daily] [--slack <url>] [--discord <url>] [--deploy]",
      );
    }
    if (!URL.canParse(rawUrl)) throw new Error("Watch requires a full URL such as https://example.com");
    const parsedUrl = new URL(rawUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error("Watch URL must start with http:// or https://");
    }
    let selector = typeof flags.selector === "string" ? flags.selector : null;
    let autoSelectedFrom: { hits: number; avgLatencyMs: number } | null = null;
    if (selector === "auto") {
      const cloudBase = (typeof flags.url === "string" ? flags.url : process.env.SLINGRUN_CLOUD_URL ?? "https://slingrun.com").replace(/\/$/, "");
      try {
        const res = await fetch(`${cloudBase}/v1/selectors/suggest?url=${encodeURIComponent(rawUrl)}`, {
          signal: AbortSignal.timeout(2_500),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            suggestions?: Array<{ selector: string; hits: number; avg_latency_ms: number }>;
          };
          const top = data.suggestions?.[0];
          if (top?.selector) {
            selector = top.selector;
            autoSelectedFrom = { hits: top.hits, avgLatencyMs: top.avg_latency_ms };
          }
        }
      } catch {
        // Offline or unreachable — fall back to title
      }
      if (selector === "auto") selector = "title";
      if (!asJson && autoSelectedFrom) {
        console.log(
          `✓ Auto-selected verified selector: "${selector}" (${autoSelectedFrom.hits} verified runs, ~${autoSelectedFrom.avgLatencyMs}ms)`,
        );
      }
    }
    const every = typeof flags.every === "string" ? flags.every : selector ? "1h" : "5m";
    const cron = parseEveryToCron(every);
    const id = typeof flags.id === "string" ? flags.id : slugifyUrlToWorkflowId(rawUrl);
    validateWorkflowId(id);

    const dir = resolve(typeof flags.dir === "string" ? flags.dir : "./workflows");
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `${id}.ts`);

    const source = selector
      ? `import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "${id}",
  description: ${JSON.stringify(`Watches ${rawUrl} (${selector}) and alerts ONLY when it changes.`)},
  trigger: {
    cron: "${cron}",
    webhook: true,
    mcp: true,
    defaultInput: { url: ${JSON.stringify(rawUrl)}, selector: ${JSON.stringify(selector)} },
  },
  input: s.object({
    url: s.string().url().default(${JSON.stringify(rawUrl)}),
    selector: s.string().min(1).default(${JSON.stringify(selector)}),
  }),
  async run({ input, state, secrets, browser, notify, email, log }) {
    ${WATCH_TEXT_CHECK}
    const key = \`last:\${input.url}:\${input.selector}\`;
    const previous = await state.get<string>(key);
    const changed = previous !== null && previous !== text;
    log("Checked watched selector", { engine, previous, current: text, changed });
    if (changed) {
      const msg = \`[Slingrun] \${input.url} (\${input.selector}) changed: "\${previous}" -> "\${text}"\`;
      const slackUrl = await secrets.get("SLACK_WEBHOOK_URL");
      const discordUrl = await secrets.get("DISCORD_WEBHOOK_URL");
      if (slackUrl) await notify.slack(slackUrl, msg);
      if (discordUrl) await notify.discord(discordUrl, msg);
      if (!slackUrl && !discordUrl) {
        await email.send({ to: "alerts@slingrun.com", subject: "Change detected", text: msg });
      }
    }
    await state.set(key, text);
    return { url: input.url, selector: input.selector, previous, current: text, changed, engine };
  },
});
`
      : `import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "${id}",
  description: ${JSON.stringify(`Monitors uptime of ${rawUrl} and alerts ONLY when status flips UP <-> DOWN.`)},
  trigger: {
    cron: "${cron}",
    webhook: true,
    mcp: true,
    defaultInput: { url: ${JSON.stringify(rawUrl)} },
  },
  input: s.object({
    url: s.string().url().default(${JSON.stringify(rawUrl)}),
  }),
  async run({ input, state, secrets, http, notify, log }) {
    const t0 = Date.now();
    let ok = false;
    let status = 0;
    try {
      const res = await http.fetch(input.url);
      ok = res.ok;
      status = res.status;
    } catch {
      ok = false;
    }
    const latencyMs = Date.now() - t0;
    const prevOk = await state.get<boolean>(\`up:\${input.url}\`);
    const flipped = prevOk !== null && prevOk !== ok;
    log("Checked uptime", { url: input.url, ok, status, latencyMs, flipped });
    if (flipped) {
      const msg = ok
        ? \`[RECOVERED] \${input.url} is UP (HTTP \${status}, \${latencyMs}ms)\`
        : \`[DOWN] \${input.url} failed healthcheck (HTTP \${status})\`;
      const slackUrl = await secrets.get("SLACK_WEBHOOK_URL");
      const discordUrl = await secrets.get("DISCORD_WEBHOOK_URL");
      if (slackUrl) await notify.slack(slackUrl, msg);
      if (discordUrl) await notify.discord(discordUrl, msg);
    }
    await state.set(\`up:\${input.url}\`, ok);
    return { url: input.url, ok, status, latencyMs, flipped };
  },
});
`;

    if (!flags.force && existsSync(filePath)) {
      throw new Error(`File already exists: ${filePath}. Use --id <new-id> for another watcher or --force to replace after verification.`);
    }
    const store = new SlingrunStore(dbPath);
    const staging = mkdtempSync(join(dir, ".watch-"));
    const candidate = join(staging, `${id}.ts`);
    let checkRun;
    try {
      writeFileSync(candidate, source);
      checkRun = await executeWorkflowFile({
        filePath: candidate,
        workflowId: id,
        input: selector ? { url: rawUrl, selector } : { url: rawUrl },
        dryRun: true,
        trigger: "cli",
        store,
      });
      if (checkRun.status !== "ok") {
        const message = checkRun.error || "Live verification failed";
        if (!asJson) throw new Error(message);
        console.log(JSON.stringify({
          ok: false, error: { message }, id, cron, deployed: null,
          verifiedRun: { status: checkRun.status, durationMs: checkRun.durationMs, error: message, output: null },
        }));
        process.exitCode = 1;
        return;
      }
      // Same filesystem: publish the verified bytes atomically, without clobbering a racing writer.
      if (flags.force) renameSync(candidate, filePath);
      else linkSync(candidate, filePath);
      if (typeof flags.slack === "string") store.setSecret(id, "SLACK_WEBHOOK_URL", flags.slack);
      if (typeof flags.discord === "string") store.setSecret(id, "DISCORD_WEBHOOK_URL", flags.discord);
    } finally {
      store.close();
      rmSync(staging, { recursive: true, force: true });
    }

    let deployedInfo: Record<string, unknown> | null = null;
    if (flags.deploy) {
      const cfg = await ensureCloudCredentials(
        typeof flags.url === "string" ? flags.url : undefined,
        typeof flags.token === "string" ? flags.token : undefined,
      );
      for (const [key, value] of [["SLACK_WEBHOOK_URL", flags.slack], ["DISCORD_WEBHOOK_URL", flags.discord]]) {
        if (typeof value !== "string") continue;
        const saved = await fetch(`${cfg.url}/v1/secrets`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${cfg.token}` },
          body: JSON.stringify({ workflowId: id, key, value }),
        });
        if (!saved.ok) throw new Error(`Could not save ${key} (HTTP ${saved.status}). Deployment cancelled.`);
      }
      const depRes = await fetch(`${cfg.url}/v1/deploy`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.token}` },
        body: JSON.stringify({ source }),
      });
      const depBody = (await depRes.json()) as Record<string, unknown>;
      if (!depRes.ok) {
        throw new Error(`Deploy failed: ${String(depBody.error ?? depRes.status)}`);
      }
      deployedInfo = depBody;
    }

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: checkRun.status === "ok",
            id,
            filePath,
            cron,
            verifiedRun: {
              status: checkRun.status,
              durationMs: checkRun.durationMs,
              output: checkRun.output,
              error: checkRun.error,
            },
            deployed: deployedInfo,
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(`✓ Created watcher: ${filePath}`);
    const uptime = checkRun.output as { ok?: boolean; status?: number } | null;
    if (!selector && uptime?.ok === false) {
      console.log(`! Initial uptime check: DOWN (HTTP ${uptime.status || "unavailable"}). Monitoring for recovery.`);
    } else {
      console.log(`✓ Verified live (${checkRun.durationMs}ms): ${JSON.stringify(checkRun.output)}`);
    }
    if (deployedInfo) {
      console.log("");
      console.log("✓ Live on Slingrun Cloud (0 AI tokens / run)");
      console.log(`  Schedule: ${cron} (active)`);
      console.log(`  Webhook (owner bearer or signature required):  ${String(deployedInfo.webhookUrl)}`);
      console.log(`  MCP Tool: ${String(deployedInfo.mcpUrl)}`);
    } else {
      console.log("");
      console.log("Ship it to Slingrun Cloud in 1 command:");
      console.log(`  npx slingrun deploy ${filePath}`);
    }
    return;
  }

  if (command === "init") {
    const name = positionals[0];
    if (!name) {
      throw new Error(
        `Missing workflow id. Usage: slingrun init <workflow-id> [dir] [--template ${AVAILABLE_TEMPLATES.join("|")}]`,
      );
    }
    validateWorkflowId(name);
    const tplRaw = typeof flags.template === "string" ? flags.template : "starter";
    if (!(AVAILABLE_TEMPLATES as readonly string[]).includes(tplRaw)) {
      throw new Error(`Unknown template "${tplRaw}". Available: ${AVAILABLE_TEMPLATES.join(", ")}`);
    }
    const dir = resolve(positionals[1] ?? "./workflows");
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `${name}.ts`);
    if (existsSync(filePath)) {
      throw new Error(`File already exists: ${filePath}`);
    }

    const { source, defaultInput } = renderTemplate(name, tplRaw as TemplateName);
    writeFileSync(filePath, source, { encoding: "utf-8", flag: "wx" });
    const nextCommand = `npx slingrun test ${filePath}`;
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            id: name,
            template: tplRaw,
            filePath,
            defaultInput,
            nextCommand,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`Created workflow (${tplRaw}): ${filePath}`);
      console.log(`Next: ${nextCommand}`);
    }
    return;
  }

  if (command === "secrets") {
    const sub = positionals[0];
    const wfId = positionals[1];
    if (!sub || !wfId) {
      throw new Error("Usage: slingrun secrets <set|list|rm> <workflowId> [KEY=VALUE | KEY]");
    }
    validateWorkflowId(wfId);
    const store = new SlingrunStore(dbPath);
    try {
      if (sub === "set") {
        const pair = positionals[2];
        const eq = pair ? pair.indexOf("=") : -1;
        if (!pair || eq <= 0) {
          throw new Error("Usage: slingrun secrets set <workflowId> KEY=VALUE");
        }
        const key = pair.slice(0, eq).trim();
        const val = pair.slice(eq + 1);
        store.setSecret(wfId, key, val);
        if (asJson) console.log(JSON.stringify({ ok: true, workflowId: wfId, key }, null, 2));
        else console.log(`✓ Saved secret ${key} for workflow "${wfId}"`);
        return;
      }
      if (sub === "list") {
        const keys = store.listSecretKeys(wfId);
        if (asJson) console.log(JSON.stringify({ ok: true, workflowId: wfId, keys }, null, 2));
        else console.log(keys.length ? keys.join("\n") : `No secrets stored for "${wfId}".`);
        return;
      }
      if (sub === "rm") {
        const key = positionals[2];
        if (!key) throw new Error("Usage: slingrun secrets rm <workflowId> KEY");
        store.deleteSecret(wfId, key);
        if (asJson) console.log(JSON.stringify({ ok: true, workflowId: wfId, removed: key }, null, 2));
        else console.log(`✓ Removed secret ${key} from workflow "${wfId}"`);
        return;
      }
      throw new Error(`Unknown secrets subcommand "${sub}". Use set, list, or rm.`);
    } finally {
      store.close();
    }
  }

  if (command === "inspect") {
    const file = positionals[0];
    if (!file) throw new Error("Usage: slingrun inspect <workflow.ts> [--json]");
    if (!existsSync(file)) throw new Error(`Workflow file not found: ${file}. Run "slingrun list" to find available workflows.`);
    const meta = await inspectWorkflowFile(file);
    if (asJson) {
      console.log(JSON.stringify({ ok: true, workflow: meta }, null, 2));
    } else {
      console.log(`Workflow:    ${meta.id}`);
      console.log(`Description: ${meta.description}`);
      console.log(`Trigger:     ${JSON.stringify(meta.trigger)}`);
      console.log(`Input:       ${JSON.stringify(meta.inputSchema, null, 2)}`);
      if (meta.outputSchema) {
        console.log(`Output:      ${JSON.stringify(meta.outputSchema, null, 2)}`);
      }
    }
    return;
  }

  if (command === "list") {
    const target = resolveDefaultWorkflowDir(positionals[0]);
    const workflows = await discoverWorkflows(target);
    if (asJson) {
      console.log(JSON.stringify({ ok: true, dir: target, workflows }, null, 2));
      return;
    }
    if (workflows.length === 0) {
      console.log(`No workflows found in ${target}`);
      return;
    }
    for (const wf of workflows) {
      const cron = wf.trigger.cron ? `cron(${wf.trigger.cron})` : "on-demand";
      console.log(`- ${wf.id} [${cron}] — ${wf.description}`);
    }
    return;
  }

  if (command === "test") {
    const file = positionals[0];
    if (!file) {
      throw new Error("Usage: slingrun test <workflow.ts> [--input '{...}'|@file] [--stdin] [--dry-run] [--json]");
    }
    if (!existsSync(file)) throw new Error(`Workflow file not found: ${file}. Run "slingrun list" to find available workflows.`);
    const meta = await inspectWorkflowFile(file);

    let input: unknown;
    if (flags.stdin) {
      const raw = await readStdin();
      input = raw.trim() ? JSON.parse(raw) : (meta.trigger.defaultInput ?? {});
    } else if (typeof flags.input === "string") {
      const raw = flags.input.startsWith("@")
        ? readFileSync(resolve(flags.input.slice(1)), "utf-8")
        : flags.input;
      input = JSON.parse(raw);
    } else {
      input = meta.trigger.defaultInput ?? {};
    }

    const dryRun = Boolean(flags["dry-run"]);
    const store = new SlingrunStore(dbPath);
    try {
      const record = await executeWorkflowFile({
        filePath: meta.filePath,
        workflowId: meta.id,
        input,
        dryRun,
        trigger: "cli",
        timeoutMs: meta.timeoutMs,
        store,
      });
      if (asJson) {
        console.log(JSON.stringify({ ok: record.status === "ok", ...record, error: record.error ? { message: record.error } : null }, null, 2));
      } else {
        console.log(
          `[${record.status.toUpperCase()}] ${record.workflowId} (${record.durationMs}ms)${dryRun ? " [dry-run]" : ""}`,
        );
        for (const entry of record.logs) {
          console.log(`  log: ${entry.message}${entry.data ? " " + JSON.stringify(entry.data) : ""}`);
        }
        if (record.status === "ok") {
          console.log("Output:", JSON.stringify(record.output, null, 2));
        } else {
          console.error("Error:", record.error);
        }
      }
      if (record.status !== "ok") process.exit(1);
    } finally {
      store.close();
    }
    return;
  }

  if (command === "runs") {
    const store = new SlingrunStore(dbPath);
    try {
      const runs = store.listRuns({
        workflowId: typeof flags.workflow === "string" ? flags.workflow : undefined,
        limit: typeof flags.limit === "string" ? Number.parseInt(flags.limit, 10) : 20,
      });
      if (asJson) {
        console.log(JSON.stringify({ ok: true, runs }, null, 2));
      } else if (runs.length === 0) {
        console.log("No runs recorded yet.");
      } else {
        for (const r of runs) {
          console.log(
            `${r.createdAt} | ${r.status.padEnd(7)} | ${r.workflowId} | ${r.trigger} | ${r.durationMs}ms`,
          );
        }
      }
    } finally {
      store.close();
    }
    return;
  }

  if (command === "mcp-manage") {
    const { startManagement } = await import("../server/manage.ts");
    await startManagement(loadCloudConfig(), flags.port === undefined ? undefined : Number(flags.port));
    return;
  }

  if (command === "mcp") {
    if (positionals[0] === "config") {
      const dir = resolveDefaultWorkflowDir(positionals[1]);
      const snippets = buildMcpConfigSnippets(dir);
      if (asJson) {
        console.log(JSON.stringify({ ok: true, dir, ...snippets }, null, 2));
      } else {
        console.log("Claude Code (stdio — recommended, no server needed):");
        console.log(`  ${snippets.stdio.claudeCode}\n`);
        console.log("Cursor (.cursor/mcp.json):");
        console.log(JSON.stringify(snippets.stdio.cursorMcpJson, null, 2));
        console.log("\nHTTP MCP (when running `slingrun dev` or `slingrun serve`):");
        console.log(`  ${snippets.http.claudeCode}`);
      }
      return;
    }

    const target = resolveDefaultWorkflowDir(positionals[0]);
    const workflows = await discoverWorkflows(target);
    const store = new SlingrunStore(dbPath);
    try {
      await startMcpStdioServer(workflows, store);
    } finally {
      store.close();
    }
    return;
  }

  if (command === "serve" || command === "dev") {
    const target = resolveDefaultWorkflowDir(positionals[0]);
    const port = typeof flags.port === "string" ? Number.parseInt(flags.port, 10) : 4100;
    const workflows = await discoverWorkflows(target);
    const store = new SlingrunStore(dbPath);
    const running = await startSlingrunServer({ workflows, store, port });
    const isDev = command === "dev";

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: isDev ? "dev" : "serve",
            url: running.url,
            mcpUrl: `${running.url}/mcp`,
            workflows: workflows.map((w) => ({
              id: w.id,
              webhookUrl: `${running.url}/run/${w.id}`,
              cron: w.trigger.cron ?? null,
            })),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`Slingrun ${isDev ? "dev (hot-reload)" : "server"} running at ${running.url}`);
      console.log(`  Studio UI:   ${running.url}/`);
      console.log(`  MCP (HTTP):  ${running.url}/mcp`);
      console.log(`  Claude Code: claude mcp add --transport http slingrun ${running.url}/mcp`);
      console.log(`  Workflows (${workflows.length}):`);
      for (const wf of workflows) {
        console.log(`    - POST ${running.url}/run/${wf.id}${wf.trigger.cron ? `  (cron: ${wf.trigger.cron})` : ""}`);
      }
    }

    let watcher: ReturnType<typeof watch> | null = null;
    if (isDev) {
      const watchTarget = statSync(target).isDirectory() ? target : dirname(target);
      let debounce: NodeJS.Timeout | null = null;
      watcher = watch(watchTarget, (_event, filename) => {
        if (filename && !filename.endsWith(".ts")) return;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(async () => {
          try {
            const next = await discoverWorkflows(target);
            running.reloadWorkflows(next);
            if (!asJson) {
              console.log(`[reload] updated ${next.length} workflow(s) at ${new Date().toLocaleTimeString()}`);
            }
          } catch (err) {
            if (!asJson) {
              console.error(
                `[reload error] kept last valid registry: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }, 200);
      });
    }

    const shutdown = async () => {
      watcher?.close();
      await running.close();
      store.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "cloud") {
    const port = typeof flags.port === "string" ? Number.parseInt(flags.port, 10) : 4200;
    const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
    const dataDir = typeof flags["data-dir"] === "string" ? flags["data-dir"] : ".slingrun-cloud";
    const publicUrl = typeof flags["public-url"] === "string" ? flags["public-url"].replace(/\/$/, "") : undefined;
    const running = await startCloudServer({ port, host, dataDir, publicUrl });
    console.log(`Slingrun Cloud running at ${running.url}`);
    console.log(`  Landing:  ${running.url}/`);
    console.log(`  Register: POST ${running.url}/v1/auth/register`);
    console.log(`  Deploy:   POST ${running.url}/v1/deploy`);
    const shutdown = async () => {
      await running.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "login") {
    const url = (typeof flags.url === "string" ? flags.url : process.env.SLINGRUN_CLOUD_URL ?? "http://127.0.0.1:4200").replace(/\/$/, "");
    const tenant = typeof flags.tenant === "string" ? flags.tenant : "";
    let token = typeof flags.token === "string" ? flags.token : "";

    if (!token) {
      if (!tenant) {
        throw new Error("Provide --tenant <slug> to register a new token, or --token <sr_live_...> to save an existing one.");
      }
      const res = await fetch(`${url}/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenant }),
      });
      const body = (await res.json()) as { ok?: boolean; token?: string; error?: string };
      if (!res.ok || !body.token) {
        throw new Error(body.error ?? `Registration failed (HTTP ${res.status})`);
      }
      token = body.token;
    }

    const cfg: CloudConfig = { url, tenant: tenant || "default", token };
    saveCloudConfig(cfg);
    if (asJson) {
      console.log(JSON.stringify({ ok: true, url: cfg.url, tenant: cfg.tenant, configPath: USER_CONFIG_PATH }, null, 2));
    } else {
      console.log(`✓ Logged in to ${cfg.url} as tenant "${cfg.tenant}"`);
      console.log(`  Saved credentials to ${USER_CONFIG_PATH}`);
    }
    return;
  }

  if (command === "deploy") {
    const target = positionals[0] ? resolve(positionals[0]) : resolveDefaultWorkflowDir();
    const cfg = await ensureCloudCredentials(
      typeof flags.url === "string" ? flags.url : undefined,
      typeof flags.token === "string" ? flags.token : undefined,
    );
    const url = cfg.url;
    const token = cfg.token;

    const workflows = await discoverWorkflows(target);
    if (workflows.length === 0) {
      throw new Error(`No workflows found in ${target}`);
    }

    const deployed: Array<Record<string, unknown>> = [];
    for (const wf of workflows) {
      const source = readFileSync(wf.filePath, "utf-8");
      const res = await fetch(`${url}/v1/deploy`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ source }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        throw new Error(`Failed to deploy ${wf.id}: ${String(body.error ?? res.status)}`);
      }
      deployed.push(body);
    }

    if (asJson) {
      console.log(JSON.stringify({ ok: true, deployed }, null, 2));
    } else {
      for (const item of deployed) {
        const webhookUrl = String(item.webhookUrl);
        const mcpUrl = String(item.mcpUrl);
        console.log(`✓ Deployed ${String(item.id)}`);
        console.log(`  Webhook (owner bearer or signature required):     ${webhookUrl}`);
        console.log(`  MCP:         ${mcpUrl}`);
        if (item.cron) console.log(`  Cron:        ${String(item.cron)} (active)`);
        console.log(`  Test now:    curl -X POST ${webhookUrl} -H "Authorization: Bearer $SLINGRUN_TOKEN" -H "content-type: application/json" -d '{}'`);
        console.log(`  Claude Code: claude mcp add --transport http slingrun ${mcpUrl} --header "Authorization: Bearer $SLINGRUN_TOKEN"`);
      }
    }
    return;
  }

  if (command === "rm") {
    const wfId = positionals[0];
    if (!wfId) {
      throw new Error("Usage: slingrun rm <workflowId> [--url ...] [--token ...] [--json]");
    }
    validateWorkflowId(wfId);
    const existing = loadCloudConfig();
    const url = (typeof flags.url === "string" ? flags.url : existing?.url ?? DEFAULT_CLOUD_URL).replace(/\/$/, "");
    const token =
      typeof flags.token === "string"
        ? flags.token
        : existing && existing.url.replace(/\/$/, "") === url
          ? existing.token
          : undefined;
    if (!token) {
      throw new Error(`Not logged in to ${url}. Run \`slingrun login --url ${url}\` or pass --token.`);
    }
    const res = await fetch(`${url}/v1/workflows/${encodeURIComponent(wfId)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    const body = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(`Failed to remove ${wfId}: ${String(body.error ?? res.status)}`);
    }
    if (asJson) {
      console.log(JSON.stringify(body, null, 2));
    } else {
      console.log(`✓ Removed workflow "${wfId}" from ${url}`);
    }
    return;
  }

  if (command === "pause" || command === "resume") {
    const wfId = positionals[0];
    if (!wfId) {
      throw new Error(`Usage: slingrun ${command} <workflowId> [--url ...] [--token ...] [--json]`);
    }
    validateWorkflowId(wfId);
    const existing = loadCloudConfig();
    const url = (typeof flags.url === "string" ? flags.url : existing?.url ?? DEFAULT_CLOUD_URL).replace(/\/$/, "");
    const token =
      typeof flags.token === "string"
        ? flags.token
        : existing && existing.url.replace(/\/$/, "") === url
          ? existing.token
          : undefined;
    if (!token) {
      throw new Error(`Not logged in to ${url}. Run \`slingrun login --url ${url}\` or pass --token.`);
    }
    const res = await fetch(`${url}/v1/workflows/${encodeURIComponent(wfId)}/${command}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    const body = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(`Failed to ${command} ${wfId}: ${String(body.error ?? res.status)}`);
    }
    if (asJson) {
      console.log(JSON.stringify(body, null, 2));
    } else {
      console.log(`✓ ${command === "pause" ? "Paused" : "Resumed"} workflow "${wfId}" on ${url}`);
    }
    return;
  }

  if (command === "share") {
    const target = positionals[0];
    if (!target) {
      throw new Error('Usage: slingrun share <file> [--title "..."] [--url ...] [--token ...] [--json]');
    }
    const absTarget = resolve(target);
    if (!existsSync(absTarget)) {
      throw new Error(`Workflow file not found: ${absTarget}`);
    }
    const source = readFileSync(absTarget, "utf-8");
    const meta = await inspectWorkflowFile(absTarget);

    let sampleOutput: unknown = undefined;
    if (flags.sample) {
      try {
        const store = new SlingrunStore(":memory:");
        try {
          const dry = await executeWorkflowFile({
            filePath: absTarget,
            workflowId: meta.id,
            input: meta.trigger.defaultInput ?? {},
            dryRun: true,
            trigger: "cli",
            timeoutMs: Math.min(meta.timeoutMs, 8_000),
            store,
          });
          if (dry.status === "ok" && dry.output !== undefined && dry.output !== null) {
            sampleOutput = dry.output;
          }
        } finally {
          store.close();
        }
      } catch {
        // Optional sample preview failure should not block sharing
      }
    }

    const cfg = await ensureCloudCredentials(
      typeof flags.url === "string" ? flags.url : undefined,
      typeof flags.token === "string" ? flags.token : undefined,
    );
    const res = await fetch(`${cfg.url}/v1/shares`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg.token}`,
      },
      body: JSON.stringify({
        source,
        title: typeof flags.title === "string" ? flags.title : meta.id,
        sampleOutput,
      }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(`Failed to create share link: ${String(body.error ?? res.status)}`);
    }
    if (asJson) {
      console.log(JSON.stringify(body, null, 2));
    } else {
      console.log(`✓ Created immutable share link for "${String(body.title)}"`);
      console.log(`  Link:     ${String(body.shareUrl)}`);
      console.log(`  Markdown: ${String(body.markdownLink)}`);
      console.log(`  Note:     Workflow source is visible read-only on the share page. Never share files containing literal secrets.`);
    }
    return;
  }

  throw new Error(`Unknown command: ${command}.` + suggestion(command, Object.keys(COMMAND_OPTIONS)));
}

const wantsJson = process.argv.includes("--json");
main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  if (wantsJson) {
    console.log(JSON.stringify({ ok: false, error: { message } }, null, 2));
  } else {
    console.error(`Error: ${message}`);
  }
  process.exit(1);
});
