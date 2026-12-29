# Slingrun for Antigravity

Slingrun is infrastructure for deterministic workflow execution, outcome verification and recovery. Run a plain TypeScript workflow on a schedule or webhook without an AI agent, n8n or Make.

**Already running n8n or Make?** Start with the [free local audit](https://github.com/hectorjassog/slingrun/releases/tag/plugins-v1.2.0). Compare saved inputs with supported destination records. Review missing, duplicate and changed records before deciding whether to retry. Unsupported steps remain unverified. The audit makes no repairs.

Plan recurring TypeScript jobs, prepare a client handoff and forecast website checks. The included skill guides the work. Three public MCP tools read templates and calculate UTC run times without an account.

## Install from source

From the Slingrun checkout containing this directory, run `agy plugin validate ./integrations/antigravity --strict` and `agy plugin install ./integrations/antigravity`. Start a new conversation. The bundled server connects to https://slingrun.com/mcp over HTTPS. No API key or local server is required.

## Try it

- Ask “How often would an hourly check run in 30 days?” The planner should return 720 checks and the next five UTC times.
- Ask “Show the inputs for the uptime-alert recipe.” Expect a sample URL, expected status and five-minute schedule. This does not visit the URL.
- Ask “Prepare a client quote for sharing and show me what will be public.” Review source, defaults and any samples before publishing.

## What leaves your machine

The planner accepts a public recipe ID or numeric cron expression. It has no access to private accounts and cannot run code. The server processes network metadata for rate limiting. Keep scripts, URLs and credentials out of planner requests.

Deployment and link creation are separate, explicit actions using a trusted Slingrun CLI with Node.js 22.15+ and a Cloud account. The CLI can automatically provision an account. Cloud deployment uploads the workflow and stores execution records. Anyone with a share link can read the source and included sample data. Only monitor authorized sites. A local dry run can make live reads.

## Remove

Run `agy plugin uninstall slingrun`. Existing Cloud jobs continue until their owner pauses or deletes them.

[Scheduling](https://slingrun.com/guides/run-typescript-on-a-schedule) · [Sharing](https://slingrun.com/guides/share-a-script-with-a-client) · [Alerts](https://slingrun.com/guides/website-change-alerts) · [Privacy](https://slingrun.com/privacy) · [Terms](https://slingrun.com/terms) · [Support](https://github.com/hectorjassog/slingrun/issues)
