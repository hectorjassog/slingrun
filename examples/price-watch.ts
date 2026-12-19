import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "price-watch",
  description:
    "Scrapes a CSS selector from a web page via ctx.browser, diffs against persisted state, and sends an email alert only when it changes.",
  trigger: {
    cron: "0 9 * * 1",
    webhook: true,
    mcp: true,
    defaultInput: {
      url: "https://slingrun.com",
      selector: "#cloud h3",
      notifyEmail: "alerts@slingrun.com",
    },
  },
  input: s.object({
    url: s.string().url().describe("Target URL to monitor"),
    selector: s.string().min(1).describe("CSS selector to extract (e.g. 'h1', '.pricing-pro', '#price')"),
    notifyEmail: s.string().min(3).describe("Email address to notify on change"),
  }),
  async run({ input, state, browser, email, log }) {
    const page = await browser.text(input.url, input.selector);
    if (page.status < 200 || page.status >= 300) throw new Error(`Target returned HTTP ${page.status}`);
    if (!page.text) {
      throw new Error(`Selector "${input.selector}" matched no text on ${input.url}`);
    }

    const stateKey = `last:${input.url}:${input.selector}`;
    const previousValue = await state.get<string>(stateKey);
    const changed = previousValue !== null && previousValue !== page.text;

    await state.set(stateKey, page.text);
    log("Scraped target selector", {
      url: input.url,
      selector: input.selector,
      engine: page.engine,
      previousValue,
      currentValue: page.text,
      changed,
    });

    let notification = null;
    if (changed) {
      notification = await email.send({
        to: input.notifyEmail,
        subject: `[Slingrun] Change detected on ${input.url}`,
        text: `Selector: ${input.selector}\nPrevious: ${previousValue}\nCurrent: ${page.text}`,
      });
    }

    return {
      url: input.url,
      selector: input.selector,
      engine: page.engine,
      previousValue,
      currentValue: page.text,
      changed,
      notification,
    };
  },
});
