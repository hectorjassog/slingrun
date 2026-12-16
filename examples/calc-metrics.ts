import { defineWorkflow, s } from "../src/sdk/index.ts";

export default defineWorkflow({
  id: "calc-metrics",
  description:
    "Deterministic SaaS unit economics calculator (LTV, LTV:CAC ratio, payback months, and gross margin). Ideal as a zero-hallucination MCP tool.",
  trigger: {
    webhook: true,
    mcp: true,
    defaultInput: {
      arpuMonthly: 49,
      grossMarginPct: 82,
      monthlyChurnPct: 3.5,
      cac: 320,
    },
  },
  input: s.object({
    arpuMonthly: s.number().describe("Monthly average revenue per user in USD"),
    grossMarginPct: s.number().describe("Gross margin percentage (0-100)").default(80),
    monthlyChurnPct: s.number().describe("Monthly logo churn percentage (e.g. 3.5)"),
    cac: s.number().describe("Customer acquisition cost in USD"),
  }),
  async run({ input, state, log }) {
    if (input.monthlyChurnPct <= 0) {
      throw new Error("monthlyChurnPct must be greater than 0");
    }

    const margin = input.grossMarginPct / 100;
    const churn = input.monthlyChurnPct / 100;
    const grossArpu = input.arpuMonthly * margin;
    const ltv = Number((grossArpu / churn).toFixed(2));
    const ltvToCac = Number((ltv / input.cac).toFixed(2));
    const paybackMonths = Number((input.cac / grossArpu).toFixed(2));

    const runCount = ((await state.get<number>("run_count")) ?? 0) + 1;
    await state.set("run_count", runCount);

    log("Calculated SaaS unit economics", { ltv, ltvToCac, paybackMonths, runCount });

    return {
      ltv,
      ltvToCac,
      paybackMonths,
      healthy: ltvToCac >= 3 && paybackMonths <= 12,
      runCount,
    };
  },
});
