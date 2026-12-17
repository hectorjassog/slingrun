export type TemplateName =
  | "starter"
  | "price-watch"
  | "uptime-alert"
  | "hn-digest"
  | "lead-intake";

export const AVAILABLE_TEMPLATES: readonly TemplateName[] = [
  "price-watch",
  "uptime-alert",
  "hn-digest",
  "lead-intake",
  "starter",
];

export function renderTemplate(id: string, template: TemplateName): {
  source: string;
  defaultInput: Record<string, unknown>;
} {
  if (template === "price-watch") {
    return {
      defaultInput: { url: "https://example.com", selector: "h1" },
      source: `import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "${id}",
  description: "Watches a competitor pricing page and alerts Slack/Email ONLY when it changes.",
  trigger: {
    cron: "0 9 * * 1", // Every Monday at 9am
    webhook: true,
    mcp: true,
    defaultInput: {
      url: "https://example.com",
      selector: "h1",
    },
  },
  input: s.object({
    url: s.string().url().describe("Competitor pricing or target URL"),
    selector: s.string().min(1).describe("CSS selector (e.g. '.pricing-pro', '#price', 'h1')"),
  }),
  async run({ input, state, secrets, browser, notify, email, log }) {
    const { text, engine } = await browser.text(input.url, input.selector);
    if (!text) throw new Error(\`Selector "\${input.selector}" not found on \${input.url}\`);

    const key = \`last:\${input.url}:\${input.selector}\`;
    const previous = await state.get<string>(key);
    const changed = previous !== null && previous !== text;
    await state.set(key, text);

    log("Checked target", { engine, previous, current: text, changed });

    if (changed) {
      const msg = \`[Slingrun] \${input.url} (\${input.selector}) changed: "\${previous}" -> "\${text}"\`;
      const slackUrl = await secrets.get("SLACK_WEBHOOK_URL");
      if (slackUrl) {
        await notify.slack(slackUrl, msg);
      } else {
        await email.send({ to: "alerts@example.com", subject: "Price change detected", text: msg });
      }
    }

    return { url: input.url, previous, current: text, changed, engine };
  },
});
`,
    };
  }

  if (template === "uptime-alert") {
    return {
      defaultInput: { url: "https://slingrun.com/health" },
      source: `import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "${id}",
  description: "Monitors a URL/API and alerts Slack/Discord ONLY when status flips UP <-> DOWN.",
  trigger: {
    cron: "*/5 * * * *", // Every 5 minutes
    webhook: true,
    mcp: true,
    defaultInput: {
      url: "https://slingrun.com/health",
    },
  },
  input: s.object({
    url: s.string().url().describe("Healthcheck URL to monitor"),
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
    const prevOk = await state.get<boolean>(\`up:\${input.url}\`);
    const flipped = prevOk !== null && prevOk !== ok;
    await state.set(\`up:\${input.url}\`, ok);

    log("Checked uptime", { url: input.url, ok, status, latencyMs, flipped });

    if (flipped) {
      const msg = ok
        ? \`[RECOVERED] \${input.url} is back UP (HTTP \${status}, \${latencyMs}ms)\`
        : \`[DOWN] \${input.url} failed healthcheck (HTTP \${status})\`;
      const slackUrl = await secrets.get("SLACK_WEBHOOK_URL");
      const discordUrl = await secrets.get("DISCORD_WEBHOOK_URL");
      if (slackUrl) await notify.slack(slackUrl, msg);
      if (discordUrl) await notify.discord(discordUrl, msg);
    }

    return { url: input.url, ok, status, latencyMs, flipped };
  },
});
`,
    };
  }

  if (template === "hn-digest") {
    return {
      defaultInput: { query: "mcp", minPoints: 20 },
      source: `import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "${id}",
  description: "Watches Hacker News for a keyword and alerts ONLY on brand-new stories.",
  trigger: {
    cron: "0 9 * * *",
    webhook: true,
    mcp: true,
    defaultInput: { query: "mcp", minPoints: 20 },
  },
  input: s.object({
    query: s.string().min(1).describe("Keyword to track on Hacker News"),
    minPoints: s.number().min(0).default(20),
  }),
  async run({ input, state, secrets, http, notify, log }) {
    const res = await http.fetch(
      \`https://hn.algolia.com/api/v1/search_by_date?tags=story&query=\${encodeURIComponent(input.query)}&hitsPerPage=15\`,
    );
    const { hits } = res.json<{ hits: Array<{ objectID: string; title: string; url: string | null; points: number }> }>();
    const key = \`seen:\${input.query.toLowerCase()}\`;
    const seen = new Set((await state.get<string[]>(key)) ?? []);

    const fresh = hits
      .filter((h) => (h.points ?? 0) >= input.minPoints && !seen.has(h.objectID))
      .map((h) => ({
        id: h.objectID,
        title: h.title,
        url: h.url || \`https://news.ycombinator.com/item?id=\${h.objectID}\`,
        points: h.points ?? 0,
      }));

    for (const st of fresh) seen.add(st.id);
    await state.set(key, Array.from(seen).slice(-200));

    if (fresh.length > 0) {
      const slackUrl = await secrets.get("SLACK_WEBHOOK_URL");
      const text = fresh.map((st) => \`• [\${st.points} pts] \${st.title} — \${st.url}\`).join("\\n");
      if (slackUrl) await notify.slack(slackUrl, \`New HN posts for "\${input.query}":\\n\${text}\`);
    }

    log("Checked HN", { query: input.query, newCount: fresh.length });
    return { query: input.query, newCount: fresh.length, stories: fresh };
  },
});
`,
    };
  }

  if (template === "lead-intake") {
    return {
      defaultInput: { email: "founder@acme.dev", source: "landing" },
      source: `import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "${id}",
  description: "Zero-backend webhook endpoint for waitlists & contact forms with deduplication.",
  trigger: {
    webhook: true,
    mcp: true,
    defaultInput: { email: "founder@acme.dev", source: "landing" },
  },
  input: s.object({
    email: s.string().min(5).describe("Lead email"),
    source: s.string().default("direct"),
  }),
  async run({ input, state, secrets, notify, log }) {
    const normalized = input.email.trim().toLowerCase();
    const seen = await state.get<string>(\`lead:\${normalized}\`);
    const total = (await state.get<number>("lead_count")) ?? 0;
    if (seen) return { accepted: true, duplicate: true, totalLeads: total };

    const nextTotal = total + 1;
    await state.set(\`lead:\${normalized}\`, new Date().toISOString());
    await state.set("lead_count", nextTotal);

    const slackUrl = await secrets.get("SLACK_WEBHOOK_URL");
    if (slackUrl) {
      await notify.slack(slackUrl, \`New lead #\${nextTotal}: \${normalized} (via \${input.source})\`);
    }
    log("Captured lead", { email: normalized, totalLeads: nextTotal });
    return { accepted: true, duplicate: false, totalLeads: nextTotal };
  },
});
`,
    };
  }

  return {
    defaultInput: { target: "hello-slingrun" },
    source: `import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "${id}",
  description: "Deterministic workflow generated by Slingrun",
  trigger: {
    webhook: true,
    mcp: true,
    defaultInput: {
      target: "hello-slingrun",
    },
  },
  input: s.object({
    target: s.string().min(1).describe("Input value to process"),
  }),
  output: s.object({
    target: s.string(),
    previous: s.string().optional(),
    changed: s.boolean(),
  }),
  async run({ input, state, log }) {
    const previous = await state.get<string>("last_target");
    await state.set("last_target", input.target);
    log("Processed target", { target: input.target, previous });
    return {
      target: input.target,
      ...(previous !== null ? { previous } : {}),
      changed: previous !== input.target,
    };
  },
});
`,
  };
}
