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
  reloadWorkflows(nextWorkflows: WorkflowMetadata[]): void;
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
  <title>slingrun studio</title>
  <style>
    :root {
      color-scheme: dark;
      --bg:#09090b; --surface:#0e0e11; --panel:#131317; --border:#232329; --border-hi:#34343e;
      --fg:#f4f4f5; --dim:#a1a1aa; --muted:#63636e; --green:#4ade80; --amber:#f59e0b; --err:#f87171;
      --mono: ui-monospace, "Berkeley Mono", "JetBrains Mono", SFMono-Regular, Menlo, monospace;
    }
    * { box-sizing: border-box; }
    body { margin:0; background:var(--bg); color:var(--fg); font-family:var(--mono); font-size:12.5px; padding:24px; max-width:1180px; margin-inline:auto; }
    header { display:flex; justify-content:space-between; align-items:center; padding-bottom:14px; margin-bottom:20px; border-bottom:1px solid var(--border); gap:12px; flex-wrap:wrap; }
    .title { display:flex; align-items:center; gap:10px; font-size:14px; font-weight:600; }
    .dot { width:8px; height:8px; border-radius:50%; background:var(--green); box-shadow:0 0 8px var(--green); }
    .badge { font-size:11px; padding:3px 8px; border-radius:3px; background:var(--panel); color:var(--dim); border:1px solid var(--border); }
    .badge.ok { color:var(--green); border-color:rgba(74,222,128,.3); }
    .grid { display:grid; grid-template-columns: 1.15fr 0.85fr; gap:16px; }
    @media (max-width: 860px) { .grid { grid-template-columns: 1fr; } }
    .card { background:var(--surface); border:1px solid var(--border); border-radius:5px; padding:14px; }
    h2 { margin:0 0 12px; font-size:11px; text-transform:uppercase; letter-spacing:0.08em; color:var(--muted); display:flex; justify-content:space-between; }
    .wf { padding:12px; background:var(--panel); border:1px solid var(--border); border-radius:4px; margin-bottom:10px; }
    .wf-head { display:flex; justify-content:space-between; align-items:center; gap:8px; }
    .wf-id { font-weight:600; color:var(--green); }
    .meta { font-size:11.5px; color:var(--dim); margin:6px 0 10px; line-height:1.45; font-family:system-ui,-apple-system,sans-serif; }
    textarea { width:100%; min-height:74px; background:var(--bg); color:var(--fg); border:1px solid var(--border-hi); border-radius:4px; padding:8px; font-family:var(--mono); font-size:12px; }
    textarea:focus { outline:none; border-color:var(--green); }
    .actions { display:flex; gap:8px; margin-top:8px; }
    button { cursor:pointer; border-radius:4px; border:1px solid var(--border-hi); padding:6px 12px; font-family:var(--mono); font-size:11.5px; font-weight:600; background:var(--surface); color:var(--fg); }
    button:hover { border-color:var(--green); }
    button.primary { background:var(--fg); color:#09090b; border-color:var(--fg); }
    button.primary:hover { background:var(--green); border-color:var(--green); }
    pre { background:var(--bg); border:1px solid var(--border); border-radius:4px; padding:10px; font-size:11.5px; overflow:auto; max-height:240px; white-space:pre-wrap; margin:10px 0 0; }
    .run { padding:9px 0; border-bottom:1px solid var(--border); }
    .run:last-child { border-bottom:none; }
    .ok { color:var(--green); } .err { color:var(--err); } .muted { color:var(--muted); font-size:11px; }
  </style>
</head>
<body>
  <header>
    <div class="title">
      <svg width="30" height="18" viewBox="0 0 640 360" fill="none" aria-hidden="true">
        <polygon points="32,120 96,120 192,180 96,240 32,240 128,180" fill="#52525b"/>
        <polygon points="142,106 214,106 322,180 214,254 142,254 250,180" fill="#a1a1aa"/>
        <polygon points="264,90 344,90 464,180 344,270 264,270 384,180" fill="#f4f4f5"/>
        <polygon points="396,74 484,74 608,180 484,286 396,286 520,180" fill="#4ade80"/>
      </svg>
      <span>slingrun studio</span>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <span class="badge ok">MCP: POST /mcp</span>
      <span class="badge">WEBHOOK: POST /run/:id</span>
      <span class="badge">OUTBOX: GET /outbox</span>
    </div>
  </header>
  <div class="grid">
    <section class="card">
      <h2><span>// workflows</span><span id="wf-count"></span></h2>
      <div id="workflows">loading...</div>
    </section>
    <section class="card">
      <h2><span>// execution log</span><button id="refresh-btn" type="button" style="padding:2px 8px;font-size:10.5px;">refresh</button></h2>
      <div id="runs">loading...</div>
    </section>
  </div>
  <script>
    const wfRoot = document.getElementById("workflows");
    const runsRoot = document.getElementById("runs");
    const wfCount = document.getElementById("wf-count");

    function el(tag, props, text) {
      const node = document.createElement(tag);
      if (props) Object.assign(node, props);
      if (text !== undefined) node.textContent = text;
      return node;
    }

    async function loadWorkflows() {
      const res = await fetch("/workflows");
      const { workflows } = await res.json();
      wfCount.textContent = workflows.length + " registered";
      wfRoot.textContent = "";
      if (!workflows.length) {
        wfRoot.appendChild(el("div", { className: "muted" }, "no workflows registered."));
        return;
      }

      for (const wf of workflows) {
        const card = el("div", { className: "wf" });
        const head = el("div", { className: "wf-head" });
        head.appendChild(el("span", { className: "wf-id" }, wf.id));
        head.appendChild(el("span", { className: "badge" }, wf.trigger && wf.trigger.cron ? "cron " + wf.trigger.cron : "on-demand"));
        card.appendChild(head);
        card.appendChild(el("div", { className: "meta" }, wf.description || ""));

        const textarea = el("textarea", { value: JSON.stringify((wf.trigger && wf.trigger.defaultInput) || {}, null, 2) });
        card.appendChild(textarea);

        const outEl = el("pre", { style: "display:none" });
        const actions = el("div", { className: "actions" });
        const runBtn = el("button", { className: "primary", type: "button" }, "run");
        const dryBtn = el("button", { type: "button" }, "dry-run");

        const execute = async (dryRun) => {
          outEl.style.display = "block";
          outEl.textContent = "executing in sandbox...";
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
        runsRoot.appendChild(el("div", { className: "muted" }, "no runs recorded yet."));
        return;
      }
      for (const r of runs) {
        const row = el("div", { className: "run" });
        const statusEl = el("strong", { className: r.status === "ok" ? "ok" : "err" }, String(r.status).toUpperCase());
        row.appendChild(statusEl);
        row.appendChild(document.createTextNode("  " + r.workflowId + "  [" + r.trigger + (r.dryRun ? ":dry" : "") + "]  " + r.durationMs + "ms"));
        row.appendChild(el("div", { className: "muted" }, r.id + " · " + r.createdAt));
        if (r.error) row.appendChild(el("div", { className: "err", style: "margin-top:4px;" }, r.error));
        runsRoot.appendChild(row);
      }
    }

    document.getElementById("refresh-btn").addEventListener("click", () => {
      loadWorkflows();
      refreshRuns();
    });
    loadWorkflows();
    refreshRuns();
  </script>
</body>
</html>`;
}

export function startSlingrunServer(options: ServerOptions): Promise<RunningServer> {
  let currentWorkflows = [...options.workflows];
  let byId = new Map(currentWorkflows.map((wf) => [wf.id, wf]));

  const buildCron = (wfs: WorkflowMetadata[]) =>
    new CronScheduler(wfs, (wf) => {
      void executeWorkflowFile({
        filePath: wf.filePath,
        workflowId: wf.id,
        input: wf.trigger.defaultInput ?? {},
        trigger: "cron",
        timeoutMs: wf.timeoutMs,
        store: options.store,
      });
    });

  let cron = buildCron(currentWorkflows);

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
        sendJson(res, 200, { ok: true, workflows: currentWorkflows.length });
        return;
      }

      if (req.method === "GET" && path === "/workflows") {
        sendJson(res, 200, { workflows: currentWorkflows.map(sanitizePublicWorkflow) });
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
        reloadWorkflows(nextWorkflows: WorkflowMetadata[]) {
          currentWorkflows = [...nextWorkflows];
          byId = new Map(currentWorkflows.map((wf) => [wf.id, wf]));
          cron.updateWorkflows(currentWorkflows);
        },
        async close() {
          cron.stop();
          await new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res())));
        },
      });
    });
  });
}
