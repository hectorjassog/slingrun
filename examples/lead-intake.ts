import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "lead-intake",
  description:
    "Micro-backend webhook for personal apps or landing pages: validates a lead, deduplicates by email in KV state, and sends an instant notification.",
  trigger: {
    webhook: true,
    mcp: true,
    defaultInput: {
      email: "founder@acme.dev",
      source: "landing-hero",
      note: "Interested in Slingrun Cloud beta",
      notifyEmail: "hector@slingrun.com",
    },
  },
  input: s.object({
    email: s.string().min(5).describe("Lead email address"),
    source: s.string().default("direct").describe("Acquisition source"),
    note: s.string().optional().describe("Optional message"),
    notifyEmail: s.string().min(5).describe("Owner email to notify"),
  }),
  output: s.object({
    accepted: s.boolean(),
    duplicate: s.boolean(),
    totalLeads: s.number(),
  }),
  async run({ input, state, email, log }) {
    const normalized = input.email.trim().toLowerCase();
    const seenKey = `lead:${normalized}`;
    const alreadySeen = await state.get<string>(seenKey);
    const total = (await state.get<number>("lead_count")) ?? 0;

    if (alreadySeen) {
      log("Duplicate lead ignored", { email: normalized });
      return { accepted: true, duplicate: true, totalLeads: total };
    }

    const nextTotal = total + 1;
    await state.set(seenKey, new Date().toISOString());
    await state.set("lead_count", nextTotal);

    await email.send({
      to: input.notifyEmail,
      subject: `[Slingrun] New lead #${nextTotal}: ${normalized}`,
      text: `Email: ${normalized}\nSource: ${input.source}\nNote: ${input.note ?? "(none)"}`,
    });

    log("Recorded new lead", { email: normalized, totalLeads: nextTotal });
    return { accepted: true, duplicate: false, totalLeads: nextTotal };
  },
});
