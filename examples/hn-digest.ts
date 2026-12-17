import { defineWorkflow, s } from "slingrun";

interface HnHit {
  objectID: string;
  title: string;
  url: string | null;
  points: number;
  author: string;
}

export default defineWorkflow({
  id: "hn-digest",
  description:
    "Monitors Hacker News for a keyword, deduplicates seen stories in KV state, and emails only brand-new matches.",
  trigger: {
    cron: "0 9 * * *",
    webhook: true,
    mcp: true,
    defaultInput: {
      query: "mcp",
      minPoints: 20,
      notifyEmail: "alerts@slingrun.com",
    },
  },
  input: s.object({
    query: s.string().min(1).describe("Keyword to search on Hacker News"),
    minPoints: s.number().min(0).default(20).describe("Minimum HN points threshold"),
    notifyEmail: s.string().min(3).describe("Email recipient for new matches"),
  }),
  output: s.object({
    query: s.string(),
    newCount: s.number(),
    stories: s.array(
      s.object({
        id: s.string(),
        title: s.string(),
        url: s.string(),
        points: s.number(),
      }),
    ),
  }),
  async run({ input, state, http, email, log }) {
    const endpoint = `https://hn.algolia.com/api/v1/search_by_date?tags=story&query=${encodeURIComponent(input.query)}&hitsPerPage=15`;
    const res = await http.fetch(endpoint);
    if (!res.ok) {
      throw new Error(`HN Algolia API returned HTTP ${res.status}`);
    }

    const payload = res.json<{ hits: HnHit[] }>();
    const stateKey = `seen:${input.query.toLowerCase()}`;
    const seen = new Set((await state.get<string[]>(stateKey)) ?? []);

    const fresh = payload.hits
      .filter((h) => (h.points ?? 0) >= input.minPoints && !seen.has(h.objectID))
      .map((h) => ({
        id: h.objectID,
        title: h.title,
        url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
        points: h.points ?? 0,
      }));

    for (const story of fresh) seen.add(story.id);
    // Keep last 200 seen IDs bounded in state
    await state.set(stateKey, Array.from(seen).slice(-200));

    if (fresh.length > 0) {
      const lines = fresh.map((st) => `- [${st.points} pts] ${st.title}\n  ${st.url}`);
      await email.send({
        to: input.notifyEmail,
        subject: `[Slingrun] ${fresh.length} new HN post(s) for "${input.query}"`,
        text: lines.join("\n\n"),
      });
    }

    log("Checked HN digest", { query: input.query, newCount: fresh.length });
    return {
      query: input.query,
      newCount: fresh.length,
      stories: fresh,
    };
  },
});
