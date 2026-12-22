import { STARTERS } from "./starters.ts";
import { PRICE_INPUT, WATCH_TEXT_CHECK } from "../watch-input.ts";

export interface PublicRecipe {
  slug: string;
  name: string;
  category: "watcher" | "radar" | "monitor" | "tracker" | "report" | "client";
  tagline: string;
  description: string;
  schedule: string;
  primitives: string[];
  defaultInput: Record<string, unknown>;
  source: string;
}

export const DIRECTORY_RECIPES: readonly PublicRecipe[] = [
  {
    slug: "ai-pricing-watch",
    name: "AI API Pricing Watcher",
    category: "watcher",
    tagline: "Diffs any AI provider pricing page and pings Slack/Discord only when numbers change.",
    description:
      "Checks a public pricing page on a schedule, diffs the extracted text against persistent KV state, and sends a Slack or Discord alert only when a real change occurs — burning 0 AI tokens per run.",
    schedule: "0 9 * * *",
    primitives: ["ctx.browser", "ctx.state", "ctx.secrets", "ctx.notify"],
    defaultInput: PRICE_INPUT,
    source: `import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "ai-pricing-watch",
  description: "Watches a pricing page selector and alerts Slack/Discord only when it changes.",
  trigger: {
    cron: "0 9 * * *",
    webhook: true,
    mcp: true,
    defaultInput: ${JSON.stringify(PRICE_INPUT)},
  },
  input: s.object({
    url: s.string().url(),
    selector: s.string().min(1),
  }),
  async run({ input, state, secrets, browser, notify, log }) {
    ${WATCH_TEXT_CHECK}
    const key = \`watch:\${input.url}::\${input.selector}\`;
    const previous = await state.get<string>(key);

    const changed = previous !== null && previous !== text;
    if (changed) {
      const msg = \`[slingrun] Change detected on \${input.url} (\${input.selector}):\\nBefore: \${previous}\\nAfter:  \${text}\`;
      const slack = await secrets.get("SLACK_WEBHOOK_URL");
      const discord = await secrets.get("DISCORD_WEBHOOK_URL");
      if (slack) await notify.slack(slack, msg);
      if (discord) await notify.discord(discord, msg);
    }
    await state.set(key, text);

    log("Checked target", { url: input.url, engine, changed });
    return { url: input.url, selector: input.selector, engine, previous, current: text, changed };
  },
});
`,
  },
  {
    slug: "hn-radar",
    name: "Hacker News Brand & Keyword Radar",
    category: "radar",
    tagline: "Polls Hacker News for your brand or keyword and alerts only on brand-new stories.",
    description:
      "Queries the Hacker News Algolia API on a schedule, deduplicates seen story IDs in persistent KV state, and pings Slack or Discord only when fresh stories cross your point threshold.",
    schedule: "0 * * * *",
    primitives: ["ctx.http", "ctx.state", "ctx.secrets", "ctx.notify"],
    defaultInput: {
      query: "mcp",
      minPoints: 15,
    },
    source: `import { defineWorkflow, s } from "slingrun";

interface HnHit {
  objectID: string;
  title: string | null;
  url: string | null;
  points: number | null;
}

export default defineWorkflow({
  id: "hn-radar",
  description: "Returns only brand-new Hacker News stories matching a keyword since the last check.",
  trigger: {
    cron: "0 * * * *",
    webhook: true,
    mcp: true,
    defaultInput: { query: "mcp", minPoints: 15 },
  },
  input: s.object({
    query: s.string().min(1),
    minPoints: s.number().min(0).default(15),
  }),
  async run({ input, state, secrets, http, notify, log }) {
    const endpoint = \`https://hn.algolia.com/api/v1/search_by_date?tags=story&query=\${encodeURIComponent(input.query)}\`;
    const res = await http.fetch(endpoint);
    const data = res.json<{ hits?: HnHit[] }>();
    const seenKey = \`hn-seen:\${input.query.toLowerCase()}\`;
    const seen = new Set((await state.get<string[]>(seenKey)) ?? []);

    const fresh = (data.hits ?? [])
      .filter((h) => (h.points ?? 0) >= input.minPoints && !seen.has(h.objectID))
      .map((h) => ({
        id: h.objectID,
        title: h.title ?? "(untitled)",
        points: h.points ?? 0,
        link: h.url ?? \`https://news.ycombinator.com/item?id=\${h.objectID}\`,
      }));

    if (fresh.length > 0) {
      const lines = fresh.slice(0, 5).map((f) => \`• [\${f.points} pts] \${f.title} — \${f.link}\`).join("\\n");
      const msg = \`[hn-radar] \${fresh.length} new HN match(es) for "\${input.query}":\\n\${lines}\`;
      const slack = await secrets.get("SLACK_WEBHOOK_URL");
      const discord = await secrets.get("DISCORD_WEBHOOK_URL");
      if (slack) await notify.slack(slack, msg);
      if (discord) await notify.discord(discord, msg);
    }

    for (const item of fresh) seen.add(item.id);
    await state.set(seenKey, [...seen].slice(-300));

    log("Polled Hacker News", { query: input.query, newCount: fresh.length });
    return { query: input.query, newCount: fresh.length, stories: fresh.slice(0, 10) };
  },
});
`,
  },
  {
    slug: "competitor-watch",
    name: "Competitor Pricing & Changelog Monitor",
    category: "watcher",
    tagline: "Monitors any competitor URL + CSS selector every Monday and alerts only on real diffs.",
    description:
      "Built for indie founders and product teams: tracks a competitor pricing tier, feature list, or changelog headline without noisy screenshot alerts.",
    schedule: "0 9 * * 1",
    primitives: ["ctx.browser", "ctx.state", "ctx.secrets", "ctx.notify"],
    defaultInput: PRICE_INPUT,
    source: `import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "competitor-watch",
  description: "Checks a competitor page CSS selector and pings Slack/Discord only on changes.",
  trigger: {
    cron: "0 9 * * 1",
    webhook: true,
    mcp: true,
    defaultInput: ${JSON.stringify(PRICE_INPUT)},
  },
  input: s.object({
    url: s.string().url(),
    selector: s.string().min(1),
  }),
  async run({ input, state, secrets, browser, notify, log }) {
    ${WATCH_TEXT_CHECK}
    const key = \`competitor:\${input.url}::\${input.selector}\`;
    const previous = await state.get<string>(key);

    const changed = previous !== null && previous !== text;
    if (changed) {
      const msg = \`[competitor-watch] Update on \${input.url}\\nOld: \${previous}\\nNew: \${text}\`;
      const slack = await secrets.get("SLACK_WEBHOOK_URL");
      const discord = await secrets.get("DISCORD_WEBHOOK_URL");
      if (slack) await notify.slack(slack, msg);
      if (discord) await notify.discord(discord, msg);
    }
    await state.set(key, text);

    log("Checked competitor", { url: input.url, changed, engine });
    return { url: input.url, selector: input.selector, previous, current: text, changed };
  },
});
`,
  },
  {
    slug: "uptime-alert",
    name: "Endpoint & MCP Health Monitor",
    category: "monitor",
    tagline: "Checks HTTP status & latency every 5m, alerting only on UP <-> DOWN transitions.",
    description:
      "State-aware health check that avoids alert fatigue: pings Slack or Discord when your API, site, or MCP server flips down — and again when it recovers.",
    schedule: "*/5 * * * *",
    primitives: ["ctx.http", "ctx.state", "ctx.secrets", "ctx.notify"],
    defaultInput: {
      url: "https://slingrun.com/health",
      expectStatus: 200,
    },
    source: `import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "uptime-alert",
  description: "Monitors an HTTP endpoint and alerts only on state transitions (UP <-> DOWN).",
  trigger: {
    cron: "*/5 * * * *",
    webhook: true,
    mcp: true,
    defaultInput: { url: "https://slingrun.com/health", expectStatus: 200 },
  },
  input: s.object({
    url: s.string().url(),
    expectStatus: s.number().min(100).max(599).default(200),
  }),
  async run({ input, state, secrets, http, notify, log }) {
    const t0 = Date.now();
    let status = 0;
    let ok = false;
    let error: string | null = null;

    try {
      const res = await http.fetch(input.url);
      status = res.status;
      ok = status === input.expectStatus;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    const latencyMs = Date.now() - t0;
    const key = \`uptime:\${input.url}\`;
    const prev = await state.get<{ ok: boolean }>(key);

    const flipped = prev !== null && prev.ok !== ok;
    if (flipped) {
      const msg = ok
        ? \`[uptime-alert] RECOVERED: \${input.url} is back UP (HTTP \${status}, \${latencyMs}ms)\`
        : \`[uptime-alert] DOWN: \${input.url} failed (HTTP \${status}\${error ? \`, \${error}\` : ""})\`;
      const slack = await secrets.get("SLACK_WEBHOOK_URL");
      const discord = await secrets.get("DISCORD_WEBHOOK_URL");
      if (slack) await notify.slack(slack, msg);
      if (discord) await notify.discord(discord, msg);
    }
    await state.set(key, { ok, status, latencyMs, checkedAt: new Date().toISOString() });

    log("Health check complete", { url: input.url, ok, status, latencyMs, flipped });
    return { url: input.url, ok, status, latencyMs, flipped, error };
  },
});
`,
  },
  {
    slug: "github-releases",
    name: "GitHub Release & Star Delta Tracker",
    category: "tracker",
    tagline: "Tracks new releases and star count deltas for any public GitHub repo.",
    description:
      "Fetches repo metadata and the latest release from the GitHub API, compares against KV state, and alerts Slack/Discord whenever a new release ships.",
    schedule: "0 10 * * *",
    primitives: ["ctx.http", "ctx.state", "ctx.secrets", "ctx.notify"],
    defaultInput: {
      repo: "hectorjassog/slingrun",
    },
    source: `import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "github-releases",
  description: "Tracks star deltas and alerts when a GitHub repository publishes a new release.",
  trigger: {
    cron: "0 10 * * *",
    webhook: true,
    mcp: true,
    defaultInput: { repo: "hectorjassog/slingrun" },
  },
  input: s.object({
    repo: s.string().min(3),
  }),
  async run({ input, state, secrets, http, notify, log }) {
    const headers = { "user-agent": "slingrun-watcher", accept: "application/vnd.github+json" };
    const repoRes = await http.fetch(\`https://api.github.com/repos/\${input.repo}\`, { headers });
    const repoData = repoRes.json<{ stargazers_count?: number; html_url?: string }>();
    const stars = repoData.stargazers_count ?? 0;

    let latestTag: string | null = null;
    try {
      const relRes = await http.fetch(\`https://api.github.com/repos/\${input.repo}/releases/latest\`, { headers });
      if (relRes.status === 200) {
        latestTag = relRes.json<{ tag_name?: string }>().tag_name ?? null;
      }
    } catch {
      // No releases published yet
    }

    const key = \`gh:\${input.repo.toLowerCase()}\`;
    const prev = await state.get<{ stars: number; latestTag: string | null }>(key);

    const starDelta = prev ? stars - prev.stars : 0;
    const newRelease = latestTag !== null && prev !== null && prev.latestTag !== latestTag;

    if (newRelease) {
      const msg = \`[github-releases] \${input.repo} shipped \${latestTag}! (\${stars} stars)\`;
      const slack = await secrets.get("SLACK_WEBHOOK_URL");
      const discord = await secrets.get("DISCORD_WEBHOOK_URL");
      if (slack) await notify.slack(slack, msg);
      if (discord) await notify.discord(discord, msg);
    }
    await state.set(key, { stars, latestTag });

    log("Checked GitHub repo", { repo: input.repo, stars, starDelta, latestTag, newRelease });
    return { repo: input.repo, stars, starDelta, latestTag, newRelease };
  },
});
`,
  },
];

// Preserve the reviewed MCP catalog while expanding web and CLI discovery.
export const PUBLIC_RECIPES = [...DIRECTORY_RECIPES, ...STARTERS];

export function getPublicRecipe(slug: string): PublicRecipe | undefined {
  return PUBLIC_RECIPES.find((r) => r.slug === slug);
}
