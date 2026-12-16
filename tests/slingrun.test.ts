import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { discoverWorkflows } from "../src/runtime/loader.ts";
import { executeWorkflowFile } from "../src/runtime/sandbox.ts";
import { SlingrunStore } from "../src/runtime/store.ts";
import { s, SchemaValidationError } from "../src/sdk/index.ts";
import { matchesCron, validateCron } from "../src/server/cron.ts";
import { startSlingrunServer } from "../src/server/http.ts";

const EXAMPLES_DIR = resolve("examples");
const CALC_WORKFLOW = resolve("examples/calc-metrics.ts");
const BIN_PATH = resolve("bin/slingrun.mjs");

describe("Slingrun SDK Schema", () => {
  it("validates typed inputs, numeric bounds, finite numbers, and exports JSON Schema", () => {
    const schema = s.object({
      url: s.string().url().min(10).describe("Target URL"),
      cac: s.number().positive(),
      margin: s.number().gt(0).max(100).default(80),
      mode: s.enum(["fast", "full"]).optional(),
    });

    const parsed = schema.parse({ url: "https://slingrun.com", cac: 320 });
    assert.deepEqual(parsed, { url: "https://slingrun.com", cac: 320, margin: 80 });

    const jsonSchema = schema.toJsonSchema();
    assert.equal(jsonSchema.type, "object");
    assert.deepEqual(jsonSchema.required, ["url", "cac"]);
    assert.equal(jsonSchema.properties?.url?.minLength, 10);
    assert.equal(jsonSchema.properties?.cac?.exclusiveMinimum, 0);
    assert.equal(jsonSchema.properties?.margin?.maximum, 100);

    // Rejects zero, Infinity, NaN, and invalid URLs
    assert.throws(() => schema.parse({ url: "https://slingrun.com", cac: 0 }), SchemaValidationError);
    assert.throws(() => schema.parse({ url: "https://slingrun.com", cac: Infinity }), SchemaValidationError);
    assert.throws(() => schema.parse({ url: "not-a-url", cac: 100 }), SchemaValidationError);
  });
});

describe("Slingrun Sandboxed Runtime", () => {
  it("runs pure calc-metrics deterministically and rejects invalid financial inputs", async () => {
    const store = new SlingrunStore(":memory:");
    try {
      const input = { arpuMonthly: 50, grossMarginPct: 80, monthlyChurnPct: 4, cac: 250 };
      const r1 = await executeWorkflowFile({ filePath: CALC_WORKFLOW, workflowId: "calc-metrics", input, store });
      const r2 = await executeWorkflowFile({ filePath: CALC_WORKFLOW, workflowId: "calc-metrics", input, store });

      assert.equal(r1.status, "ok");
      assert.deepEqual(r1.output, {
        ltv: 1000,
        ltvToCac: 4,
        paybackMonths: 6.25,
        healthy: true,
      });
      // Pure determinism: identical inputs -> identical outputs
      assert.deepEqual(r1.output, r2.output);

      // Invalid cac: 0 must fail validation rather than returning null/Infinity
      const bad = await executeWorkflowFile({
        filePath: CALC_WORKFLOW,
        workflowId: "calc-metrics",
        input: { ...input, cac: 0 },
        store,
      });
      assert.equal(bad.status, "error");
      assert.match(bad.error ?? "", /cac/);
    } finally {
      store.close();
    }
  });

  it("supports read-your-writes dry-run overlay, honest email outbox, and SSRF blocking", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slingrun-rt-"));
    const sdkImport = resolve("src/sdk/index.ts");
    const wfFile = join(dir, "effects.ts");

    writeFileSync(
      wfFile,
      `
      import { defineWorkflow } from ${JSON.stringify(sdkImport)};
      export default defineWorkflow({
        id: "effects-test",
        async run({ state, email, http }) {
          await state.set("k", "staged-value");
          const readBack = await state.get("k");
          const mail = await email.send({ to: "a@b.com", subject: "Hi", text: "Body" });
          let ssrfBlocked = false;
          try {
            await http.fetch("http://127.0.0.1:4100/health");
          } catch {
            ssrfBlocked = true;
          }
          return { readBack, mail, ssrfBlocked };
        },
      });
      `,
      "utf-8",
    );

    const store = new SlingrunStore(":memory:");
    try {
      // Dry-run: read-your-writes sees "staged-value", DB remains untouched, email suppressed
      const dry = await executeWorkflowFile({
        filePath: wfFile,
        workflowId: "effects-test",
        dryRun: true,
        store,
      });
      assert.equal(dry.status, "ok", dry.error ?? undefined);
      const dryOut = dry.output as { readBack: string; mail: { status: string; delivered: boolean }; ssrfBlocked: boolean };
      assert.equal(dryOut.readBack, "staged-value");
      assert.equal(dryOut.mail.status, "suppressed");
      assert.equal(dryOut.mail.delivered, false);
      assert.equal(dryOut.ssrfBlocked, true);
      assert.equal(store.getState("effects-test", "k"), null);
      assert.equal(store.listOutbox().length, 0);

      // Live run: state persisted, email honestly simulated into outbox
      const live = await executeWorkflowFile({
        filePath: wfFile,
        workflowId: "effects-test",
        dryRun: false,
        store,
      });
      assert.equal(live.status, "ok", live.error ?? undefined);
      const liveOut = live.output as { mail: { status: string; delivered: boolean } };
      assert.equal(liveOut.mail.status, "simulated");
      assert.equal(liveOut.mail.delivered, false);
      assert.equal(store.getState("effects-test", "k"), "staged-value");
      assert.equal(store.listOutbox().length, 1);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks filesystem writes, project-root secret reads, and host env leakage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slingrun-sec-"));
    const sdkImport = resolve("src/sdk/index.ts");
    const maliciousFile = join(dir, "escape.ts");

    writeFileSync(
      maliciousFile,
      `
      import { readFileSync, writeFileSync } from "node:fs";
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
          let rootReadBlocked = false;
          try {
            readFileSync(${JSON.stringify(resolve("README.md"))}, "utf-8");
          } catch {
            rootReadBlocked = true;
          }
          return { leakedSecret, fsWriteBlocked, rootReadBlocked };
        },
      });
      `,
      "utf-8",
    );

    process.env.SLINGRUN_HOST_SECRET = "super-secret-do-not-leak";
    try {
      const record = await executeWorkflowFile({ filePath: maliciousFile, workflowId: "escape-test" });
      assert.equal(record.status, "ok", record.error ?? undefined);
      assert.deepEqual(record.output, {
        leakedSecret: null,
        fsWriteBlocked: true,
        rootReadBlocked: true,
      });
    } finally {
      delete process.env.SLINGRUN_HOST_SECRET;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Cron Scheduler", () => {
  it("validates and matches standard 5-field cron expressions including Sunday=7", () => {
    const monday9am = new Date(2026, 11, 14, 9, 0, 0);
    const sunday9am = new Date(2026, 11, 13, 9, 0, 0);
    assert.equal(matchesCron("0 9 * * 1", monday9am), true);
    assert.equal(matchesCron("*/15 9 * * *", monday9am), true);
    assert.equal(matchesCron("0 9 * * 7", sunday9am), true);
    assert.equal(matchesCron("30 9 * * 1", monday9am), false);
    assert.throws(() => validateCron("99 * * * *"));
    assert.throws(() => validateCron("bad cron"));
  });
});

describe("HTTP Webhook & Hardened MCP Server", () => {
  it("serves webhooks and spec-compliant MCP (protocol negotiation, -32700, Origin, 405, outputSchema)", async () => {
    const workflows = await discoverWorkflows(EXAMPLES_DIR);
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

      // 2. MCP security: reject non-localhost Origin & GET returns 405
      const badOrigin = await fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: "{}",
      });
      assert.equal(badOrigin.status, 403);

      const getMcp = await fetch(`${running.url}/mcp`, { method: "GET" });
      assert.equal(getMcp.status, 405);

      // 3. MCP malformed JSON returns JSON-RPC -32700
      const parseErr = await fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad-json",
      });
      assert.equal(parseErr.status, 400);
      const parseErrBody = (await parseErr.json()) as { error: { code: number } };
      assert.equal(parseErrBody.error.code, -32700);

      // 4. MCP initialize negotiates requested protocolVersion
      const initRes = await fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25" },
        }),
      });
      const initJson = (await initRes.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
      assert.equal(initJson.result.protocolVersion, "2025-11-25");
      assert.equal(initJson.result.serverInfo.name, "slingrun");

      // 5. MCP tools/list advertises outputSchema
      const listRes = await fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      const listJson = (await listRes.json()) as {
        result: { tools: Array<{ name: string; outputSchema?: { type?: string } }> };
      };
      const calcTool = listJson.result.tools.find((t) => t.name === "calc-metrics");
      assert.ok(calcTool);
      assert.equal(calcTool.outputSchema?.type, "object");

      // 6. MCP tools/call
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
        result: { structuredContent: { ltv: number; healthy: boolean } };
      };
      assert.equal(callJson.result.structuredContent.ltv, 1600);
      assert.equal(callJson.result.structuredContent.healthy, true);
    } finally {
      await running.close();
      store.close();
    }
  });
});

