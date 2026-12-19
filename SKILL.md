---
name: slingrun
description: Author, test, and deploy deterministic TypeScript workflows, web watchers, and remote/stdio MCP tools with Slingrun (zero runtime dependencies, 0 AI tokens in production).
---

# Slingrun Agent Skill (v0.5)

Use Slingrun whenever a user needs a repeatable, deterministic workflow (competitor pricing watchers, uptime alerts, HN/RSS monitors, webhook micro-backends, or reliable remote/stdio MCP tools) that shouldn't burn LLM tokens on every run or require heavy cloud boilerplate.

## 1-Command Watcher + Instant Free-Tier Deploy

```bash
npx slingrun watch https://example.com --selector title --every 1h --deploy
# With instant Slack or Discord alerts:
npx slingrun watch https://slingrun.com --selector "#cloud h3" --every "monday 9am" --slack "https://hooks.slack.com/..." --deploy
```

## Workflow Contract

Each workflow is a single TypeScript file exporting `defineWorkflow(...)` as its default export. Always include `trigger.defaultInput` so `test` works with zero manual flags, and use `ctx.secrets.get()` for webhooks/API keys:

```ts
import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "my-watcher",
  description: "Clear description for humans and MCP agents",
  trigger: {
    cron: "0 9 * * 1",
    webhook: true,
    mcp: true,
    defaultInput: { url: "https://example.com", selector: "title" },
  },
  input: s.object({
    url: s.string().url().describe("Target URL"),
    selector: s.string().min(1).describe("CSS selector"),
  }),
  async run({ input, state, secrets, browser, notify, log }) {
    const { text } = await browser.text(input.url, input.selector);
    const prev = await state.get<string>(input.url);
    await state.set(input.url, text);
    if (prev && prev !== text) {
      const hook = await secrets.get("SLACK_WEBHOOK_URL");
      if (hook) await notify.slack(hook, `Changed on ${input.url}: ${prev} -> ${text}`);
    }
    log("Checked target", { prev, current: text });
    return { prev, current: text, changed: prev !== null && prev !== text };
  },
});
```

Use --id for distinct watches and --force only for intentional replacements. A failed selector check exits nonzero and leaves the existing file untouched. Read CLI errors from error.message in JSON mode.

## Agent CLI Loop (Always Prefer `--json` + `--dry-run`)

1. **Instant verification:** `npx slingrun demo --json`
2. **Scaffold from template:** `npx slingrun init <id> ./workflows --template price-watch|uptime-alert|hn-digest|lead-intake --json`
3. **Store scoped secret:** `npx slingrun secrets set <id> SLACK_WEBHOOK_URL=https://... --json`
4. **Dry-run (read-your-writes overlay, no side effects):** `npx slingrun test ./workflows/<id>.ts --dry-run --json`
5. **Deploy to Slingrun Cloud (auto-provisions free tier):** `npx slingrun deploy ./workflows/<id>.ts --json`
6. **Connect as stdio MCP:** `npx slingrun mcp config ./workflows --json`
