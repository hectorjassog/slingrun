import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "uptime-alert",
  description:
    "Checks if a site or API is up and alerts Slack/Discord ONLY when status flips UP <-> DOWN.",
  trigger: {
    cron: "*/5 * * * *",
    webhook: true,
    mcp: true,
    defaultInput: {
      url: "https://slingrun.com/health",
    },
  },
  input: s.object({
    url: s.string().url().describe("Target healthcheck URL"),
  }),
  output: s.object({
    url: s.string(),
    ok: s.boolean(),
    status: s.number(),
    latencyMs: s.number(),
    flipped: s.boolean(),
  }),
  async run({ input, state, secrets, http, notify, log }) {
    const start = Date.now();
    let status = 0;
    let ok = false;
    try {
      const res = await http.fetch(input.url);
      status = res.status;
      ok = res.ok;
    } catch {
      ok = false;
    }
    const latencyMs = Date.now() - start;
    const prevOk = await state.get<boolean>(`up:${input.url}`);
    const flipped = prevOk !== null && prevOk !== ok;
    await state.set(`up:${input.url}`, ok);

    log("Checked uptime", { url: input.url, ok, status, latencyMs, flipped });

    if (flipped) {
      const msg = ok
        ? `[RECOVERED] ${input.url} is back UP (HTTP ${status}, ${latencyMs}ms)`
        : `[DOWN] ${input.url} failed healthcheck (HTTP ${status})`;
      const slackUrl = await secrets.get("SLACK_WEBHOOK_URL");
      const discordUrl = await secrets.get("DISCORD_WEBHOOK_URL");
      if (slackUrl) await notify.slack(slackUrl, msg);
      if (discordUrl) await notify.discord(discordUrl, msg);
    }

    return { url: input.url, ok, status, latencyMs, flipped };
  },
});
