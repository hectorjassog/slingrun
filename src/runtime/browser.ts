import { isIP } from "node:net";

const MAX_HTML_BYTES = 2 * 1024 * 1024;

export type BrowserEngine = "playwright" | "fetch-lite";

export function assertSafeHttpUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Disallowed URL protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0") {
    throw new Error(`Blocked outbound request to private/loopback host: ${parsed.hostname}`);
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    const parts = host.split(".").map((p) => Number.parseInt(p, 10));
    if (
      parts[0] === 127 ||
      parts[0] === 10 ||
      parts[0] === 0 ||
      (parts[0] === 169 && parts[1] === 254) ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    ) {
      throw new Error(`Blocked outbound request to private/loopback host: ${parsed.hostname}`);
    }
  }
  if (
    ipVersion === 6 &&
    (host === "::1" || host === "::" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80"))
  ) {
    throw new Error(`Blocked outbound request to private/loopback host: ${parsed.hostname}`);
  }
  return parsed;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Lightweight zero-dependency CSS selector extractor for static HTML pages.
 * Supports tag (`title`, `h1`), `#id`, `.class`, `[attr="value"]`, and simple `tag.class`.
 */
export function extractBySelector(html: string, selector: string): string | null {
  const parts = selector.trim().split(/\s+/);
  const leaf = parts[parts.length - 1];
  if (!leaf) return null;

  // #id selector
  if (leaf.startsWith("#")) {
    const id = leaf.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`<([a-zA-Z0-9-]+)[^>]*\\bid=["']${id}["'][^>]*>([\\s\\S]*?)</\\1>`, "i");
    const m = html.match(re);
    return m ? stripTags(m[2]) : null;
  }

  // .class or tag.class selector
  if (leaf.includes(".")) {
    const [tagPart, classPart] = leaf.split(".");
    const tagPattern = tagPart ? tagPart.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "[a-zA-Z0-9-]+";
    const cls = classPart.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
      `<(${tagPattern})[^>]*\\bclass=["'][^"']*\\b${cls}\\b[^"']*["'][^>]*>([\\s\\S]*?)</\\1>`,
      "i",
    );
    const m = html.match(re);
    return m ? stripTags(m[2]) : null;
  }

  // [attr="value"] selector
  const attrMatch = leaf.match(/^([a-zA-Z0-9-]*)?\[([a-zA-Z0-9_-]+)=["']?([^"'\]]+)["']?\]$/);
  if (attrMatch) {
    const tagPattern = attrMatch[1] ? attrMatch[1] : "[a-zA-Z0-9-]+";
    const attrName = attrMatch[2].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const attrVal = attrMatch[3].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
      `<(${tagPattern})[^>]*\\b${attrName}=["']${attrVal}["'][^>]*>([\\s\\S]*?)</\\1>`,
      "i",
    );
    const m = html.match(re);
    return m ? stripTags(m[2]) : null;
  }

  // Plain tag selector (e.g. "title", "h1", "p")
  const tag = leaf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i");
  const m = html.match(re);
  return m ? stripTags(m[1]) : null;
}

interface PlaywrightLike {
  chromium: {
    launch(opts: { headless: boolean }): Promise<{
      newPage(): Promise<{
        route(
          pattern: string,
          handler: (route: { request(): { url(): string }; continue(): Promise<void>; abort(): Promise<void> }) => Promise<void>,
        ): Promise<void>;
        goto(url: string, opts: { waitUntil: string; timeout: number }): Promise<{ status(): number } | null>;
        content(): Promise<string>;
        locator(sel: string): { first(): { textContent(opts: { timeout: number }): Promise<string | null> } };
      }>;
      close(): Promise<void>;
    }>;
  };
}

async function tryLoadPlaywright(): Promise<PlaywrightLike | null> {
  for (const modName of ["playwright", "playwright-core"]) {
    try {
      const mod = (await import(modName)) as unknown as PlaywrightLike;
      if (mod?.chromium) return mod;
    } catch {
      // Optional dependency not installed
    }
  }
  return null;
}

async function fetchHtmlLite(
  url: string,
  signal: AbortSignal,
): Promise<{ html: string; status: number }> {
  const timeoutSignal = AbortSignal.timeout(10_000);
  const res = await fetch(url, {
    headers: { "user-agent": "slingrun-browser/0.3 (+https://slingrun.com)" },
    redirect: "error",
    signal: AbortSignal.any([signal, timeoutSignal]),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_HTML_BYTES) {
    throw new Error(`Browser HTML response exceeds ${MAX_HTML_BYTES} byte limit`);
  }
  return { html: buf.toString("utf-8"), status: res.status };
}

export async function runBrowserHtml(
  url: string,
  signal: AbortSignal,
): Promise<{ html: string; engine: BrowserEngine; status: number }> {
  assertSafeHttpUrl(url);
  const pw = await tryLoadPlaywright();
  if (pw) {
    const browser = await pw.chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.route("**/*", async (route) => {
        try {
          assertSafeHttpUrl(route.request().url());
          await route.continue();
        } catch {
          await route.abort();
        }
      });
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 10_000 });
      const html = await page.content();
      return { html: html.slice(0, MAX_HTML_BYTES), engine: "playwright", status: resp?.status() ?? 200 };
    } finally {
      await browser.close();
    }
  }
  const { html, status } = await fetchHtmlLite(url, signal);
  return { html, engine: "fetch-lite", status };
}

export async function runBrowserScrape(
  url: string,
  selectors: Record<string, string>,
  signal: AbortSignal,
): Promise<{ data: Record<string, string | null>; engine: BrowserEngine; status: number }> {
  assertSafeHttpUrl(url);
  const pw = await tryLoadPlaywright();
  if (pw) {
    const browser = await pw.chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.route("**/*", async (route) => {
        try {
          assertSafeHttpUrl(route.request().url());
          await route.continue();
        } catch {
          await route.abort();
        }
      });
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 10_000 });
      const data: Record<string, string | null> = {};
      for (const [key, sel] of Object.entries(selectors)) {
        try {
          const text = await page.locator(sel).first().textContent({ timeout: 2_500 });
          data[key] = text ? text.replace(/\s+/g, " ").trim() : null;
        } catch {
          data[key] = null;
        }
      }
      return { data, engine: "playwright", status: resp?.status() ?? 200 };
    } finally {
      await browser.close();
    }
  }

  const { html, status } = await fetchHtmlLite(url, signal);
  const data: Record<string, string | null> = {};
  for (const [key, sel] of Object.entries(selectors)) {
    data[key] = extractBySelector(html, sel);
  }
  return { data, engine: "fetch-lite", status };
}
