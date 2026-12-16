import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { executeWorkflowFile } from "../runtime/sandbox.ts";
import type { WorkflowMetadata } from "../runtime/sandbox.ts";
import type { SlingrunStore } from "../runtime/store.ts";
import { CronScheduler } from "./cron.ts";
import { handleMcpMessage } from "./mcp.ts";

export interface ServerOptions {
  workflows: WorkflowMetadata[];
  store: SlingrunStore;
  port?: number;
  host?: string;
}

export interface RunningServer {
  server: Server;
  url: string;
  port: number;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_048_576) {
        reject(new Error("Request body exceeds 1MB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  } catch {
    return false;
  }
}

function sanitizePublicWorkflow(wf: WorkflowMetadata): Omit<WorkflowMetadata, "filePath"> {
  const { filePath: _hidden, ...pub } = wf;
  return pub;
}

function renderStudioHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Slingrun Studio</title>
  <style>
    :root { color-scheme: dark; --bg:#0b0d12; --card:#131722; --border:#23293a; --text:#e8ecf4; --muted:#8c96ad; --accent:#5eead4; --err:#fb7185; }
    * { box-sizing: border-box; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
    body { margin:0; background:var(--bg); color:var(--text); padding:28px; max-width:1100px; margin-inline:auto; }
    header { display:flex; justify-content:space-between; align-items:center; margin-bottom:24px; border-bottom:1px solid var(--border); padding-bottom:16px; gap:12px; flex-wrap:wrap; }
    h1 { margin:0; font-size:20px; letter-spacing:-0.02em; }
    .badge { font-size:12px; padding:3px 8px; border-radius:999px; background:#1c2333; color:var(--accent); border:1px solid var(--border); font-family: ui-monospace, monospace; }
    .grid { display:grid; grid-template-columns: 1fr 1fr; gap:18px; }
    @media (max-width: 820px) { .grid { grid-template-columns: 1fr; } }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:16px; }
    h2 { margin:0 0 12px; font-size:14px; text-transform:uppercase; letter-spacing:0.06em; color:var(--muted); }
    .wf { padding:12px; border:1px solid var(--border); border-radius:8px; margin-bottom:10px; }
    .wf-head { display:flex; justify-content:space-between; align-items:center; gap:8px; }
    .wf-id { font-family: ui-monospace, monospace; font-weight:600; color:var(--accent); }
    .meta { font-size:12px; color:var(--muted); margin:6px 0 10px; }
    textarea { width:100%; min-height:72px; background:#0b0d12; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:8px; font-family:ui-monospace, monospace; font-size:12px; }
    .actions { display:flex; gap:8px; margin-top:8px; }
    button { cursor:pointer; border-radius:8px; border:1px solid var(--border); padding:7px 12px; font-size:12px; font-weight:600; background:#1b2234; color:var(--text); }
    button.primary { background:var(--accent); color:#071314; border-color:transparent; }
    pre { background:#0b0d12; border:1px solid var(--border); border-radius:8px; padding:10px; font-size:12px; overflow:auto; max-height:240px; white-space:pre-wrap; }
    .run { padding:10px; border-bottom:1px solid var(--border); font-size:12px; }
    .ok { color:var(--accent); } .err { color:var(--err); }
  </style>
</head>
<body>
  <header>
    <h1>Slingrun Studio</h1>
    <span class="badge">MCP: POST /mcp · Webhooks: POST /run/:id</span>
  </header>
  <div class="grid">
    <section class="card">
      <h2>Workflows</h2>
      <div id="workflows">Loading...</div>
    </section>
    <section class="card">
      <h2>Recent Runs</h2>
      <div id="runs">Loading...</div>
    </section>
  </div>
  <script>
    const wfRoot = document.getElementById("workflows");
    const runsRoot = document.getElementById("runs");

    function el(tag, props, text) {
      const node = document.createElement(tag);
      if (props) Object.assign(node, props);
      if (text !== undefined) node.textContent = text;
      return node;
    }

    async function loadWorkflows() {
      const res = await fetch("/workflows");
      const { workflows } = await res.json();
      wfRoot.textContent = "";
      if (!workflows.length) {
        wfRoot.appendChild(el("div", { className: "meta" }, "No workflows registered."));
        return;
      }

      for (const wf of workflows) {
        const card = el("div", { className: "wf" });
        const head = el("div", { className: "wf-head" });
        head.appendChild(el("span", { className: "wf-id" }, wf.id));
        head.appendChild(el("span", { className: "badge" }, wf.trigger && wf.trigger.cron ? "cron: " + wf.trigger.cron : "on-demand"));
        card.appendChild(head);
        card.appendChild(el("div", { className: "meta" }, wf.description || ""));

        const textarea = el("textarea", { value: JSON.stringify((wf.trigger && wf.trigger.defaultInput) || {}, null, 2) });
        card.appendChild(textarea);

        const outEl = el("pre", { style: "display:none" });
        const actions = el("div", { className: "actions" });

        const runBtn = el("button", { className: "primary", type: "button" }, "Run");
        const dryBtn = el("button", { type: "button" }, "Dry Run");

        const execute = async (dryRun) => {
          outEl.style.display = "block";
          outEl.textContent = "Running in sandbox...";
          try {
            const resp = await fetch("/run/" + encodeURIComponent(wf.id) + (dryRun ? "?dryRun=true" : ""), {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: textarea.value || "{}",
            });
            const data = await resp.json();
            outEl.textContent = JSON.stringify(data, null, 2);
            refreshRuns();
          } catch (err) {
            outEl.textContent = String(err);
          }
        };

        runBtn.addEventListener("click", () => execute(false));
        dryBtn.addEventListener("click", () => execute(true));
        actions.appendChild(runBtn);
        actions.appendChild(dryBtn);
        card.appendChild(actions);
        card.appendChild(outEl);
        wfRoot.appendChild(card);
      }
    }

    async function refreshRuns() {
      const res = await fetch("/runs?limit=15");
      const { runs } = await res.json();
      runsRoot.textContent = "";
      if (!runs.length) {
        runsRoot.appendChild(el("div", { className: "meta" }, "No runs yet."));
        return;
      }
      for (const r of runs) {
        const row = el("div", { className: "run" });
        const statusEl = el("strong", { className: r.status === "ok" ? "ok" : "err" }, String(r.status).toUpperCase());
        row.appendChild(statusEl);
        row.appendChild(document.createTextNode(" · "));
        row.appendChild(el("code", null, r.workflowId));
        row.appendChild(document.createTextNode(" · " + r.trigger + (r.dryRun ? " (dry-run)" : "") + " · " + r.durationMs + "ms"));
        row.appendChild(el("div", { className: "meta" }, r.id + " · " + r.createdAt));
        if (r.error) row.appendChild(el("div", { className: "err" }, r.error));
        runsRoot.appendChild(row);
      }
    }

    loadWorkflows();
    refreshRuns();
  </script>
</body>
</html>`;
}

export function startSlingrunServer(options: ServerOptions): Promise<RunningServer> {
  const byId = new Map(options.workflows.map((wf) => [wf.id, wf]));
  const cron = new CronScheduler(options.workflows, (wf) => {
    void executeWorkflowFile({
      filePath: wf.filePath,
      workflowId: wf.id,
      input: wf.trigger.defaultInput ?? {},
      trigger: "cron",
      timeoutMs: wf.timeoutMs,
      store: options.store,
    });
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const path = url.pathname;

      if (req.method === "GET" && path === "/") {
        const html = renderStudioHtml();
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && path === "/health") {
        sendJson(res, 200, { ok: true, workflows: options.workflows.length });
        return;
      }

      if (req.method === "GET" && path === "/workflows") {
        sendJson(res, 200, { workflows: options.workflows.map(sanitizePublicWorkflow) });
        return;
      }

      if (req.method === "GET" && path === "/runs") {
        const workflowId = url.searchParams.get("workflow") ?? undefined;
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "25", 10);
        sendJson(res, 200, { runs: options.store.listRuns({ workflowId, limit }) });
        return;
      }

      if (req.method === "GET" && path === "/outbox") {
        sendJson(res, 200, { emails: options.store.listOutbox(25) });
        return;
      }

      if (path === "/mcp") {
        if (!isAllowedOrigin(req.headers.origin)) {
          sendJson(res, 403, { error: "Forbidden Origin" });
          return;
        }
        if (req.method === "GET") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        if (req.method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }

        const raw = await readBody(req);
        let body: unknown;
        try {
          body = raw.trim() ? JSON.parse(raw) : null;
        } catch {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: invalid JSON" },
          });
          return;
        }

        const { status, payload } = await handleMcpMessage(body, byId, options.store);
        if (payload === null) {
          res.writeHead(status);
          res.end();
        } else {
          sendJson(res, status, payload);
        }
        return;
      }

      if (req.method === "POST" && path.startsWith("/run/")) {
        const id = decodeURIComponent(path.slice("/run/".length));
        const wf = byId.get(id);
        if (!wf || wf.trigger.webhook === false) {
          sendJson(res, 404, { error: `Workflow "${id}" not found` });
          return;
        }
        const raw = await readBody(req);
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
          workflowId: wf.id,
          input,
          dryRun,
          trigger: "webhook",
          timeoutMs: wf.timeoutMs,
          store: options.store,
        });
        sendJson(res, record.status === "ok" ? 200 : 422, record);
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${req.method} ${path}` });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  return new Promise((resolvePromise, rejectPromise) => {
    const port = options.port ?? 4100;
    const host = options.host ?? "127.0.0.1";
    server.on("error", rejectPromise);
    server.listen(port, host, () => {
      cron.start();
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolvePromise({
        server,
        port: boundPort,
        url: `http://${host}:${boundPort}`,
        async close() {
          cron.stop();
          await new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res())));
        },
      });
    });
  });
}
