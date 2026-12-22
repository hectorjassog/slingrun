import { fixture } from "./transport.mjs";
import { DatabaseSync } from "node:sqlite";
import { VERSION } from "../src/version.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { startCloudServer } from "../src/cloud/server.ts";
import { extractBySelector } from "../src/runtime/browser.ts";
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

      // 4. Pain-killer template init (--template price-watch) + scoped secrets
      const tplInit = spawnSync(
        process.execPath,
        [BIN_PATH, "init", "watch-acme", wfDir, "--template", "price-watch", "--json"],
        { encoding: "utf-8" },
      );
      assert.equal(tplInit.status, 0, tplInit.stderr + tplInit.stdout);
      const tplJson = JSON.parse(tplInit.stdout) as { ok: boolean; template: string };
      assert.equal(tplJson.ok, true);
      assert.equal(tplJson.template, "price-watch");

      const secDb = join(tmp, "sec.db");
      const setSec = spawnSync(
        process.execPath,
        [BIN_PATH, "secrets", "set", "watch-acme", "SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T/B/X", "--db", secDb, "--json"],
        { encoding: "utf-8" },
      );
      assert.equal(setSec.status, 0, setSec.stderr + setSec.stdout);
      const listSec = spawnSync(
        process.execPath,
        [BIN_PATH, "secrets", "list", "watch-acme", "--db", secDb, "--json"],
        { encoding: "utf-8" },
      );
      const listSecJson = JSON.parse(listSec.stdout) as { keys: string[] };
      assert.deepEqual(listSecJson.keys, ["SLACK_WEBHOOK_URL"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Browser Selector Primitive", () => {
  it("extracts text by tag, id, class, and attribute selectors", () => {
    const html = `
      <html>
        <head><title>Slingrun Pricing</title></head>
        <body>
          <h1 id="hero">Fractional Servers</h1>
          <div class="pricing-pro">$19 / mo</div>
          <span data-plan="enterprise">Custom</span>
        </body>
      </html>
    `;
    assert.equal(extractBySelector(html, "title"), "Slingrun Pricing");
    assert.equal(extractBySelector(html, "#hero"), "Fractional Servers");
    assert.equal(extractBySelector(html, ".pricing-pro"), "$19 / mo");
    assert.equal(extractBySelector(html, '[data-plan="enterprise"]'), "Custom");
  });
});

