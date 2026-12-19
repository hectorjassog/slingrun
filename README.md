<p align="left">
  <img src="./site/logo-lockup.svg" alt="slingrun" width="240" />
</p>

# Slingrun

> **Fractional servers for deterministic workflows, micro-backends, and MCP tools.**  
> Write one TypeScript file. Get a **Webhook**, **Cron job**, **KV State**, **Browser scraper**, **Email alert**, and **MCP tool** in under 30 seconds—with zero LLM tokens burned in production.

[slingrun.com](https://slingrun.com) · [Deploy Guide](./DEPLOY.md)

---

## Verify a price watcher

```sh
npx slingrun@0.6.1 watch https://slingrun.com --selector "#cloud h3" --every weekly --id price-check
npx slingrun@0.6.1 test workflows/price-check.ts --dry-run
```

Run from a plain directory with Node and npm. The example reads the first pricing heading on Slingrun. Replace the URL and selector to track your own target. For a second watcher use a different `--id`. To intentionally replace a local watcher, repeat the watch command with `--force`. A failed selector check exits nonzero before writing or deploying. An uptime watch without a selector can start while the target is down.

Generated IDs for query strings, ports and fragments now have a short suffix. Pass the old ID explicitly when updating an existing workflow. At the five-workflow cap, edit a deployed workflow locally, keep its ID and run `npx slingrun deploy workflows/price-check.ts` with its actual path.

The default fetch-lite engine reads static HTML. It supports tags, IDs, classes, exact attributes and simple descendant selectors. For JavaScript-rendered text, install `slingrun` and `playwright` together in a project, run `npx playwright install chromium`, then use the locally installed CLI. Hosted results report the engine used.

Use `--version` to check the installed version. CLI failures with `--json` expose `error.message`, including validation failures from `test`.

## 10-Second Quickstart (Zero Runtime Dependencies, Node >= 22.15)

```bash
git clone https://github.com/hectorjassog/slingrun.git
cd slingrun
npm install && npm run build

# 1. Run the 1-command verified workflow + MCP demo (~89ms)
npm run demo

# 2. Scaffold and test your own workflow (uses defaultInput automatically)
npm run slingrun -- init my-workflow
npm run slingrun -- test workflows/my-workflow.ts

# 3. Start Studio + Webhooks + Cron + HTTP MCP with hot-reload
npm run dev

# 4. Or connect directly to Claude Code / Cursor via stdio MCP (no server needed)
npm run slingrun -- mcp config
```

---

## Where Slingrun Fits (and Where It Doesn't)

**Traditional cloud functions** give you raw compute with too much glue. **Frontend hosts** are built for full web apps. **Slingrun** is for the deterministic code that runs in the background.

* **Use Slingrun for:** orphan automation scripts (price/HN monitors, daily reports), lightweight micro-backends for personal/vibe-coded tools (`lead-intake`), and zero-hallucination MCP tools for Claude Code, Cursor, and Antigravity.
* **Don't use Slingrun for:** full React/Next.js frontends, high-scale corporate microservices on traditional cloud providers, or GPU/video jobs.

---

## Included Recipes (`examples/`)

| Recipe | Trigger | What It Demonstrates |
| :--- | :--- | :--- |
| [`calc-metrics.ts`](./examples/calc-metrics.ts) | Webhook + MCP | Pure deterministic SaaS LTV/CAC calculator with typed `input` & `output` schemas |
| [`price-watch.ts`](./examples/price-watch.ts) | Cron + Webhook + MCP | `ctx.browser.text()` CSS scraping + `ctx.state` diff + `ctx.email.send()` alert |
| [`hn-digest.ts`](./examples/hn-digest.ts) | Cron + Webhook + MCP | Live Hacker News keyword monitor with state deduplication & email digest |
| [`lead-intake.ts`](./examples/lead-intake.ts) | Webhook + MCP | Micro-backend lead capture endpoint with email deduplication & notification |
| [`github-stars.ts`](./examples/github-stars.ts) | Cron + Webhook + MCP | Daily GitHub repository star delta tracker |

---

## Slingrun Cloud (Self-Host or Managed)

Cloud webhooks require owner authentication or a workflow signature. Hosted jobs require isolated workers. See [security and migration](SECURITY.md). Use the loopback example only with trusted code.

Run the multi-tenant Cloud Control Plane + `slingrun.com` landing page locally or deploy via Docker/Fly.io (see [DEPLOY.md](./DEPLOY.md)):

```bash
# Terminal 1: start Cloud Control Plane + landing page on http://127.0.0.1:4200
npm run cloud

# Terminal 2: register a tenant token & deploy in 1 command
npm run slingrun -- login --tenant acme --url http://127.0.0.1:4200
npm run slingrun -- deploy examples/calc-metrics.ts
```

---

## Run Tests

```bash
npm run build && npm run typecheck && npm test
```

## License

Fair Source — [FSL-1.1-Apache-2.0](./LICENSE) (free to use, modify, and self-host; non-competing hosted service restriction; converts to Apache 2.0 after 2 years).
