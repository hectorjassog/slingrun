import type { PublicRecipe } from "./recipes.ts";
import { WATCH_TEXT_CHECK } from "../watch-input.ts";

// Build standalone files so a recipient needs only Slingrun and the editable inputs.
function starter(
  slug: string, name: string, tagline: string, schedule: string,
  defaultInput: Record<string, number | string>, body: string,
  category: PublicRecipe["category"] = "report",
): PublicRecipe {
  const watch = category === "watcher";
  const fields = Object.entries(defaultInput).map(([key, value]) => {
    const schema = key === "url" ? "s.string().url()" : typeof value === "number"
      ? "s.number().gt(0).max(1000000000)" : "s.string().min(1)";
    return "    " + key + ": " + schema + ",";
  });
  return {
    slug, name, tagline, description: tagline, schedule, category, defaultInput,
    primitives: watch ? ["ctx.browser", "ctx.state", "ctx.secrets", "ctx.notify"] : ["ctx.input"],
    source: `import { defineWorkflow, s } from "slingrun";

export default defineWorkflow({
  id: "${slug}",
  description: ${JSON.stringify(tagline)},
  trigger: {
    ${schedule ? `cron: "${schedule}",` : ""}
    webhook: true,
    mcp: true,
    defaultInput: ${JSON.stringify(defaultInput)},
  },
  input: s.object({
${fields.join("\n")}
  }),
  async run({ ${watch ? "input, browser, state, secrets, notify" : "input"} }) {
    ${body}
  },
});
`,
  };
}

function monitor(slug: string, name: string, tagline: string, selector: string,
                 extras: Record<string, string | number>, evaluate: string) {
  return starter(slug, name, tagline, "0 * * * *",
    { url: "https://slingrun.com", selector, ...extras },
    `${WATCH_TEXT_CHECK}
    const key = JSON.stringify(input);
    const previous = await state.get<string>(key);
    ${evaluate}
    if (alert) {
      const message = "[Slingrun] ${name} at " + new URL(input.url).hostname + ". Review the latest run.";
      const slack = await secrets.get("SLACK_WEBHOOK_URL");
      const discord = await secrets.get("DISCORD_WEBHOOK_URL");
      if (slack) await notify.slack(slack, message);
      if (discord) await notify.discord(discord, message);
    }
    await state.set(key, current);
    return { previous, current, alert, engine };`, "watcher");
}

function daily(report = "Orders", hour = 8) {
  return starter("daily-window", "Daily reporting window", "Calculate yesterday’s UTC boundaries for a scheduled data export.", `0 ${hour} * * *`,
    { report },
    `const end = new Date();
    end.setUTCHours(0, 0, 0, 0);
    const start = new Date(end.getTime() - 86400000);
    return { report: input.report, fromInclusive: start.toISOString(), toExclusive: end.toISOString() };`);
}

function quote(inputDefaults = { hours: 16, hourlyRate: 75, depositPercent: 25 }, schedule = "0 9 * * 1") {
  return starter("project-quote", "Client project estimate", "Split an hourly project quote into an upfront deposit and a final balance.", schedule,
    inputDefaults,
    `if (input.depositPercent > 100) throw Error("Deposit cannot exceed 100%");
    const cents = Math.round(input.hours * input.hourlyRate * 100);
    if (!Number.isSafeInteger(cents)) throw Error("Quote too large");
    const deposit = Math.round(cents * input.depositPercent / 100);
    return { total: cents / 100, deposit: deposit / 100, balance: (cents - deposit) / 100 };`, "client");
}

function changes(url = "https://slingrun.com", selector = "title") {
  return monitor("title-change", "Page title change", "Compare the selected text with the previous hourly reading and flag changes.", selector, { url },
    `const current = text.slice(0, 512);
    const alert = previous !== null && previous !== current;`);
}

