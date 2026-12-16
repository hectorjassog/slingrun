import { defineWorkflow, s } from "../src/sdk/index.ts";

export default defineWorkflow({
  id: "github-stars",
  description:
    "Tracks a GitHub repository's star count and computes the delta since the last check.",
  trigger: {
    cron: "0 8 * * *",
    webhook: true,
    mcp: true,
    defaultInput: { repo: "hectorjassog/slingrun" },
  },
  input: s.object({
    repo: s.string().describe("Repository in owner/name format"),
  }),
  async run({ input, state, http, log }) {
    const res = await http.fetch(`https://api.github.com/repos/${input.repo}`, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "slingrun/0.1.0",
      },
    });
    if (!res.ok) {
      throw new Error(`GitHub API returned ${res.status} for ${input.repo}`);
    }

    const data = res.json<{ stargazers_count: number; forks_count: number }>();
    const stars = data.stargazers_count;
    const prevStars = await state.get<number>(`stars:${input.repo}`);
    const delta = prevStars === null ? 0 : stars - prevStars;

    await state.set(`stars:${input.repo}`, stars);
    log("Tracked GitHub stars", { repo: input.repo, stars, delta });

    return {
      repo: input.repo,
      stars,
      forks: data.forks_count,
      previousStars: prevStars,
      delta,
    };
  },
});