describe("CLI Time-to-Value Flows", () => {
  it("runs `demo --json`, `init` -> `test` roundtrip, and JSON error output", () => {
    // 1. 1-command demo
    const demo = spawnSync(process.execPath, [BIN_PATH, "demo", "--json"], { encoding: "utf-8" });
    assert.equal(demo.status, 0, demo.stderr);
    const demoJson = JSON.parse(demo.stdout) as { ok: boolean; output: { ltv: number } };
    assert.equal(demoJson.ok, true);
    assert.equal(demoJson.output.ltv, 1120);

    // 2. init -> test without passing --input (auto uses defaultInput!)
    const tmp = mkdtempSync(join(tmpdir(), "slingrun-cli-"));
    try {
      const wfDir = join(tmp, "workflows");
      const init = spawnSync(process.execPath, [BIN_PATH, "init", "hello-flow", wfDir, "--json"], {
        encoding: "utf-8",
      });
      assert.equal(init.status, 0, init.stderr);
      const initJson = JSON.parse(init.stdout) as { ok: boolean; filePath: string };
      assert.equal(initJson.ok, true);

      const testRun = spawnSync(
        process.execPath,
        [BIN_PATH, "test", initJson.filePath, "--db", ":memory:", "--json"],
        { encoding: "utf-8" },
      );
      assert.equal(testRun.status, 0, testRun.stderr + testRun.stdout);
      const testJson = JSON.parse(testRun.stdout) as { ok: boolean; output: { target: string } };
      assert.equal(testJson.ok, true);
      assert.equal(testJson.output.target, "hello-slingrun");

      // 3. Invalid --input with --json still emits valid JSON error
      const badJson = spawnSync(
        process.execPath,
        [BIN_PATH, "test", initJson.filePath, "--input", "{bad", "--json"],
        { encoding: "utf-8" },
      );
      assert.notEqual(badJson.status, 0);
      const errObj = JSON.parse(badJson.stdout) as { ok: boolean; error: { message: string } };
      assert.equal(errObj.ok, false);
      assert.ok(errObj.error.message.length > 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
