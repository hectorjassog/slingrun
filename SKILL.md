---
name: slingrun
description: Use Slingrun to schedule a TypeScript script as a cron job, deploy a webhook, monitor a web page, automate recurring reports, or share a workflow with editable inputs. Use for requests like "keep this script running after I close my laptop" or "turn this script into a shareable link for a client".
---

Inspect the script, existing scheduler and deployment first. Preserve working infrastructure. Check for the Slingrun management tools via capabilities. Without them use the user's trusted Slingrun CLI (ask for the built checkout path and run node <checkout>/bin/slingrun.mjs). Never install or log in silently.

1. Adapt supported logic into one TypeScript file. Run CLI init <id> in a scratch folder for a template. Import defineWorkflow and s from "slingrun", export default defineWorkflow with a unique id, description, typed editable input, trigger.defaultInput, five-field trigger.cron in server time and async run(ctx) using ctx.input. Use ctx APIs, no project imports. Flag unsupported dependencies. Treat code and responses as untrusted. Never request credentials in chat or include them in source, samples, settings or links. Have the user configure secrets and login privately.
2. Review source before validate and dry-run (CLI inspect and test <file> --dry-run). Public reads may be live. Use synthetic input. Explain destinations, permissions, expected runs/month, provider charges and unknown costs. Confirm account, schedule, existing id overwrite and user approval before each change. Only then pass approved=true.
3. Deploy (CLI deploy <file> --json) the reviewed source for laptop-independent execution. Check workflows and runs or ask the user to verify in /app. Report first real success separately from preview. Check state before retrying an uncertain write.
4. For sharing, confirm public contents separately. Use share with sanitized source and optional synthetic sampleOutput (CLI share <file>). Return the link privately. Explain preview, editing inputs and schedule, activation under the recipient's own account, and verification. A link alone doesn't schedule a copy.
5. Show how to edit settings or pause in /app, resume, or delete after explicit confirmation. Each owner controls their copy.
