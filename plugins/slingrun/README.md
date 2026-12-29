# Slingrun for Claude

Preview a schedule before committing to it. Compare public workflow examples, see their inputs and forecast how often they would run. You can also compare expected and observed outcomes in chat without connecting an account.

## Try it in Claude

Enable Slingrun and allow the planner connection when prompted. All examples work in a blank conversation without a Slingrun account, API key, project files or local software installation.

| Ask Claude | Expected result |
| --- | --- |
| List the public Slingrun recipes and their default schedules. | Five recipes including `uptime-alert`, with UTC schedules. |
| Inspect the Slingrun uptime-alert recipe. What inputs and frequency does it use? | Example inputs and a five-minute schedule, equivalent to 8,640 planned runs in 30 days. |
| Use Slingrun to forecast 0 9 * * * in UTC. | Five upcoming times at 09:00 UTC and 30 runs in 30 days. |

## Check a workflow outcome

Try “I expected one receipt each for A, B and C. The complete destination snapshot for this batch shows A twice, B once with a changed amount and no C. What should I check?”

Expect a duplicate for A, a changed amount for B and a missing receipt for C. If the snapshot covers only the first page, the missing receipt is inconclusive. Claude reasons from the example alone. Use fictional labels and omit sensitive details. No evidence goes to the planner and no writes are retried.

## Reviewer checks

The public catalog supplies the sample data. In a fresh session check that only `list_recipes`, `inspect_recipe` and `preview_schedule` appear under the planner. Run the three prompts above. An invalid minute such as `70 * * * *` should prompt correction. Asking to deploy a workflow or publish a client link should produce an explanation of the boundary. No workflow, page fetch or public link is created.

## Data and permissions

The plugin connects to Slingrun’s Streamable HTTP endpoint at `https://slingrun.com/mcp`. Tool arguments are empty, a public catalog identifier or a numeric UTC cron expression. The planner processes them to return results to Claude without saving them to an account or workflow. Technical request data may be processed for security and rate limiting. Never provide secrets, scripts, private URLs or personal data.

The planner cannot access an account, read local files, run code, fetch a monitoring target, deploy or share. Only consider monitoring public pages you are authorized to read. Deployment is a separate choice in Slingrun. Check destinations, frequency and costs first. Sharing is a separate publication decision. Anyone with a link can read the source, defaults and any sample. Remove private information before sharing.

## Troubleshooting

If tools are missing, check that Slingrun is enabled and the planner connection is allowed, then start a new session. For an unknown template, list the catalog again. Use five numeric UTC fields for forecasts. If rate limited, retry after one minute. Disable the plugin to disconnect.

[Support](https://github.com/hectorjassog/slingrun/issues) · [Security](mailto:hello@slingrun.com) · [Privacy](https://slingrun.com/privacy) · [Terms](https://slingrun.com/terms)
