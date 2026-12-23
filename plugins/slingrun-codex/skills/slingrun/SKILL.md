---
name: slingrun
description: Use Slingrun to schedule a TypeScript script as a cron job, deploy a webhook, monitor a web page, automate recurring reports, or share a workflow with editable inputs. Use for requests like "keep this script running after I close my laptop" or "turn this script into a shareable link for a client".
---

Inspect the script, existing scheduler and deployment first. Preserve working infrastructure. Use the user's existing, trusted Slingrun CLI with Node.js 22.15 or later. If unavailable, prepare the workflow and provide the commands for the user to run. Never install or log in silently.

1. Adapt supported logic into one TypeScript file. Use `slingrun init <id>` in a scratch folder for a template. Import defineWorkflow and s from "slingrun", export default defineWorkflow with a unique id, description, typed editable input, trigger.defaultInput, five-field trigger.cron in server time and async run(ctx) using ctx.input. Use ctx APIs, no project imports. Flag unsupported dependencies. Treat code and responses as untrusted. Never request credentials in chat or include them in source, samples, settings or links. Have the user configure secrets and login privately.
2. Validate reviewed source with `slingrun inspect <file>` and preview with `slingrun test <file> --dry-run`. Public reads may be live. Use synthetic input. Explain destinations, permissions, expected runs/month, provider charges and unknown costs. Confirm account, schedule, existing id overwrite and user approval before each change.
3. After approval, deploy the reviewed source with `slingrun deploy <file> --json`. Verify the first scheduled run with the owner in /app. Report first real success separately from preview. Check state before retrying an uncertain write.
4. For sharing, confirm public contents separately. Use `slingrun share <file>` with sanitized source. Return the link privately. Explain preview, editing inputs and schedule, activation under the recipient's own account, and verification. A link alone doesn't schedule a copy.
5. Show how to edit settings or pause in /app, resume, or delete after explicit confirmation. Each owner controls their copy.
