import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { validateCron } from "../server/cron.ts";
import { inspectWorkflowFile } from "./sandbox.ts";
import type { WorkflowMetadata } from "./sandbox.ts";

export function resolveDefaultWorkflowDir(explicitDir?: string): string {
  if (explicitDir) return resolve(explicitDir);
  if (existsSync(resolve("./workflows"))) return resolve("./workflows");
  if (existsSync(resolve("./examples"))) return resolve("./examples");
  return resolve("./workflows");
}

export async function discoverWorkflows(targetPath: string): Promise<WorkflowMetadata[]> {
  const abs = resolve(targetPath);
  if (!existsSync(abs)) {
    throw new Error(
      `Workflow path not found: ${abs}. Run "slingrun init my-workflow" to create one.`,
    );
  }
  const stat = statSync(abs);
  const files: string[] = [];

  if (stat.isFile()) {
    files.push(abs);
  } else if (stat.isDirectory()) {
    for (const entry of readdirSync(abs)) {
      if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) {
        files.push(join(abs, entry));
      }
    }
  }

  const workflows: WorkflowMetadata[] = [];
  const seenIds = new Set<string>();

  for (const file of files.sort()) {
    const meta = await inspectWorkflowFile(file);
    if (meta.trigger.cron) {
      validateCron(meta.trigger.cron);
    }
    if (seenIds.has(meta.id)) {
      throw new Error(`Duplicate workflow id "${meta.id}" found in ${file}`);
    }
    seenIds.add(meta.id);
    workflows.push(meta);
  }

  return workflows;
}
