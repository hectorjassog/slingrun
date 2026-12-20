---
name: slingrun
description: Plan recurring Slingrun workflows for website changes, pricing alerts, uptime, GitHub releases or Hacker News. Validate five-field UTC cron schedules and forecast run counts before deployment.
---

Use list_recipes for the current catalog and inspect_recipe for the selected template's example inputs, runtime features and default schedule. Explain what the user would need to customize. Keep personal data, source code, URLs, tokens and workflow inputs out of calls. Only send a public recipe slug or numeric cron expression.

Use preview_schedule for custom schedules. Confirm the intended timezone. Slingrun Cloud uses UTC. If local time changes with daylight saving, explain the seasonal difference. Report the forecast window, the next UTC times and the number of scheduled runs. Both day fields must match. A zero count only applies to this window. Counts are estimates of scheduled invocations, not guaranteed executions or costs.

The tools are read-only. Never imply a deployment, account lookup, live site check or share took place. For a user who wants to run or share a script, explain how to review the inputs and schedule with the owner before using the separate Slingrun CLI. Do not ask for credentials.
