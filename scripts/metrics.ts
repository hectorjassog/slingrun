import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { matchesCron } from "../src/server/cron.ts";

const minute = 60_000;
const week = 7 * 24 * 60 * minute;
type Deployment = { owner: string; key: string; cron: string | null; paused: number; setup: string | null };
type Run = { trigger: string; status: string; created_at: string; duration_ms: number };

export function metrics(dir: string, now = Date.now(), exclude: string[] = []) {
  const cloud = new DatabaseSync(join(dir, "cloud.db"), { readOnly: true });
  try {
    const runtime = new DatabaseSync(join(dir, "runtime.db"), { readOnly: true });
    try {
      const excluded = new Set(exclude);
      const eligible = (owner: string) =>
        !excluded.has(owner) && !/^(?:test|fixture|employee|ci|e2e|automated)(?:[-_0-9]|$)/i.test(owner);
      const issuers = new Set<string>();
      const recipients = new Set<string>();
      const conversions = new Map<string, Set<string>>();
      const successfulRecipients = new Set<string>();
      const copies = new Map<string, { creator: string; at: number }>();
      for (const row of cloud.prepare("SELECT DISTINCT owner_tenant FROM shares").all()) {
        const owner = String(row.owner_tenant);
        if (eligible(owner)) issuers.add(owner);
      }
      for (const row of cloud
        .prepare(
          `SELECT a.tenant, a.workflow_id, a.created_at, s.owner_tenant
        FROM share_activations a JOIN shares s ON s.id=a.share_id ORDER BY a.created_at`,
        )
        .all()) {
        const owner = String(row.tenant),
          creator = String(row.owner_tenant);
        const at = Date.parse(String(row.created_at));
        if (at > now || !eligible(owner)) continue;
        copies.set(owner + ":" + row.workflow_id, { creator, at });
        if (eligible(creator) && creator !== owner) recipients.add(owner);
      }
      const active = new Set<string>(),
        pending = new Set<string>(),
        qualified = new Set<string>();
      const successes = new Map<string, number>();
      const firstResults = new Map<string, { at: number; elapsed: number | null }>();
      let noRepeatDue = 0,
        missingRepeat = 0,
        failedRepeat = 0;
      const setup = cloud.prepare("SELECT 1 FROM pragma_table_info('deployments') WHERE name='created_at'").get()
        ? "created_at"
        : "NULL";
      const deployments = cloud
        .prepare(
          `SELECT tenant owner, tenant || ':' || workflow_id AS key, paused,
        json_extract(metadata_json,'$.trigger.cron') cron, ${setup} setup FROM deployments`,
        )
        .all() as Deployment[];
      const history = runtime.prepare(`SELECT trigger,status,created_at,duration_ms FROM runs
        WHERE workflow_id=? AND dry_run=0 AND created_at>=? AND created_at<=? ORDER BY created_at,rowid`);
      for (const { owner, key, cron, paused, setup } of deployments) {
        if (!eligible(owner)) continue;
        const copy = copies.get(key);
        const runs = history.all(key, setup ?? "", new Date(now).toISOString()) as Run[];
        const first = runs.find((r) => r.status === "ok");
        if (first) {
          successes.set(owner, (successes.get(owner) ?? 0) + 1);
          if (!copy) {
            const at = Date.parse(first.created_at) + first.duration_ms;
            if (at < (firstResults.get(owner)?.at ?? Infinity))
              firstResults.set(owner, { at, elapsed: setup ? at - Date.parse(setup) : null });
          } else if (
            eligible(copy.creator) &&
            copy.creator !== owner &&
            runs.some((r) => r.status === "ok" && Date.parse(r.created_at) >= copy.at)
          ) {
            successfulRecipients.add(owner);
            const people = conversions.get(copy.creator) ?? new Set<string>();
            people.add(owner);
            conversions.set(copy.creator, people);
          }
        }
        if (!cron) continue;
        if (!paused) active.add(owner);
        const scheduled = runs.filter((r) => r.trigger === "cron");
        const start = scheduled.find((r) => r.status === "ok");
        if (!start) continue;
        const firstTime = Date.parse(start.created_at);
        const deadline = firstTime + week;
        if (now < deadline) {
          pending.add(owner);
          continue;
        }
        // CronScheduler dispatches once per local minute without backfill.
        let due = Math.floor(deadline / minute) * minute;
        while (due > firstTime && !matchesCron(cron, new Date(due))) due -= minute;
        if (due <= firstTime) {
          noRepeatDue++;
          continue;
        }
        if (paused) continue;
        const last = scheduled.findLast((r) => {
          const time = Date.parse(r.created_at);
          return time >= due && time < due + minute;
        });
        if (!last) missingRepeat++;
        else if (last.status !== "ok") failedRepeat++;
        else qualified.add(owner);
      }
      for (const owner of qualified) pending.delete(owner);
      const times = [...firstResults.values()]
        .flatMap((r) => (r.elapsed === null ? [] : [r.elapsed]))
        .sort((a, b) => a - b);
      const mid = Math.floor(times.length / 2);
      return {
        // Pre-auth events are approximate tab counts, separate from verified owners.
        onboardingTotals: cloud.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='onboarding_counts'").get()
          ? Object.fromEntries(cloud.prepare("SELECT stage, SUM(count) AS total FROM onboarding_counts GROUP BY stage")
            .all().map(row => [row.stage, row.total])) : null,
        creatorsWithFirstSuccess: firstResults.size,
        medianSetupToResultMs: times.length ? (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2 : null,
        knownSetupTimes: times.length,
        independentCreatorsIssuingLinks: issuers.size,
        eligibleRecipientVisits: null,
        externalRecipientsActivated: recipients.size,
        externalRecipientsSucceeded: successfulRecipients.size,
        creatorsWithSuccessfulRecipient: conversions.size,
        creatorsWithMultipleSuccessfulRecipients: [...conversions.values()].filter((s) => s.size >= 2).length,
        ownersWithSecondSuccessfulWorkflow: [...successes.values()].filter((n) => n >= 2).length,
        currentActiveRecurringOwners: active.size,
        pendingOwners: pending.size,
        noRepeatDueWorkflows: noRepeatDue,
        missingRepeatWorkflows: missingRepeat,
        failedRepeatWorkflows: failedRepeat,
        day7: {
          qualifiedActiveOwners: qualified.size,
          target: 100,
          basis: "Prospective estimate using current deployments, schedules and pause state",
        },
      };
    } finally {
      runtime.close();
    }
  } finally {
    cloud.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(
    JSON.stringify(
      metrics(
        process.argv[2] ?? ".",
        Date.now(),
        process.env.SLINGRUN_EXCLUDE_TENANTS?.split(",").map((s) => s.trim()),
      ),
      null,
      2,
    ),
  );
}
