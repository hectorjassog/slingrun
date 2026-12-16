import { defineWorkflow, s } from "../src/sdk/index.ts";

export default defineWorkflow({
  id: "price-watch",
  description:
    "Fetches a web page, extracts a price or pattern, diffs against persisted state, and alerts via email only when it changes.",
  trigger: {
    cron: "0 9 * * 1",
    webhook: true,
    mcp: true,
    defaultInput: {
      url: "https://example.com",
      pattern: "<title>(.*?)</title>",
      notifyEmail: "alerts@slingrun.com",
    },
  },
  input: s.object({
    url: s.string().url().describe("Target URL to monitor"),
    pattern: s.string().describe("Regex with one capture group to extract the watched value"),
    notifyEmail: s.string().describe("Email address to notify on change"),
  }),
  async run({ input, state, http, email, log }) {
    const res = await http.fetch(input.url);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${input.url}`);
    }

    const match = res.text.match(new RegExp(input.pattern, "i"));
    const currentValue = match?.[1]?.trim() ?? null;
    if (!currentValue) {
      throw new Error(`Pattern "${input.pattern}" did not match response from ${input.url}`);
    }

    const stateKey = `last:${input.url}`;
    const previousValue = await state.get<string>(stateKey);
    const changed = previousValue !== null && previousValue !== currentValue;

    await state.set(stateKey, currentValue);
    log("Checked target page", { url: input.url, previousValue, currentValue, changed });

    let notification = null;
    if (changed) {
      notification = await email.send({
        to: input.notifyEmail,
        subject: `[Slingrun] Change detected on ${input.url}`,
        text: `Previous: ${previousValue}\nCurrent: ${currentValue}`,
      });
    }

    return {
      url: input.url,
      previousValue,
      currentValue,
      changed,
      notification,
    };
  },
});
