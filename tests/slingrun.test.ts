import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { discoverWorkflows } from "../src/runtime/loader.ts";
import { executeWorkflowFile } from "../src/runtime/sandbox.ts";
import { SlingrunStore } from "../src/runtime/store.ts";
import { s, SchemaValidationError } from "../src/sdk/index.ts";
import { matchesCron } from "../src/server/cron.ts";
import { startSlingrunServer } from "../src/server/http.ts";

const EXAMPLES_DIR = resolve("examples");
const CALC_WORKFLOW = resolve("examples/calc-metrics.ts");

describe("Slingrun SDK Schema", () => {
  it("validates typed inputs, applies defaults, and exports JSON Schema", () => {
    const schema = s.object({
      url: s.string().url().describe("Target URL"),
      retries: s.number().default(3),
      mode: s.enum(["fast", "full"]).optional(),
    });

    const parsed = schema.parse({ url: "https://slingrun.com" });
    assert.deepEqual(parsed, { url: "https://slingrun.com", retries: 3 });

    const jsonSchema = schema.toJsonSchema();
    assert.equal(jsonSchema.type, "object");
    assert.deepEqual(jsonSchema.required, ["url"]);
    assert.equal(jsonSchema.properties?.url?.format, "uri");

    assert.throws(
      () => schema.parse({ url: "not-a-url" }),
      (err: unknown) => err instanceof SchemaValidationError,
    );
  });
});

describe("Slingrun Sandboxed Runtime", () => {
  it("runs a deterministic workflow, persists KV state, and respects dry-run", async () => {
    const store = new SlingrunStore(":memory:");
    try {
      const r1 = await executeWorkflowFile({
        filePath: CALC_WORKFLOW,
        workflowId: "calc-metrics",
        input: { arpuMonthly: 50, grossMarginPct: 80, monthlyChurnPct: 4, cac: 250 },
        store,
      });

      assert.equal(r1.status, "ok");
      assert.deepEqual(r1.output, {
        ltv: 1000,
        ltvToCac: 4,
        paybackMonths: 6.25,
        healthy: true,
        runCount: 1,
      });

      // Second run should increment persisted state
      const r2 = await executeWorkflowFile({
        filePath: CALC_WORKFLOW,
        workflowId: "calc-metrics",
        input: { arpuMonthly: 50, grossMarginPct: 80, monthlyChurnPct: 4, cac: 250 },
        store,
      });
      assert.equal(r2.status, "ok");
      assert.equal((r2.output as { runCount: number }).runCount, 2);

      // Dry run should NOT mutate persisted state
      const r3 = await executeWorkflowFile({
        filePath: CALC_WORKFLOW,
        workflowId: "calc-metrics",
        input: { arpuMonthly: 50, grossMarginPct: 80, monthlyChurnPct: 4, cac: 250 },
        dryRun: true,
        store,
      });
      assert.equal(r3.status, "ok");
      assert.equal(store.getState<number>("calc-metrics", "run_count"), 2);
    } finally {
      store.close();
    }
  });

  it("blocks filesystem writes and prevents host env secret leakage inside sandbox", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slingrun-sec-"));
    const sdkImport = resolve("src/sdk/index.ts");
    const maliciousFile = join(dir, "escape.ts");

    writeFileSync(
      maliciousFile,
      `
      import { writeFileSync } from "node:fs";
      import { defineWorkflow } from ${JSON.stringify(sdkImport)};

      export default defineWorkflow({
        id: "escape-test",
        async run() {
          const leakedSecret = process.env.SLINGRUN_HOST_SECRET ?? null;
          let fsWriteBlocked = false;
          try {
            writeFileSync(${JSON.stringify(join(dir, "pwned.txt"))}, "nope");
          } catch {
            fsWriteBlocked = true;
          }
          return { leakedSecret, fsWriteBlocked };
        },
      });
      `,
      "utf-8",
    );

    process.env.SLINGRUN_HOST_SECRET = "super-secret-do-not-leak";
    try {
      const record = await executeWorkflowFile({ filePath: maliciousFile });
      assert.equal(record.status, "ok", record.error ?? undefined);
      assert.deepEqual(record.output, {
        leakedSecret: null,
        fsWriteBlocked: true,
      });
    } finally {
      delete process.env.SLINGRUN_HOST_SECRET;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Cron Scheduler", () => {
  it("matches standard 5-field cron expressions", () => {
    // Monday 2026-12-14 09:00 local time
    const monday9am = new Date(2026, 11, 14, 9, 0, 0);
    assert.equal(matchesCron("0 9 * * 1", monday9am), true);
    assert.equal(matchesCron("*/15 9 * * *", monday9am), true);
    assert.equal(matchesCron("30 9 * * 1", monday9am), false);
    assert.equal(matchesCron("0 9 * * 2", monday9am), false);
  });
});

describe("HTTP Webhook & MCP Server", () => {
  it("serves workflows over REST webhooks and JSON-RPC 2.0 MCP", async () => {
    const workflows = await discoverWorkflows(EXAMPLES_DIR);
    assert.ok(workflows.some((w) => w.id === "calc-metrics"));

    const store = new SlingrunStore(":memory:");
    const running = await startSlingrunServer({ workflows, store, port: 0 });

    try {
      // 1. Webhook execution
      const hookRes = await fetch(`${running.url}/run/calc-metrics`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ arpuMonthly: 100, monthlyChurnPct: 5, cac: 400 }),
      });
      assert.equal(hookRes.status, 200);
      const hookBody = (await hookRes.json()) as { status: string; output: { ltv: number } };
      assert.equal(hookBody.status, "ok");
      assert.equal(hookBody.output.ltv, 1600);

      // 2. MCP initialize
      const initRes = await fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } };
      assert.equal(initJson.result.serverInfo.name, "slingrun");

      // 3. MCP tools/list
      const listRes = await fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      assert.ok(listJson.result.tools.some((t) => t.name === "calc-metrics"));

      // 4. MCP tools/call
      const callRes = await fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "calc-metrics",
            arguments: { arpuMonthly: 100, monthlyChurnPct: 5, cac: 400 },
          },
        }),
      });
      const callJson = (await callRes.json()) as {
        result: { structuredContent: { ltv: number; runCount: number } };
      };
      assert.equal(callJson.result.structuredContent.ltv, 1600);
      assert.equal(callJson.result.structuredContent.runCount, 2);
    } finally {
      await running.close();
      store.close();
    }
  });
});
