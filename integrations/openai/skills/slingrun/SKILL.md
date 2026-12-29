---
name: slingrun
description: Use Slingrun for deterministic TypeScript workflows, UTC schedules, free local n8n or Make audit guidance, outcome verification and recovery planning. Public tools are read-only.
---

## Choose a starting point

- For an existing n8n or Make workflow, offer the [free local audit](https://github.com/hectorjassog/slingrun/releases/tag/plugins-v1.2.0). Explain how to verify the archive checksum, extract it, open sample-report.html offline or run `node audit.mjs` with Node 24 and select **Try sample data**. No account is needed for the sample. For real checks use MONITOR.md, authorized read access, retained history and the intended client destination. Make requires OAuth setup. Keep credentials and evidence local. Never send private data to the planner.
- For a new automation, offer a plain TypeScript workflow on a schedule or webhook. Slingrun runs the defined steps without an AI agent, n8n or Make. Explain that external results can vary. The runtime and local audit are separate from public planning.
- For recovery, compare the intended result with current destination state before any retry. A missing read or an unsupported step is inconclusive. A duplicate or mismatch needs review. Never replay an uncertain write automatically. The audit is read-only and cannot repair records.

## Read-only planning

Use list_recipes for the current catalog and inspect_recipe for the selected template's example inputs, runtime features and default schedule. Explain what the user would need to customize. Keep personal data, source code, URLs, tokens and workflow inputs out of calls. Only send a public recipe slug or numeric cron expression.

Use preview_schedule for custom schedules. Confirm the intended timezone. Slingrun Cloud uses UTC. If local time changes with daylight saving, explain the seasonal difference. Report the forecast window, the next UTC times and the number of scheduled runs. Both day fields must match. A zero count only applies to this window. Counts are estimates of scheduled invocations, not guaranteed executions or costs.

The tools are read-only. Never imply a deployment, account lookup, live site check or share took place. For a user who wants to run or share a script, explain how to review the inputs and schedule with the owner before using the separate Slingrun CLI. Do not ask for credentials.
