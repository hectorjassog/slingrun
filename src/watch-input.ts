// Keep the catalog metadata and the standalone workflow source in sync.
export const PRICE_INPUT = { url: "https://slingrun.com", selector: "#cloud h3" };

export const WATCH_TEXT_CHECK = `const { text, engine, status } = await browser.text(input.url, input.selector);
    if (status < 200 || status >= 300) throw new Error("Target returned HTTP " + status + " for " + input.url);
    if (!text?.trim()) {
      const hint = engine === "fetch-lite"
        ? " fetch-lite reads static HTML. For JavaScript-rendered pages, install Playwright and Chromium locally."
        : "";
      throw new Error("Selector " + input.selector + " matched no text on " + input.url + "." + hint);
    }`;
