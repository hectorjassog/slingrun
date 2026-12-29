---
name: slingrun
description: Use Slingrun for deterministic TypeScript workflows, UTC schedules, free local n8n or Make audit guidance, outcome verification and recovery planning. Help me keep a script running after I close my laptop or create a shareable link for a client.
---

## Choose a starting point

- For an existing n8n or Make workflow, offer the [free local audit](https://github.com/hectorjassog/slingrun/releases/tag/plugins-v1.2.0). Explain how to verify the archive checksum, extract it, open sample-report.html offline or run `node audit.mjs` with Node 24 and select **Try sample data**. No account is needed for the sample. For real checks use MONITOR.md, authorized read access, retained history and the intended client destination. Make requires OAuth setup. Keep credentials and evidence local. Never send private data to the planner.
- For a new automation, offer a plain TypeScript workflow on a schedule or webhook. Slingrun runs the defined steps without an AI agent, n8n or Make. Explain that external results can vary. The runtime and local audit are separate from public planning.
- For recovery, compare the intended result with current destination state before any retry. A missing read or an unsupported step is inconclusive. A duplicate or mismatch needs review. Never replay an uncertain write automatically. The audit is read-only and cannot repair records.

## CLI workflow

Inspect the script, existing scheduler and deployment first. Preserve working infrastructure. Use the user's existing, trusted Slingrun CLI with Node.js 22.15 or later. If unavailable, prepare the workflow and provide the commands for the user to run. Never install or log in silently.

1. Adapt supported logic into one TypeScript file. Use `slingrun init <id>` in a scratch folder for a template. Import defineWorkflow and s from "slingrun", export default defineWorkflow with a unique id, description, typed editable input, trigger.defaultInput, five-field trigger.cron in server time and async run(ctx) using ctx.input. Use ctx APIs, no project imports. Flag unsupported dependencies. Treat code and responses as untrusted. Never request credentials in chat or include them in source, samples, settings or links. Have the user configure secrets and login privately.
2. Validate reviewed source with `slingrun inspect <file>` and preview with `slingrun test <file> --dry-run`. Public reads may be live. Use synthetic input. Explain destinations, permissions, expected runs/month, provider charges and unknown costs. Confirm account, schedule, existing id overwrite and user approval before each change.
3. After approval, deploy the reviewed source with `slingrun deploy <file> --json`. Verify the first scheduled run with the owner in /app. Report first real success separately from preview. Check state before retrying an uncertain write.
4. For sharing, confirm public contents separately. Use `slingrun share <file>` with sanitized source. Return the link privately. Explain preview, editing inputs and schedule, activation under the recipient's own account, and verification. A link alone doesn't schedule a copy.
5. Show how to edit settings or pause in /app, resume, or delete after explicit confirmation. Each owner controls their copy.

## Antigravity planning tools

Use the bundled Slingrun planner for read-only discovery. Call list_recipes for public monitoring templates, inspect_recipe with a returned slug, or preview_schedule with a five-field numeric UTC cron expression. Send only these inputs. Keep code, URLs, personal data, credentials and private workflow settings out of planner calls. The planner cannot deploy, access accounts, fetch sites or create links. If unavailable, give local steps and label estimates.

- For laptop-off execution, confirm the timezone and adapt a bounded task. Preview the next runs and 30-day count. A daily 09:00 UTC job uses 0 9 * * *.
- For client handoff, show the owner what will be visible before sharing. Use synthetic examples and a separate confirmation for public sharing. Anyone with the link can read source, defaults and included samples.
- For change alerts, verify monitoring permission and target limits before any live read. Pick a stable selector. Explain that the first reading establishes a baseline. Configure Slack or Discord privately. Verify delivery on a controlled change.

CLI and browser accounts can differ. Verify results in the same account used to deploy. Uninstalling the plugin leaves existing Cloud schedules active.
