# Slingrun

> **Open-source deterministic workflow runtime for coders and coding agents.**  
> Write one TypeScript file. Get a sandboxed **Webhook**, **Cron job**, **KV State**, and **MCP tool** in seconds.

[slingrun.com](https://slingrun.com)

---

## Why Slingrun?

LLMs are great for prototyping workflows, but terrible (slow, expensive, non-deterministic) for running the same scraper, metric calculation, or alert 10,000 times.

* **vs. AWS Lambda / Cloudflare Workers:** Batteries-included—typed schemas, cron, KV state, logs, and MCP built in without IAM or glue code.
* **vs. n8n / Zapier:** Pure TypeScript in Git—built for coders and coding agents (Cursor, Claude Code, Antigravity), not drag-and-drop GUIs.
* **AI-Agent Native:** Every workflow automatically exposes itself as a typed **MCP tool** (`POST /mcp`) so AI agents can call deterministic code instead of improvising multi-step runs.

---

## Quickstart (Zero Dependencies, Node 22.6+ / 23+)

```bash
git clone git@github.com:hectorjassog/slingrun.git
cd slingrun

# 1. Run a workflow locally in the locked-down sandbox
npm run slingrun -- test examples/calc-metrics.ts \
  --input '{"arpuMonthly":49,"monthlyChurnPct":3.5,"cac":320}'

# 2. Dry-run (suppresses state mutations & email side effects)
npm run slingrun -- test examples/calc-metrics.ts --dry-run --json \
  --input '{"arpuMonthly":49,"monthlyChurnPct":3.5,"cac":320}'

# 3. Start Studio UI + Webhooks + Cron + MCP Server
npm run slingrun -- serve examples --port 4100
```

Once running:
* **Studio UI:** `http://127.0.0.1:4100/`
* **Webhook:** `POST http://127.0.0.1:4100/run/calc-metrics`
* **MCP Server:** `POST http://127.0.0.1:4100/mcp`

---

## Writing a Workflow

```ts
import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "price-watch",
  description: "Monitors a page and alerts only when the extracted value changes.",
  trigger: {
    cron: "0 9 * * 1",
    webhook: true,
    mcp: true,
  },
  input: s.object({
    url: s.string().url().describe("Target URL to monitor"),
    pattern: s.string().describe("Regex capture group"),
    notifyEmail: s.string().describe("Alert recipient"),
  }),
  async run({ input, state, http, email, log }) {
    const res = await http.fetch(input.url);
    const current = res.text.match(new RegExp(input.pattern, "i"))?.[1] ?? null;
    const prev = await state.get<string>(input.url);

    await state.set(input.url, current);
    if (prev && prev !== current) {
      await email.send({
        to: input.notifyEmail,
        subject: `Change detected on ${input.url}`,
        text: `${prev} -> ${current}`,
      });
    }
    log("Checked target", { prev, current });
    return { prev, current, changed: prev !== null && prev !== current };
  },
});
```

---

## Architecture (v0.1 Prototype)

* **SDK (`src/sdk/`)**: `defineWorkflow()` + zero-dependency typed schema DSL (`s.object`, `s.string().url()`, etc.) with automatic JSON Schema export for Webhooks and MCP.
* **Sandboxed Runner (`src/runtime/`)**: Executes each workflow in an isolated worker with Node's `--experimental-permission` model (no filesystem writes, no child processes, scrubbed host `process.env`, 128MB heap cap, hard timeout) and mediates `state`, `http`, `email`, and `log` over IPC.
* **Local Persistence (`src/runtime/store.ts`)**: Built-in SQLite (`node:sqlite`) storing KV state and run history—designed to swap cleanly to Postgres in Slingrun Cloud.
* **Server (`src/server/`)**: Webhooks (`POST /run/:id`), 5-field Cron scheduler, JSON-RPC 2.0 MCP server (`POST /mcp`), and a built-in Studio UI (`GET /`).

---

## Run Tests

```bash
npm test
```

## License

MIT