// Construct only first-party recipes. Never accept executable code from browser storage.
export function onboardingRecipe(draft: Record<string, unknown>): PublicRecipe | undefined {
  const { kind, report, hour, hours, hourlyRate, depositPercent, url, selector } = draft;
  if (kind === "schedule" && typeof report === "string" && report.trim() && report.length <= 60 &&
      typeof hour === "number" && Number.isInteger(hour) && hour >= 0 && hour < 24) {
    return daily(report.trim(), hour);
  }
  const amount = (n: unknown): n is number => typeof n === "number" && n > 0 && n <= 1000000;
  if (kind === "share" && amount(hours) && amount(hourlyRate) && amount(depositPercent) && depositPercent <= 100) {
    return quote({ hours, hourlyRate, depositPercent }, "");
  }
  if (kind === "monitor" && typeof url === "string" && typeof selector === "string" &&
      url.length <= 500 && selector.trim() && selector.length <= 120 && !/[\x00-\x1f\x7f]/.test(url + selector)) {
    const target = URL.parse(url);
    if (target && ["https:", "http:"].includes(target.protocol) && !target.username && !target.password &&
        !target.search && !target.hash) return changes(url, selector.trim());
  }
}

export const STARTERS: PublicRecipe[] = [
  daily(),
  starter("renewal-countdown", "Renewal countdown", "Check the days left until a renewal and flag the reminder window.", "0 9 * * *",
    { renewal: "2030-01-01", noticeDays: 30 },
    `const due = new Date(input.renewal + "T00:00:00Z");
    if (!Number.isFinite(due.getTime()) || due.toISOString().slice(0, 10) !== input.renewal) throw Error("Use a valid YYYY-MM-DD date");
    const days = Math.ceil((due.getTime() - Date.now()) / 86400000);
    return { days, status: days < 0 ? "past due" : days <= input.noticeDays ? "due soon" : "upcoming" };`),
  starter("inventory-cover", "Stock coverage", "Estimate days of stock and the units needed until the next delivery.", "0 7 * * 1-5",
    { units: 85, dailySales: 12, leadDays: 9 },
    `return { daysCovered: Math.floor(input.units / input.dailySales),
      shortfall: Math.max(0, Math.ceil(input.dailySales * input.leadDays - input.units)) };`),
  quote(),
  starter("budget-pace", "Campaign budget pace", "Compare spend with a straight-line budget and calculate the remaining daily allowance.", "0 10 * * *",
    { budget: 3000, spent: 1200, elapsedDays: 10, totalDays: 30 },
    `if (input.elapsedDays >= input.totalDays) throw Error("Enter an unfinished campaign");
    return { aheadOfBudget: input.spent > input.budget * input.elapsedDays / input.totalDays,
      dailyAllowance: Math.max(0, Math.floor(100 * (input.budget - input.spent) / (input.totalDays - input.elapsedDays)) / 100) };`, "client"),
  starter("team-capacity", "Weekly team capacity", "Compare planned work with available team hours after meetings.", "0 8 * * 1",
    { people: 4, hoursEach: 35, meetingHoursEach: 5, planned: 130 },
    `if (input.meetingHoursEach > input.hoursEach) throw Error("Meetings exceed hours");
    const available = input.people * (input.hoursEach - input.meetingHoursEach);
    return { available, unassigned: Math.max(0, input.planned - available), spare: Math.max(0, available - input.planned) };`, "client"),
  starter("event-supplies", "Event supply planner", "Estimate full packs to order and extra portions for a client event.", "0 10 * * 5",
    { guests: 65, portionsEach: 2, packSize: 12 },
    `const needed = input.guests * input.portionsEach;
    const packs = Math.ceil(needed / input.packSize);
    return { packs, extra: packs * input.packSize - needed };`, "client"),
  changes(),
  monitor("missing-text", "Missing notice", "Flag a required phrase disappearing from the selected text, ignoring case.", "title", { phrase: "Slingrun" },
    `const current = text.toLowerCase().includes(input.phrase.toLowerCase()) ? "present" : "missing";
    const alert = current === "missing" && previous !== current;`),
  monitor("heading-length", "Heading length limit", "Flag a heading when it crosses the character limit for a layout.", "h1", { limit: 60 },
    `const current = Array.from(text).length > input.limit ? "over limit" : "within limit";
    const alert = current === "over limit" && previous !== current;`),
];
