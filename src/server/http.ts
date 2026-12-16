import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { executeWorkflowFile } from "../runtime/sandbox.ts";
import type { WorkflowMetadata } from "../runtime/sandbox.ts";
import type { SlingrunStore } from "../runtime/store.ts";
import { CronScheduler } from "./cron.ts";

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

async function handleMcp(
  body: unknown,
  byId: Map<string, WorkflowMetadata>,
  store: SlingrunStore,
): Promise<{ status: number; payload: unknown }> {
  if (typeof body !== "object" || body === null) {
    return {
      status: 400,
      payload: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
    };
  }
  const rpc = body as { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
  const id = rpc.id ?? null;

  if (rpc.method === "notifications/initialized") {
    return { status: 202, payload: null };
  }

  if (rpc.method === "initialize") {
    return {
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "slingrun", version: "0.1.0" },
        },
      },
    };
  }

  if (rpc.method === "ping") {
    return { status: 200, payload: { jsonrpc: "2.0", id, result: {} } };
  }

  if (rpc.method === "tools/list") {
    const tools = Array.from(byId.values())
      .filter((wf) => wf.trigger.mcp !== false)
      .map((wf) => ({
        name: wf.id,
        description: wf.description,
        inputSchema: wf.inputSchema,
      }));
    return { status: 200, payload: { jsonrpc: "2.0", id, result: { tools } } };
  }

  if (rpc.method === "tools/call") {
    const name = String(rpc.params?.name ?? "");
    const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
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

    const record = await executeWorkflowFile({
      filePath: wf.filePath,
      workflowId: wf.id,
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
          structuredContent: record.output,
        },
      },
    };
  }

  return {
    status: 200,
    payload: {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(rpc.method)}` },
    },
  };
}

function renderStudioHtml(workflows: WorkflowMetadata[]): string {
  const wfJson = JSON.stringify(workflows);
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
    header { display:flex; justify-content:space-between; align-items:center; margin-bottom:24px; border-bottom:1px solid var(--border); padding-bottom:16px; }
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
    textarea { width:100%; min-height:66px; background:#0b0d12; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:8px; font-family:ui-monospace, monospace; font-size:12px; }
    .actions { display:flex; gap:8px; margin-top:8px; }
    button { cursor:pointer; border-radius:8px; border:1px solid var(--border); padding:7px 12px; font-size:12px; font-weight:600; background:#1b2234; color:var(--text); }
    button.primary { background:var(--accent); color:#071314; border-color:transparent; }
    pre { background:#0b0d12; border:1px solid var(--border); border-radius:8px; padding:10px; font-size:12px; overflow:auto; max-height:240px; }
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
      <div id="workflows"></div>
    </section>
    <section class="card">
      <h2>Recent Runs</h2>
      <div id="runs">Loading...</div>
    </section>
  </div>
  <script>
    const workflows = ${wfJson};
    const wfRoot = document.getElementById("workflows");
    const runsRoot = document.getElementById("runs");

    for (const wf of workflows) {
      const el = document.createElement("div");
      el.className = "wf";
      const sample = JSON.stringify(wf.trigger?.defaultInput || {}, null, 2);
      el.innerHTML = \`
        <div class="wf-head">
          <span class="wf-id">\${wf.id}</span>
          <span class="badge">\${wf.trigger?.cron ? "cron: " + wf.trigger.cron : "on-demand"}</span>
        </div>
        <div class="meta">\${wf.description}</div>
        <textarea id="in-\${wf.id}">\${sample}</textarea>
        <div class="actions">
          <button class="primary" onclick="runWf('\${wf.id}', false)">Run</button>
          <button onclick="runWf('\${wf.id}', true)">Dry Run</button>
        </div>
        <pre id="out-\${wf.id}" style="display:none"></pre>
      \`;
      wfRoot.appendChild(el);
    }

    async function runWf(id, dryRun) {
      const outEl = document.getElementById("out-" + id);
      outEl.style.display = "block";
      outEl.textContent = "Running in sandbox...";
      try {
        const body = document.getElementById("in-" + id).value || "{}";
        const res = await fetch("/run/" + id + (dryRun ? "?dryRun=true" : ""), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        });
        const data = await res.json();
        outEl.textContent = JSON.stringify(data, null, 2);
        refreshRuns();
      } catch (e) {
        outEl.textContent = String(e);
      }
    }

    async function refreshRuns() {
      const res = await fetch("/runs?limit=15");
      const { runs } = await res.json();
      if (!runs.length) { runsRoot.innerHTML = '<div class="meta">No runs yet.</div>'; return; }
      runsRoot.innerHTML = runs.map(r => \`
        <div class="run">
          <strong class="\${r.status === 'ok' ? 'ok' : 'err'}">\${r.status.toUpperCase()}</strong>
          · <code>\${r.workflowId}</code>
          · \${r.trigger}\${r.dryRun ? ' (dry-run)' : ''}
          · \${r.durationMs}ms
          <div class="meta">\${r.id} · \${r.createdAt}</div>
          \${r.error ? '<div class="err">' + r.error + '</div>' : ''}
        </div>
      \`).join("");
    }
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
        const html = renderStudioHtml(options.workflows);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && path === "/health") {
        sendJson(res, 200, { ok: true, workflows: options.workflows.length });
        return;
      }

      if (req.method === "GET" && path === "/workflows") {
        sendJson(res, 200, { workflows: options.workflows });
        return;
      }

      if (req.method === "GET" && path === "/runs") {
        const workflowId = url.searchParams.get("workflow") ?? undefined;
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "25", 10);
        sendJson(res, 200, { runs: options.store.listRuns({ workflowId, limit }) });
        return;
      }

      if (req.method === "POST" && path === "/mcp") {
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : null;
        const { status, payload } = await handleMcp(body, byId, options.store);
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
        const input = raw.trim() ? JSON.parse(raw) : {};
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
