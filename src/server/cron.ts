import type { WorkflowMetadata } from "../runtime/sandbox.ts";

function matchesField(expr: string, value: number, min: number, max: number): boolean {
  for (const part of expr.split(",")) {
    const trimmed = part.trim();
    if (trimmed === "*") return true;

    const [rangePart, stepPart] = trimmed.split("/");
    const step = stepPart ? Number.parseInt(stepPart, 10) : 1;
    if (!Number.isFinite(step) || step <= 0) return false;

    if (rangePart === "*") {
      if ((value - min) % step === 0) return true;
      continue;
    }

    if (rangePart.includes("-")) {
      const [startStr, endStr] = rangePart.split("-");
      const start = Number.parseInt(startStr, 10);
      const end = Number.parseInt(endStr, 10);
      if (value >= Math.max(start, min) && value <= Math.min(end, max) && (value - start) % step === 0) {
        return true;
      }
      continue;
    }

    const exact = Number.parseInt(rangePart, 10);
    if (exact === value) return true;
  }
  return false;
}

/**
 * Evaluates whether a standard 5-field cron expression ("min hour dom mon dow")
 * matches the given Date (local time).
 */
export function matchesCron(expression: string, date: Date): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Invalid cron expression "${expression}". Expected 5 fields.`);
  }
  const [minF, hourF, domF, monF, dowF] = fields;
  return (
    matchesField(minF, date.getMinutes(), 0, 59) &&
    matchesField(hourF, date.getHours(), 0, 23) &&
    matchesField(domF, date.getDate(), 1, 31) &&
    matchesField(monF, date.getMonth() + 1, 1, 12) &&
    matchesField(dowF, date.getDay(), 0, 6)
  );
}

export class CronScheduler {
  private timer: NodeJS.Timeout | null = null;
  private lastTickMinute = -1;
  private readonly workflows: WorkflowMetadata[];
  private readonly onTrigger: (wf: WorkflowMetadata) => void;

  constructor(workflows: WorkflowMetadata[], onTrigger: (wf: WorkflowMetadata) => void) {
    this.workflows = workflows.filter((w) => Boolean(w.trigger.cron));
    this.onTrigger = onTrigger;
  }

  start(): void {
    if (this.timer || this.workflows.length === 0) return;
    this.timer = setInterval(() => this.tick(new Date()), 10_000);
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
