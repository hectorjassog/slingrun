# Slingrun

> **Turn a TypeScript file into a tested Webhook, Cron job, and MCP tool in under 30 seconds.**  
> Open-source deterministic workflow runtime for coders and coding agents.

[slingrun.com](https://slingrun.com)

---

## 10-Second Quickstart (Zero Dependencies, Node >= 22.13)

```bash
git clone https://github.com/hectorjassog/slingrun.git
cd slingrun

# 1. Run the 1-command verified workflow + MCP demo
npm run demo

# 2. Scaffold and run your own workflow (uses defaultInput automatically)
npm run slingrun -- init my-workflow
npm run slingrun -- test workflows/my-workflow.ts

# 3. Connect to Claude Code / Cursor via stdio MCP (no background server needed)
npm run slingrun -- mcp config
```

Or run the full local server (Studio UI + Webhooks + Cron + Streamable HTTP MCP):

```bash
npm run slingrun -- serve examples --port 4100
```

* **Studio UI:** `http://127.0.0.1:4100/`
* **Webhook:** `POST http://127.0.0.1:4100/run/calc-metrics`
* **MCP (HTTP):** `POST http://127.0.0.1:4100/mcp`
* **Local Email Outbox:** `GET http://127.0.0.1:4100/outbox`

---

## Why Slingrun?

LLMs are great for prototyping workflows, but slow, expensive, and non-deterministic for running the same scraper, metric calculator, or alert 10,000 times.

* **vs. AWS Lambda / Cloudflare Workers:** Batteries-included—typed schemas, cron, KV state, dry-run overlays, logs, and MCP built in without IAM or glue code.
* **vs. n8n / Zapier:** Pure TypeScript in Git—built for coders and coding agents (Cursor, Claude Code, Antigravity), not drag-and-drop GUIs.
* **AI-Agent Native:** Every workflow automatically exposes itself as a typed **MCP tool** over **stdio** (`slingrun mcp`) or **HTTP** (`POST /mcp`) with both `inputSchema` and `outputSchema`.

---

## Writing a Workflow

```ts
import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "calc-metrics",
  description: "Pure deterministic SaaS unit economics calculator.",
  trigger: {
    webhook: true,
    mcp: true,
    defaultInput: { arpuMonthly: 49, monthlyChurnPct: 3.5, cac: 320 },
  },
  input: s.object({
    arpuMonthly: s.number().positive(),
    grossMarginPct: s.number().gt(0).max(100).default(80),
    monthlyChurnPct: s.number().gt(0).max(100),
    cac: s.number().positive(),
  }),
  output: s.object({
    ltv: s.number(),
    ltvToCac: s.number(),
    paybackMonths: s.number(),
    healthy: s.boolean(),
  }),
  run({ input }) {
    const grossArpu = input.arpuMonthly * (input.grossMarginPct / 100);
    const ltv = Number((grossArpu / (input.monthlyChurnPct / 100)).toFixed(2));
    const ltvToCac = Number((ltv / input.cac).toFixed(2));
    const paybackMonths = Number((input.cac / grossArpu).toFixed(2));
    return { ltv, ltvToCac, paybackMonths, healthy: ltvToCac >= 3 && paybackMonths <= 12 };
  },
});
```

---

## Architecture (v0.2)

* **SDK (`src/sdk/`)**: `defineWorkflow()` + zero-dependency schema DSL (`s.object`, `s.number().positive()`, `s.string().url()`, `s.record`, etc.) exporting JSON Schema for both `inputSchema` and `outputSchema`.
* **Isolated Local Runner (`src/runtime/`)**: Runs each workflow in an isolated Node worker with `--experimental-permission` (narrow read allowlist excluding `.env` & `.slingrun/state.db`, zero fs writes, scrubbed host `process.env`, host-bound `workflowId`, 128MB heap cap, hard timeout, SSRF-blocking `http.fetch` with 2MB cap, and read-your-writes `--dry-run` overlay). *(Note: for multi-tenant cloud untrusted code, Slingrun Cloud will swap this driver for OS-level microVMs / V8 isolates.)*
* **Persistence (`src/runtime/store.ts`)**: Built-in SQLite (`node:sqlite`) for KV state, run history, structured effects, and a local simulated email outbox.
* **MCP & HTTP Server (`src/server/`)**: Both **stdio MCP** (`slingrun mcp`) and **Streamable HTTP MCP** (`POST /mcp` with `Origin` validation, protocol negotiation, and `-32700` parse errors), plus Webhooks, Cron, and XSS-safe Studio UI.

---

## Run Tests

```bash
npm test
```

## License

MIT
