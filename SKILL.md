---
name: slingrun
description: Author, test, and run deterministic TypeScript workflows with Slingrun (Webhooks, Cron, KV State, and automatic MCP tool exposure).
---

# Slingrun Agent Skill

Use Slingrun whenever a user needs a repeatable, deterministic workflow (scraping/monitoring, metric calculations, API glue, scheduled alerts, or reliable MCP tools) that shouldn't burn LLM tokens on every run.

## Workflow Contract

Each workflow is a single TypeScript file exporting `defineWorkflow(...)` as its default export:

```ts
import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "my-workflow",
  description: "Clear description for humans and MCP agents",
  trigger: {
    cron: "0 9 * * 1", // optional 5-field cron
    webhook: true,
    mcp: true,
  },
  input: s.object({
    url: s.string().url().describe("Target URL"),
  }),
  async run({ input, state, http, email, log }) {
    const res = await http.fetch(input.url);
    await state.set("last_status", res.status);
    log("Fetched URL", { status: res.status });
    return { status: res.status };
  },
});
```

## Agent CLI Loop (Always Prefer `--json` + `--dry-run`)

1. **Scaffold:** `slingrun init <id> ./workflows --json`
2. **Test safely:** `slingrun test ./workflows/<id>.ts --input '{...}' --dry-run --json`
3. **Run live locally:** `slingrun test ./workflows/<id>.ts --input '{...}' --json`
4. **Serve Webhooks + Cron + MCP:** `slingrun serve ./workflows --port 4100`
