import type { WorkflowMetadata } from "../runtime/sandbox.ts";

function parseBoundedInt(token: string, min: number, max: number): number {
  if (!/^\d+$/.test(token)) {
    throw new Error(`Invalid cron number "${token}"`);
  }
  const n = Number.parseInt(token, 10);
  if (n < min || n > max) {
    throw new Error(`Cron value ${n} out of range [${min}, ${max}]`);
  }
  return n;
}

function validateField(expr: string, min: number, max: number): void {
  for (const part of expr.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Empty cron token in "${expr}"`);
    if (trimmed === "*") continue;

    const pieces = trimmed.split("/");
    if (pieces.length > 2) throw new Error(`Invalid cron step syntax "${trimmed}"`);
    const [rangePart, stepPart] = pieces;
    if (stepPart !== undefined) {
      parseBoundedInt(stepPart, 1, max - min + 1);
    }

    if (rangePart === "*") continue;
    if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2) throw new Error(`Invalid cron range "${rangePart}"`);
      const start = parseBoundedInt(bounds[0], min, max);
      const end = parseBoundedInt(bounds[1], min, max);
      if (start > end) throw new Error(`Cron range start > end in "${rangePart}"`);
    } else {
      parseBoundedInt(rangePart, min, max);
    }
  }
}

export function validateCron(expression: string): void {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Invalid cron expression "${expression}". Expected 5 fields (min hour dom mon dow).`);
  }
  validateField(fields[0], 0, 59);
  validateField(fields[1], 0, 23);
  validateField(fields[2], 1, 31);
  validateField(fields[3], 1, 12);
  validateField(fields[4], 0, 7);
}

function matchesField(expr: string, value: number, min: number, max: number, allowSunday7 = false): boolean {
  const checkVal = (target: number): boolean => {
    for (const part of expr.split(",")) {
      const trimmed = part.trim();
      if (trimmed === "*") return true;

      const [rangePart, stepPart] = trimmed.split("/");
      const step = stepPart ? Number.parseInt(stepPart, 10) : 1;

      if (rangePart === "*") {
        if ((target - min) % step === 0) return true;
        continue;
      }

      if (rangePart.includes("-")) {
        const [startStr, endStr] = rangePart.split("-");
        const start = Number.parseInt(startStr, 10);
        const end = Number.parseInt(endStr, 10);
        if (target >= start && target <= end && (target - start) % step === 0) {
          return true;
        }
        continue;
      }

      if (Number.parseInt(rangePart, 10) === target) return true;
    }
    return false;
  };

  if (checkVal(value)) return true;
  if (allowSunday7 && value === 0 && checkVal(7)) return true;
  return false;
}

/**
 * Evaluates whether a standard 5-field cron expression ("min hour dom mon dow")
 * matches the given Date (local time).
 */
export function matchesCron(expression: string, date: Date): boolean {
  validateCron(expression);
  const [minF, hourF, domF, monF, dowF] = expression.trim().split(/\s+/);
  return (
    matchesField(minF, date.getMinutes(), 0, 59) &&
    matchesField(hourF, date.getHours(), 0, 23) &&
    matchesField(domF, date.getDate(), 1, 31) &&
    matchesField(monF, date.getMonth() + 1, 1, 12) &&
    matchesField(dowF, date.getDay(), 0, 7, true)
  );
}

/**
 * Returns the ISO timestamp of the next matching minute for a 5-field cron expression
 * (searching up to 31 days ahead), or null if no match falls in that window.
 */
export function nextCronRun(expression: string, fromDate = new Date()): string | null {
  validateCron(expression);
  const startMinute = Math.floor(fromDate.getTime() / 60_000) + 1;
  const maxMinutes = 31 * 24 * 60;
  for (let offset = 0; offset < maxMinutes; offset++) {
    const candidate = new Date((startMinute + offset) * 60_000);
    if (matchesCron(expression, candidate)) {
      return candidate.toISOString();
    }
  }
  return null;
}

export class CronScheduler {
  private timer: NodeJS.Timeout | null = null;
  private lastTickMinute = -1;
  private workflows: WorkflowMetadata[];
  private readonly onTrigger: (wf: WorkflowMetadata) => void;

  constructor(workflows: WorkflowMetadata[], onTrigger: (wf: WorkflowMetadata) => void) {
    this.workflows = [];
    this.onTrigger = onTrigger;
    this.updateWorkflows(workflows);
  }

  updateWorkflows(workflows: WorkflowMetadata[]): void {
    const scheduled = workflows.filter((w) => Boolean(w.trigger.cron));
    for (const wf of scheduled) {
      if (wf.trigger.cron) validateCron(wf.trigger.cron);
    }
    this.workflows = scheduled;
  }

  start(): void {
    if (this.timer) return;
    // Do not backfill the partially elapsed minute on process startup.
    this.lastTickMinute = Math.floor(Date.now() / 60_000);
    this.timer = setInterval(() => {
      try {
        this.tick(new Date());
      } catch {
        // Never crash the host server from a scheduler tick
      }
    }, 1_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  tick(now: Date): void {
    const minuteKey = Math.floor(now.getTime() / 60_000);
    if (minuteKey === this.lastTickMinute) return;
    this.lastTickMinute = minuteKey;

    for (const wf of this.workflows) {
      if (wf.trigger.cron && matchesCron(wf.trigger.cron, now)) {
        this.onTrigger(wf);
      }
    }
  }
}

/** Forecast Slingrun Cloud's UTC schedule. Compile each field once to bound work on public requests. */
export function forecastCloudCron(expression: string, now = Date.now()) {
  validateCron(expression);
  const [minute, hour, dom, month, dow] = expression.trim().split(/\s+/);
  const minutes = Array.from({ length: 60 }, (_, i) => i).filter((i) => matchesField(minute, i, 0, 59));
  const hours = Array.from({ length: 24 }, (_, i) => i).filter((i) => matchesField(hour, i, 0, 23));
  const dayMs = 86_400_000;
  const start = Math.floor(now / dayMs) * dayMs;
  const nextRuns: string[] = [];
  let runsIn30Days = 0;
  // Both calendar fields must match, just as in matchesCron. Count (now, now + 30 days].
  for (let day = start; day <= start + 30 * dayMs; day += dayMs) {
    const d = new Date(day);
    if (
      !matchesField(month, d.getUTCMonth() + 1, 1, 12) ||
      !matchesField(dom, d.getUTCDate(), 1, 31) ||
      !matchesField(dow, d.getUTCDay(), 0, 7, true)
    )
      continue;
    for (const h of hours)
      for (const m of minutes) {
        const at = day + (h * 60 + m) * 60000;
        if (at <= now || at > now + 30 * dayMs) continue;
        runsIn30Days++;
        if (nextRuns.length < 5) nextRuns.push(new Date(at).toISOString());
      }
  }
  return { cron: expression, timezone: "UTC", asOf: new Date(now).toISOString(), nextRuns, runsIn30Days };
}
