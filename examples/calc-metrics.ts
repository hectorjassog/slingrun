import { defineWorkflow, s } from "../src/sdk/index.ts";

export default defineWorkflow({
  id: "calc-metrics",
  description:
    "Pure deterministic SaaS unit economics calculator (LTV, LTV:CAC ratio, payback months). Identical inputs always produce identical outputs.",
  trigger: {
    webhook: true,
    mcp: true,
    defaultInput: {
      arpuMonthly: 49,
      grossMarginPct: 80,
      monthlyChurnPct: 3.5,
      cac: 320,
    },
  },
  input: s.object({
    arpuMonthly: s.number().positive().describe("Monthly average revenue per user in USD"),
    grossMarginPct: s.number().gt(0).max(100).describe("Gross margin percentage (0-100)").default(80),
    monthlyChurnPct: s.number().gt(0).max(100).describe("Monthly logo churn percentage (0-100)"),
    cac: s.number().positive().describe("Customer acquisition cost in USD"),
  }),
  output: s.object({
    ltv: s.number(),
    ltvToCac: s.number(),
    paybackMonths: s.number(),
    healthy: s.boolean(),
  }),
  run({ input, log }) {
    const margin = input.grossMarginPct / 100;
    const churn = input.monthlyChurnPct / 100;
    const grossArpu = input.arpuMonthly * margin;
    const ltv = Number((grossArpu / churn).toFixed(2));
    const ltvToCac = Number((ltv / input.cac).toFixed(2));
    const paybackMonths = Number((input.cac / grossArpu).toFixed(2));

    log("Calculated SaaS unit economics", { ltv, ltvToCac, paybackMonths });

    return {
      ltv,
      ltvToCac,
      paybackMonths,
      healthy: ltvToCac >= 3 && paybackMonths <= 12,
    };
  },
});
