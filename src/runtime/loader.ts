import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { inspectWorkflowFile } from "./sandbox.ts";
import type { WorkflowMetadata } from "./sandbox.ts";

export async function discoverWorkflows(targetPath: string): Promise<WorkflowMetadata[]> {
  const abs = resolve(targetPath);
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
    if (seenIds.has(meta.id)) {
      throw new Error(`Duplicate workflow id "${meta.id}" found in ${file}`);
    }
    seenIds.add(meta.id);
    workflows.push(meta);
  }

  return workflows;
}
