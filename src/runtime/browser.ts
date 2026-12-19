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

type ElementTest = (tag: string, attrs: Map<string, string>) => boolean;

function simpleSelector(part: string): ElementTest | null {
  const attr = part.match(/^([\w-]*)\[([\w-]+)=["']?([^"'\]]+)["']?\]$/);
  if (attr) return (tag, attrs) =>
    (!attr[1] || attr[1].toLowerCase() === tag) && attrs.get(attr[2].toLowerCase()) === attr[3];

  const simple = part.match(/^([\w-]*)(?:([.#])([\w-]+))?$/);
  if (!simple || !part) return null;
  const [, name, kind, value] = simple;
  return (tag, attrs) => {
    if (name && name.toLowerCase() !== tag) return false;
    if (kind === "#") return attrs.get("id") === value;
    if (kind === ".") return !!attrs.get("class")?.split(/\s+/).includes(value);
    return true;
  };
}

const VOID_TAGS = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));

/** Static HTML subset: simple tags, IDs, classes, exact attributes and descendants. */
export function extractBySelector(html: string, selector: string): string | null {
  const parts = selector.trim().split(/\s+/).map(simpleSelector);
  if (parts.some((test) => !test)) return null;

  // Remove raw text before tokenizing: scripts can contain complete, fake HTML elements.
  const markup = html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|noscript|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");
  const stack: { tag: string; matched: number }[] = [];
  const chunks: string[] = [];
  let depth = 0;
  for (const match of markup.matchAll(/<\/?[a-zA-Z][\w:-]*(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>|[^<]+|</g)) {
    const token = match[0];
    const element = token.match(/^<(\/?)([\w:-]+)/);
    if (!element) {
      if (depth) chunks.push(token);
      continue;
    }
    const tag = element[2].toLowerCase();
    if (element[1]) {
      const index = stack.findLastIndex((entry) => entry.tag === tag);
      if (index < 0) continue;
      stack.length = index;
      if (depth && index < depth) break;
      continue;
    }
    if (VOID_TAGS.has(tag)) continue;
    let matched = stack.at(-1)?.matched ?? 0;
    if (!depth) {
      const attrs = new Map<string, string>();
      for (const a of token.matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
        attrs.set(a[1].toLowerCase(), a[2] ?? a[3] ?? a[4]);
      }
      if (parts[matched]?.(tag, attrs)) matched++;
      if (matched === parts.length) depth = stack.length + 1;
    }
    stack.push({ tag, matched });
  }
  return decodeHtmlEntities(chunks.join(" ")).replace(/\s+/g, " ").trim() || null;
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
          data[key] = text?.replace(/\s+/g, " ").trim() || null;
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
