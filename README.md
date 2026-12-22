<p align="left">
  <img src="./site/logo-lockup.svg" alt="slingrun" width="240" />
</p>

# Slingrun

Run a short TypeScript task on a schedule, hand off a copy to a client or watch a page for changes. Node.js 22.15+ and npm are enough to start.

| Goal | First step |
| --- | --- |
| [Keep a script running after I close my laptop](https://slingrun.com/guides/run-typescript-on-a-schedule) | Open [My automations](https://slingrun.com/app) in an empty account, choose **Deploy daily report**, then **Run now**. |
| [Turn a script into a shareable link for a client](https://slingrun.com/guides/share-a-script-with-a-client) | Run `npx slingrun clone project-quote`, review all public contents, then `npx slingrun share workflows/project-quote.ts --sample`. |
| [Monitor a website and alert me when it changes](https://slingrun.com/guides/website-change-alerts) | Verify an authorized selector below. Configure a private webhook for alerts. |

Browse [all recipes](https://slingrun.com/recipes) or use the [agent guide](https://slingrun.com/llms.txt) and [JSON catalog](https://slingrun.com/v1/recipes). The CLI can create a separate Cloud tenant from your email login. Deploying a matching ID updates the existing workflow.

[slingrun.com](https://slingrun.com) · [Deploy Guide](./DEPLOY.md) · [Use with Codex](#use-with-codex) · [Use with Claude Code](#use-with-claude-code) · [Use with Antigravity](#use-with-antigravity)

---

## Verify a price watcher

```sh
npx slingrun@0.6.4 watch https://slingrun.com --selector "#cloud h3" --every weekly --id price-check
npx slingrun@0.6.4 test workflows/price-check.ts --dry-run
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

## Use with Antigravity

From this checkout, install the [Slingrun skill and public planner](./integrations/antigravity/README.md).

```sh
agy plugin validate ./integrations/antigravity --strict
agy plugin install ./integrations/antigravity
```

Start a new conversation and ask “How many checks would an hourly website monitor run in 30 days?” Planning needs no account. Deployment and public sharing require separate approval and the Slingrun CLI. Remove with `agy plugin uninstall slingrun`. Cloud schedules continue until you pause or delete them.

## Use with Codex

From a trusted local checkout, run `npm ci && npm run build`. Register the checkout and install the skill in your user profile.

```sh
codex plugin marketplace add "$PWD"
codex plugin add slingrun@slingrun-local
codex plugin list
```

Start a fresh session and try “Keep this script running after I close my laptop.” To uninstall, run `codex plugin remove slingrun@slingrun-local`, then `codex plugin marketplace remove slingrun-local`.

## Use with Claude Code

From the same built checkout, install for your user account.

```sh
claude plugin marketplace add "$PWD"
claude plugin install slingrun@slingrun-local
claude plugin details slingrun@slingrun-local
```

Restart and try “Turn this script into a shareable link for a client.” To uninstall, run `claude plugin uninstall slingrun@slingrun-local`, then `claude plugin marketplace remove slingrun-local`.

Both plugins use [the repository skill](./SKILL.md). For a project-only fallback, copy that file into `.agents/skills/slingrun` or `.claude/skills/slingrun` in the target project if absent. Remove that copy to undo. Give the assistant the built checkout path or [connect Management MCP](#management-mcp). Neither plugin grants account access. To update, uninstall and reinstall from the updated checkout.

Checked 2026-12-20 against the [Codex plugin guide](https://developers.openai.com/plugins/build/plugins), [Claude Code manifest reference](https://code.claude.com/docs/en/plugins-reference) and [marketplace guide](https://code.claude.com/docs/en/plugins/create-marketplace). Run `bash scripts/test-plugins.sh` with Codex 0.177.4 and Claude Code 2.1.283 to repeat the clean-profile checks. The catalogs are local. After editing the root skill, run `cp SKILL.md plugins/slingrun/skills/slingrun/SKILL.md` to refresh both packages.

## Management MCP

Use a trusted client. After [Cloud login](#slingrun-cloud-self-host-or-managed), set its stdio command to `node` with arguments `["/absolute/path/to/slingrun/bin/slingrun.mjs", "mcp-manage"]`. Alternatively provide both `SLINGRUN_CLOUD_URL` and `SLINGRUN_TOKEN` privately in the server environment. No login is needed for local inspection. Use reviewed code only. Validation loads the module, and dry runs can make live public reads.

For optional HTTP, set a separate random `SLINGRUN_MANAGE_TOKEN` of at least 32 characters in the server environment, then run `node bin/slingrun.mjs mcp-manage --port 4210`. Connect a native client to `http://127.0.0.1:4210/mcp` with that bearer token. Keep this single-account endpoint on loopback. Anyone with access can act as the configured owner. Remove the client entry and stop the process to disconnect.

Start with `capabilities`, `validate` and `dry-run`. Review the account and changes before authorizing writes. The `approved` flag records the caller's confirmation. It cannot verify human consent. Use `workflows` and `runs` to verify actual execution. Private values, logs and results belong outside the conversation. The separate `slingrun mcp` command still exposes individual workflow tools.

## Day-7 measurement

Run against the directory containing both databases in the scheduler's timezone. Supply actual employee, automated and fixture tenant IDs through the exclusion list, including opaque account IDs.

```sh
SLINGRUN_EXCLUDE_TENANTS=internal-one,internal-two node --experimental-strip-types scripts/metrics.ts /path/to/data
```

The script opens both databases read-only. It also filters names starting with test, fixture, employee, ci, e2e or automated followed by a separator, digit or end. A tenant represents one owner. Creators succeed on an original deployment. Referrals require different owners and a successful non-preview run of the activated copy. Visits are unknown. Setup latency uses the first successful original workflow's creation through run completion where recorded.

Day 7 is a **prospective estimate**. After seven elapsed days from the first scheduled success, the latest due repeat must have succeeded in its scheduled minute and the workflow must still be active. The scheduler has no backfill. The last recorded attempt in that minute wins. Pending owners exclude already qualified owners. Active recurring owners include those without a success. Schedules without a repeat are separate.

Current deployments cannot reconstruct deleted copies, old schedule edits or historical pauses. Earlier keyless installs and setup timestamps may be missing. Keep dated aggregate reports to observe churn. The target is 100 unique qualified owners, independent of signups.

## Run Tests

```bash
npm run build && npm run typecheck && npm test
```

## License

Fair Source — [FSL-1.1-Apache-2.0](./LICENSE) (free to use, modify, and self-host; non-competing hosted service restriction; converts to Apache 2.0 after 2 years).

### Hosted request limits

Use only authorized targets and follow the site's own limits even when they are lower. The Cloud controller allows up to 120 HTTP and browser calls per tenant per UTC minute, with up to 60 to one hostname. Anonymous share previews share a separate execution budget. Rate-limited calls fail and can be retried next minute when safe.

The public website checker accepts plain HTTP(S) URLs without credentials, query strings or fragments. Per minute it permits 15 attempts per IP, 12 per target hostname and 90 overall. Shared previews allow 10 per IP and 60 overall. Each tenant can attempt 30 deployments and 20 activations per minute. Counters are held in memory per controller and reset on restart.
