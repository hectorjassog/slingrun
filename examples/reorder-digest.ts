import { defineWorkflow, s } from "slingrun";

const SAMPLE_CATALOG = [
  { sku: "COFFEE-ETH-1KG", name: "Ethiopia Single Origin 1kg", inStock: 4, supplier: "Andes Roasters" },
  { sku: "CUP-12OZ-CASE", name: "Compostable 12oz Cups (500ct)", inStock: 0, supplier: "EcoPack MX" },
  { sku: "OAT-MILK-CASE", name: "Barista Oat Milk (12-pack)", inStock: 8, supplier: "Verde Dairy" },
  { sku: "MATCHA-CER-500G", name: "Ceremonial Matcha 500g", inStock: 14, supplier: "Uji Direct" },
  { sku: "SYRUP-VAN-750ML", name: "Madagascar Vanilla Syrup", inStock: 22, supplier: "Andes Roasters" },
];

export default defineWorkflow({
  id: "reorder-digest",
  description: "Checks inventory levels against your store's reorder threshold and produces a clean morning restock list.",
  trigger: {
    cron: "0 9 * * 1-5",
    webhook: true,
    mcp: true,
    defaultInput: {
      storeName: "Downtown Cafe",
      reorderThreshold: 10,
      includeOutOfStockOnly: false,
    },
  },
  input: s.object({
    storeName: s.string().min(1).describe("Store or branch name shown in the digest"),
    reorderThreshold: s.number().min(0).max(500).describe("Flag items with stock strictly below this number"),
    includeOutOfStockOnly: s.boolean().default(false).describe("Only list items with 0 units left"),
  }),
  async run({ input, state, secrets, notify, log }) {
    const flagged = SAMPLE_CATALOG.filter((item) =>
      input.includeOutOfStockOnly
        ? item.inStock === 0
        : item.inStock < input.reorderThreshold,
    );

    const summary =
      flagged.length === 0
        ? `${input.storeName}: all ${SAMPLE_CATALOG.length} items are above ${input.reorderThreshold} units.`
        : `${input.storeName}: ${flagged.length} item(s) need attention (below ${input.reorderThreshold} units).`;

    const lastCount = await state.get<number>("lastFlaggedCount");
    if (flagged.length > 0) {
      const lines = flagged.map((i) => `• ${i.name} (${i.inStock} left — ${i.supplier})`).join("\n");
      const msg = `[${input.storeName}] ${summary}\n${lines}`;
      const slack = await secrets.get("SLACK_WEBHOOK_URL");
      const discord = await secrets.get("DISCORD_WEBHOOK_URL");
      if (slack) await notify.slack(slack, msg);
      if (discord) await notify.discord(discord, msg);
    }
    await state.set("lastFlaggedCount", flagged.length);

    log("Generated reorder digest", { storeName: input.storeName, flagged: flagged.length, previousFlagged: lastCount });
    return {
      storeName: input.storeName,
      summary,
      threshold: input.reorderThreshold,
      itemsNeedingAttention: flagged,
      previousFlaggedCount: lastCount,
    };
  },
});
