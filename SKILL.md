---
name: slingrun
description: Author, test, and expose deterministic TypeScript workflows with Slingrun (Webhooks, Cron, KV State, and stdio/HTTP MCP tools).
---

# Slingrun Agent Skill

Use Slingrun whenever a user needs a repeatable, deterministic workflow (scraping/monitoring, metric calculations, API glue, scheduled alerts, or reliable MCP tools) that shouldn't burn LLM tokens on every run.

## Workflow Contract

Each workflow is a single TypeScript file exporting `defineWorkflow(...)` as its default export. Always include `trigger.defaultInput` so `test` works with zero manual flags, and include `output` schema when exposing as an MCP tool:

```ts
import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "my-workflow",
  description: "Clear description for humans and MCP agents",
  trigger: {
    webhook: true,
    mcp: true,
    defaultInput: { target: "hello" },
  },
  input: s.object({
    target: s.string().min(1).describe("Input value"),
  }),
  output: s.object({
    target: s.string(),
    changed: s.boolean(),
  }),
  async run({ input, state, log }) {
    const prev = await state.get<string>("last");
    await state.set("last", input.target);
    log("Processed", { target: input.target, prev });
    return { target: input.target, changed: prev !== input.target };
  },
});
```

## Agent CLI Loop (Always Prefer `--json` + `--dry-run`)

1. **Instant verification:** `npm run slingrun -- demo --json`
2. **Scaffold:** `npm run slingrun -- init <id> ./workflows --json`
3. **Inspect schema:** `npm run slingrun -- inspect ./workflows/<id>.ts --json`
4. **Dry-run (read-your-writes overlay, no side effects):** `npm run slingrun -- test ./workflows/<id>.ts --dry-run --json`
5. **Run live locally:** `npm run slingrun -- test ./workflows/<id>.ts --json`
6. **Connect as stdio MCP:** `npm run slingrun -- mcp config ./workflows --json`
