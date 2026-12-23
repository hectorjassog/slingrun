# Slingrun

Turn a TypeScript script into a scheduled workflow or a link a client can configure. The Slingrun skill guides your assistant through reviewing the script, choosing editable inputs, previewing a run, estimating costs and asking for approval before deployment.

Try “Keep this script running every weekday after I close my laptop” or “Turn this script into a shareable link for a client.”

## Getting started

Open the project containing your script. Use an existing Slingrun CLI with Node.js 22.15 or later. Sign in privately for Cloud operations. The skill contains instructions only and grants no account access. If the CLI is unavailable, your assistant can prepare the workflow and show you the commands to run.

With your approval, deployment sends workflow source and settings to [Slingrun Cloud](https://slingrun.com). Cloud retains deployed workflows and state while your account is active and records execution logs and results. Review any external services your workflow contacts before preview or deployment.

Review code before running it. Previews can make live public reads. Sharing exposes the workflow source to anyone with the link, so remove credentials and use synthetic examples. Recipients activate their own copies. Each owner can verify runs, change settings and pause their schedule in the [dashboard](https://slingrun.com/app).

[Support](https://github.com/hectorjassog/slingrun/issues) · [Privacy](https://slingrun.com/privacy) · [Terms](https://slingrun.com/terms)