describe("Slingrun Cloud MVP", () => {
  it("registers tenant, deploys workflow, executes remote webhook & remote MCP, and records waitlist", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "slingrun-cloud-"));
    const cloud = await startCloudServer({ port: 0, dataDir: tmp });
    try {
      // 1. Landing page served at GET / and HEAD /
      const home = await fetch(`${cloud.url}/`);
      assert.equal(home.status, 200);
      const html = await home.text();
      assert.match(html, /slingrun/i);

      const headHome = await fetch(`${cloud.url}/`, { method: "HEAD" });
      assert.equal(headHome.status, 200);

      // 1a. SEO pages, robots.txt, and sitemap.xml
      const robots = await fetch(`${cloud.url}/robots.txt`);
      assert.equal(robots.status, 200);
      assert.match(await robots.text(), /sitemap\.xml/);

      const sitemap = await fetch(`${cloud.url}/sitemap.xml`);
      assert.equal(sitemap.status, 200);
      assert.match(await sitemap.text(), /stop-burning-ai-tokens-on-cron/);

      const guide = await fetch(`${cloud.url}/guides/deploy-remote-mcp-server`);
      assert.equal(guide.status, 200);
      assert.match(await guide.text(), /rel="canonical"/);

      // 1b. Live hero demo runner endpoint
      const demoRun = await fetch(`${cloud.url}/v1/demo/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: { arpuMonthly: 49, monthlyChurnPct: 3.5, cac: 320 } }),
      });
      assert.equal(demoRun.status, 200);
      const demoJson = (await demoRun.json()) as { ok: boolean; llmTokensUsed: number; output: { ltv: number } };
      assert.equal(demoJson.ok, true);
      assert.equal(demoJson.llmTokensUsed, 0);
      assert.equal(demoJson.output.ltv, 1120);

      // 1c. Live URL watcher demo blocks SSRF loopback targets
      const ssrfWatch = await fetch(`${cloud.url}/v1/demo/watch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "http://127.0.0.1:4200/health", selector: "title" }),
      });
      assert.equal(ssrfWatch.status, 422);
      const ssrfBody = (await ssrfWatch.json()) as { ok: boolean; error: string };
      assert.equal(ssrfBody.ok, false);
      assert.match(ssrfBody.error, /private\/loopback/i);

      // 2. Waitlist registration
      const wl = await fetch(`${cloud.url}/v1/waitlist`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "founder@slingrun.com" }),
      });
      assert.equal(wl.status, 201);

      // 3. Tenant registration
      const reg = await fetch(`${cloud.url}/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenant: "acme" }),
      });
      assert.equal(reg.status, 201);
      const { token } = (await reg.json()) as { token: string };
      assert.ok(token.startsWith("sr_live_"));

      // 4. Deploy workflow source
      const source = `
        import { defineWorkflow, s } from "slingrun";
        export default defineWorkflow({
          id: "double-num",
          description: "Doubles a positive number",
          input: s.object({ n: s.number().positive() }),
          output: s.object({ doubled: s.number() }),
          run({ input }) {
            return { doubled: input.n * 2 };
          },
        });
      `;
      const dep = await fetch(`${cloud.url}/v1/deploy`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ source }),
      });
      assert.equal(dep.status, 200);
      const depJson = (await dep.json()) as { webhookUrl: string; mcpUrl: string };

      // 5. Execute deployed webhook
      const hook = await fetch(depJson.webhookUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ n: 21 }),
      });
      assert.equal(hook.status, 200);
      const hookJson = (await hook.json()) as { output: { doubled: number } };
      assert.equal(hookJson.output.doubled, 42);

      // 6. Execute deployed Remote MCP tool
      const mcp = await fetch(depJson.mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "double-num", arguments: { n: 15 } },
        }),
      });
      assert.equal(mcp.status, 200);
      const mcpJson = (await mcp.json()) as { result: { structuredContent: { doubled: number } } };
      assert.equal(mcpJson.result.structuredContent.doubled, 30);

      // 7. Instant zero-friction free-tier provisioning + scoped Cloud secrets
      const instant = await fetch(`${cloud.url}/v1/auth/instant`, { method: "POST" });
      assert.equal(instant.status, 201);
      const instantJson = (await instant.json()) as { tenant: string; token: string; tier: string };
      assert.equal(instantJson.tier, "free");
      assert.ok(instantJson.token.startsWith("sr_live_"));

      const secRes = await fetch(`${cloud.url}/v1/secrets`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${instantJson.token}` },
        body: JSON.stringify({
          workflowId: "price-watch",
          key: "SLACK_WEBHOOK_URL",
          value: "https://hooks.slack.com/services/T/B/X",
        }),
      });
      assert.equal(secRes.status, 200);

      // 8. Public recipe catalog, shareable pages & selector memory
      const recipesApi = await fetch(`${cloud.url}/v1/recipes`);
      assert.equal(recipesApi.status, 200);
      const recipesJson = (await recipesApi.json()) as { ok: boolean; recipes: Array<{ slug: string }> };
      assert.equal(recipesJson.ok, true);
      assert.ok(recipesJson.recipes.some((r) => r.slug === "hn-radar"));

      const recipeHtml = await fetch(`${cloud.url}/r/hn-radar`);
      assert.equal(recipeHtml.status, 200);
      assert.match(await recipeHtml.text(), /npx slingrun clone hn-radar --deploy/);

      const suggestRes = await fetch(`${cloud.url}/v1/selectors/suggest?url=${encodeURIComponent("https://slingrun.com/")}`);
      assert.equal(suggestRes.status, 200);
      const suggestJson = (await suggestRes.json()) as { ok: boolean; suggestions: Array<{ selector: string }> };
      assert.equal(suggestJson.ok, true);
      assert.equal(suggestJson.suggestions[0]?.selector, "h1");

      // 9. CLI clone flow
      const cloneDir = join(tmp, "cloned");
      const cloneRes = spawnSync(
        process.execPath,
        [BIN_PATH, "clone", "hn-radar", cloneDir, "--json"],
        { encoding: "utf-8" },
      );
      assert.equal(cloneRes.status, 0, cloneRes.stderr);
      const cloneParsed = JSON.parse(cloneRes.stdout) as { ok: boolean; slug: string; workflowId: string };
      assert.equal(cloneParsed.ok, true);
      assert.equal(cloneParsed.slug, "hn-radar");
      assert.equal(cloneParsed.workflowId, "hn-radar");
    } finally {
      await cloud.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Watcher release regressions", () => {
  it("reads real descendants, skips fake markup and rejects empty baselines", () => {
    const html = `
      <script>document.write('<div class="quote"><span class="text">fake</span></div>')</script>
      <!-- <span class="text">comment</span> -->
      <style>.price {color: red}</style>
      <span class="text">unrelated</span><div class="price-tag">wrong</div>
      <section id="cloud"><div><h3>$19 <span>/ mo</span></h3></div></section>
      <div class="price">   </div>`;
    assert.equal(extractBySelector(html, ".quote .text"), null);
    assert.equal(extractBySelector(html, ".price"), null);
    assert.equal(extractBySelector(html, "#cloud h3"), "$19 / mo");
    assert.equal(extractBySelector(html, ".text"), "unrelated");
    const landing = readFileSync("site/index.html", "utf8");
    assert.match(extractBySelector(landing, "#cloud h3") ?? "", /^\$/);
  });

  it("reports the package version, suggests corrections and rejects malformed flags", () => {
    const run = (...args: string[]) => spawnSync(process.execPath, [BIN_PATH, ...args], { encoding: "utf8" });
    assert.equal(run("--version").stdout.trim(), VERSION);
    assert.match(run("recipies").stderr, /Did you mean recipes/);
    const typo = run("watch", "https://example.com", "--evry", "5m", "--json");
    assert.equal(typo.status, 1);
    assert.match(JSON.parse(typo.stdout).error.message, /--every/);
    assert.match(run("watch", "https://example.com", "--selector").stderr, /Missing value/);
    assert.match(run("watch", "https://example.com", "--every", "60m").stderr, /1h/);
  });

  it("keeps edits on failure and only publishes a verified replacement", () => {
    const dir = mkdtempSync(join(tmpdir(), "slingrun-watch-"));
    try {
      const mock = join(dir, "fixture.mjs");
      writeFileSync(mock, `import { fixture } from "${new URL("./transport.mjs", import.meta.url)}";
        globalThis.fetch = async () => { throw Error("Unexpected deployment"); };
        fixture(url => {
          if (url.host !== "example.com") throw Error("Unexpected destination");
          return { html: "<title>Example</title><h1>Heading</h1>", status: url.pathname.includes("missing") ? 404 : 200 };
        });`);
      const run = (url: string, selector: string, ...flags: string[]) =>
        spawnSync(process.execPath, [BIN_PATH, "watch", url, "--selector", selector, "--json", ...flags], {
          cwd: dir, encoding: "utf8", env: { ...process.env, HOME: dir, NODE_OPTIONS: "--import=" + mock },
        });
      const url = "https://example.com/";
      const first = run(url, "title");
      assert.equal(first.status, 0, first.stdout);
      const { filePath } = JSON.parse(first.stdout);
      writeFileSync(filePath, "// edited");
      assert.equal(run(url, "title").status, 1);
      const failed = run(url, ".missing", "--force", "--deploy");
      assert.equal(failed.status, 1);
      assert.match(JSON.parse(failed.stdout).error.message, /static HTML/);
      assert.equal(readFileSync(filePath, "utf8"), "// edited");
      assert.equal(existsSync(join(dir, ".slingrun/config.json")), false);
      assert.deepEqual(readdirSync(join(dir, "workflows")), ["watch-example-com.ts"]);
      assert.equal(run(url, "h1", "--force").status, 0);
      assert.match(readFileSync(filePath, "utf8"), /selector: "h1"/);
      assert.match(JSON.parse(run(url + "missing", "title").stdout).error.message, /HTTP 404/);
      const a = JSON.parse(run(url + "?item=a", "title").stdout);
      const b = JSON.parse(run(url + "?item=b", "title").stdout);
      assert(a.ok && b.ok);
      assert.notEqual(a.filePath, b.filePath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("excludes legacy and unsuccessful selector observations from suggestions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slingrun-selector-"));
    const db = new DatabaseSync(join(dir, "cloud.db"));
    db.exec(`CREATE TABLE public_selectors(host, path, selector, engine, hits, avg_latency_ms, last_verified_at);
      INSERT INTO public_selectors VALUES ('shop.example', '/', 'title', 'fetch-lite', 12, 42, 'old');`);
    db.close();
    const cloud = await startCloudServer({ port: 0, dataDir: dir });
    const request = globalThis.fetch;
    let page = { html: "", status: 200 };
    const restore = fixture(() => page);
    try {
      const url = "https://shop.example/";
      const suggestions = async () => (await (await request(cloud.url + "/v1/selectors/suggest?url=" + encodeURIComponent(url))).json()).suggestions;
      assert.deepEqual(await suggestions(), []);
      for (const [status, html, valid] of [
        [404, "<title>Error page</title>", false],
        [200, "<script>let html = '<title>fake</title>'</script>", false],
        [200, "<title>Real page</title>", true],
      ] as const) {
        page = { html, status };
        const result = await (await request(cloud.url + "/v1/demo/watch", {
          method: "POST", body: JSON.stringify({ url, selector: "title" }),
        })).json();
        assert.equal(result.ok, valid);
        assert.equal(result.status, status);
        assert.equal(result.extracted, valid ? "Real page" : null);
        assert.equal(Boolean(result.command), valid);
        assert.equal((await suggestions()).length, valid ? 1 : 0);
      }
      const preview = (url: string) => request(cloud.url + "/v1/demo/watch", {
        method: "POST", body: JSON.stringify({ url, selector: "title" }),
      });
      for (const bad of ["https://shop.example/?key=private", "https://user@shop.example/"]) {
        const rejected = await preview(bad);
        assert.equal(rejected.status, 400);
        assert.ok(!(await rejected.text()).includes(bad));
      }
      for (let i = 0; i < 9; i++) assert.equal((await preview(url)).status, 200);
      const limited = await preview(url);
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get("retry-after"), "60");
      assert.equal((await (await request(cloud.url + "/health")).json()).version, VERSION);
    } finally {
      restore();
      await cloud.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Public starter workflows", () => {
  it("runs every starter with editable defaults and detects changes only once", async () => {
    const { STARTERS } = await import("../src/cloud/starters.ts");
    const dir = mkdtempSync(join(tmpdir(), "slingrun-starters-"));
    const store = new SlingrunStore(":memory:");
    let title = "Slingrun";
    const restore = fixture(() => ({ html: "<title>" + title + "</title><h1>" + title + "</h1>", status: 200 }));
    try {
      assert.equal(new Set(STARTERS.map(r => r.slug)).size, 10);
      for (const r of STARTERS) writeFileSync(join(dir, r.slug + ".ts"), r.source);
      const all = await discoverWorkflows(dir);
      assert.equal(all.length, STARTERS.length);
      for (const r of STARTERS) {
        const wf = all.find(w => w.id === r.slug)!;
        assert.deepEqual(wf.trigger.defaultInput, r.defaultInput);
        assert.equal(wf.trigger.cron, r.schedule);
        const run = async () => {
          const record = await executeWorkflowFile({ filePath: wf.filePath, workflowId: r.slug, input: r.defaultInput, store });
          assert.equal(record.status, "ok", r.slug + " " + JSON.stringify(record.error));
          return record.output as Record<string, unknown>;
        };
        title = "Slingrun";
        const first = await run();
        if (r.category === "watcher") {
          assert.equal(first.alert, false);
          title = "Updated ".repeat(10);
          assert.equal((await run()).alert, true);
          assert.equal((await run()).alert, false);
        } else if (r.slug === "project-quote") {
          assert.deepEqual(first, { total: 1200, deposit: 300, balance: 900 });
        } else assert.ok(Object.keys(first).length >= 2);
      }
    } finally {
      restore();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
