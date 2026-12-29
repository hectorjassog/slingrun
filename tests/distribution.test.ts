import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { metrics } from "../scripts/metrics.ts";
import { startCloudServer } from "../src/cloud/server.ts";
import { startManagement } from "../src/server/manage.ts";

const temp = () => mkdtempSync(join(tmpdir(), "slingrun-test-"));
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("both catalogs resolve a self-contained skill outside the checkout", (t) => {
  const dir = temp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const codex = json(".agents/plugins/marketplace.json");
  const claude = json(".claude-plugin/marketplace.json");
  assert.equal(claude.owner.name, "Slingrun");
  assert.deepEqual(codex.plugins[0].policy, { installation: "AVAILABLE", authentication: "ON_INSTALL" });
  assert.equal(codex.plugins[0].source.source, "local");
  for (const catalog of [codex, claude]) {
    assert.equal(catalog.name, "slingrun-local");
    assert.equal(catalog.plugins.length, 1);
    const [entry] = catalog.plugins;
    assert.equal(entry.name, "slingrun");
    const path = catalog === codex ? entry.source.path : entry.source;
    assert.equal(path, catalog === codex ? "./plugins/slingrun-codex" : "./plugins/slingrun");
    const installed = join(dir, catalog === codex ? "codex" : "claude");
    cpSync(path, installed, { recursive: true });
    const skill = readFileSync(join(installed, "skills/slingrun/SKILL.md"), "utf8");
    if (catalog === claude) {
      const manifest = json(join(installed, ".claude-plugin/plugin.json"));
      assert.equal(manifest.version, "1.2.1");
      assert.equal(manifest.privacyPolicyUrl, "https://slingrun.com/privacy");
      assert.equal(manifest.name, entry.name);
      assert.deepEqual(json(join(installed, ".mcp.json")), {
        mcpServers: { planner: { type: "http", url: "https://slingrun.com/mcp" } },
      });
      const docs = readFileSync(join(installed, "README.md"), "utf8");
      for (const tool of ["list_recipes", "inspect_recipe", "preview_schedule"]) {
        assert.ok(skill.includes(tool) && docs.includes(tool));
      }
      assert.match(skill, /^---\nname: slingrun\ndescription: .+\n---/);
      assert.doesNotMatch(skill, /slingrun (deploy|share|test|init)|npx /i);
      assert.doesNotMatch(skill + docs, /releases\/|audit\.mjs|MONITOR\.md|oauth|download/i);
      assert.match(skill, /Do not call any tool for this comparison/);
      assert.match(skill, /inconclusive/);
      assert.match(skill, /fresh destination observation/);
      assert.match(skill, /Label synthetic examples/);
      assert.match(docs, /https:\/\/slingrun.com\/privacy/);
      assert.equal(manifest.icon, "./.claude-plugin/icon.png");
      const icon = readFileSync(join(installed, manifest.icon));
      assert.equal(icon.readUInt32BE(16), icon.readUInt32BE(20));
      assert.ok(icon.readUInt32BE(16) >= 512 && icon.readUInt32BE(16) <= 2048 && icon.length < 2_000_000);
      continue;
    }
    const { $schema, ...portable } = json(join(installed, "plugin.json"));
    assert.equal($schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    assert.deepEqual(Object.keys(portable).sort(), ["description", "name", "version"]);
    assert.equal(portable.name, entry.name);
    assert.match(portable.version, /^\d+\.\d+\.\d+$/);
    assert.ok(portable.description);
    assert.equal(skill, readFileSync("SKILL.md", "utf8"));
    assert.match(skill, /^---\nname: slingrun\ndescription: .+\n---/);
    assert.match(skill, /close my laptop/);
    assert.match(skill, /shareable link for a client/);
  }
});

test("Management MCP stdio and HTTP against local Cloud", async (t) => {
  const dir = temp();
  const cloud = await startCloudServer({ port: 0, dataDir: dir });
  t.after(async () => {
    await cloud.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function register(tenant: string) {
    const response = await fetch(cloud.url + "/v1/auth/register", { method: "POST", body: JSON.stringify({ tenant }) });
    assert.equal(response.status, 201);
    return (await response.json()).token as string;
  }
  const token = await register("alice");
  const other = await register("bravo");
  const child = spawn(process.execPath, [resolve("bin/slingrun.mjs"), "mcp-manage"], {
    cwd: dir,
    env: { HOME: dir, PATH: process.env.PATH, SLINGRUN_TOKEN: token, SLINGRUN_CLOUD_URL: cloud.url },
  });
  t.after(() => {
    child.stdin.end();
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method: string, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, id: ++id, params }) + "\n");
    const line = (await lines.next()).value!;
    assert.ok(line);
    assert.ok(!line.includes(token) && !line.includes("private-marker"));
    const response = JSON.parse(line);
    assert.equal(response.id, id);
    return response.result;
  }
  async function call(name: string, args = {}) {
    return (await rpc("tools/call", { name, arguments: args })).structuredContent;
  }
  assert.ok((await rpc("initialize")).capabilities.tools);
  assert.deepEqual(
    (await rpc("tools/list")).tools.map((x: any) => x.name),
    (await call("capabilities")).tools,
  );
  const source = `import {defineWorkflow,s} from "slingrun";
    export default defineWorkflow({id:"pilot", description:"private-marker",input:s.object({n:s.number()}),
    trigger:{webhook:true,defaultInput:{n:1}},run({input}){return {n:input.n,secret:"private-marker"}}});`;
  assert.equal((await call("validate", { source })).id, "pilot");
  assert.equal((await call("dry-run", { source })).ok, true);
  assert.equal((await call("deploy", { source })).code, "APPROVAL_REQUIRED");
  assert.equal((await call("deploy", { source, approved: true })).id, "pilot");
  const hook = await fetch(cloud.url + "/t/alice/run/pilot", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: '{"n":3}',
  });
  assert.equal(hook.status, 200);
  assert.equal((await call("runs")).runs[0].status, "ok");
  async function remote(name: string, bearer: string, path = "/mcp/manage") {
    const response = await fetch(cloud.url + path, {
      method: "POST",
      headers: { authorization: "Bearer " + bearer },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes("private-marker") && !text.includes(bearer));
    return JSON.parse(text).result;
  }
  assert.equal((await remote("workflows", token)).structuredContent.workflows[0].id, "pilot");
  assert.equal((await remote("runs", token)).structuredContent.runs[0].workflowId, "pilot");
  assert.deepEqual((await remote("runs", other)).structuredContent.runs, []);
  assert.equal((await remote("workflows", token, "/mcp")).isError, true);
  assert.equal((await remote("delete", token)).isError, true);
  const change = { id: "pilot", approved: true };
  const failed = await call("config", { ...change, input: { n: "private-marker" } });
  assert.equal(failed.code, "CLOUD_400");
  assert.equal(failed.requiresUserInput, true);
  assert.equal((await call("config", { ...change, input: { n: 2 }, cron: "0 9 * * *" })).ok, true);
  assert.equal((await call("workflows")).workflows[0].cron, "0 9 * * *");
  const url = (await call("share", { source, approved: true })).shareUrl;
  assert.equal((await fetch(url)).status, 200);
  const key = "management-key-".repeat(3);
  process.env.SLINGRUN_MANAGE_TOKEN = key;
  const server = (await startManagement({ url: cloud.url, token: other }, 0))!;
  delete process.env.SLINGRUN_MANAGE_TOKEN;
  t.after(() => {
    server.close();
  });
  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = "http://127.0.0.1:" + address.port + "/mcp";
  assert.equal((await fetch(endpoint, { method: "POST" })).status, 401);
  async function http(name: string, args = {}) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: "Bearer " + key },
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args } }),
    });
    return (await response.json()).result.structuredContent;
  }
  assert.ok((await http("workflows")).workflows.every((w: { id: string }) => w.id !== "pilot"));
  assert.equal((await http("pause", change)).code, "CLOUD_404");
  const activation = await fetch(cloud.url + "/v1/shares/" + url.split("/").pop() + "/activate", {
    method: "POST",
    headers: { authorization: "Bearer " + other, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(activation.status, 201);
  const measured = metrics(dir);
  assert.equal(measured.externalRecipientsActivated, 1);
  assert.equal(measured.knownSetupTimes, 1);
  assert.equal((await call("pause", change)).paused, true);
  assert.equal((await call("resume", change)).paused, false);
  assert.equal((await call("delete", change)).ok, true);
  assert.deepEqual((await call("workflows")).workflows, []);
});

test("day seven counts owners and the last due minute, not attempts or manual successes", (t) => {
  const dir = temp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cloud = new DatabaseSync(join(dir, "cloud.db"));
  const runtime = new DatabaseSync(join(dir, "runtime.db"));
  cloud.exec(`CREATE TABLE deployments(tenant,workflow_id,metadata_json,paused,created_at);
    CREATE TABLE shares(id,owner_tenant); CREATE TABLE share_activations(share_id,tenant,workflow_id,created_at);
    INSERT INTO shares VALUES (1,'owner'),(2,'owner'),(3,'test-user'),(4,'staff');
    INSERT INTO share_activations VALUES (1,'owner','self','2026-01-01'),(1,'client','copy','2026-01-01'),
    (2,'paused','copy','2026-01-01'),(1,'test-user','copy','2026-01-01');`);
  runtime.exec("CREATE TABLE runs(workflow_id,trigger,status,dry_run,created_at,duration_ms)");
  const at = (day: number) => new Date(2026, 0, day, 9).toISOString();
  for (const key of [
    "owner:one",
    "owner:two",
    "owner:self",
    "client:copy",
    "paused:copy",
    "stopped:one",
    "failed:one",
    "missing:one",
    "pending:one",
    "slow:one",
    "test-user:copy",
    "staff:one",
  ]) {
    const [owner, id] = key.split(":");
    const cron = owner === "slow" ? "0 9 2 * *" : "0 9 * * *";
    cloud
      .prepare("INSERT INTO deployments VALUES (?,?,?,?,?)")
      .run(
        owner,
        id,
        JSON.stringify({ trigger: { cron } }),
        Number(owner === "paused" || owner === "stopped" || id === "self"),
        at(1),
      );
    const run = (day: number, status = "ok", trigger = "cron", dry = 0) =>
      runtime.prepare("INSERT INTO runs VALUES (?,?,?,?,?,100)").run(key, trigger, status, dry, at(day));
    if (owner === "paused") {
      run(2, "error");
      continue;
    }
    if (owner === "pending") {
      run(8);
      continue;
    }
    run(2);
    if (owner === "missing") {
      run(8);
      run(9, "ok", "webhook");
      run(9, "ok", "cron", 1);
      continue;
    }
    if (owner === "client") run(9, "error");
    if (owner !== "slow") run(9, owner === "failed" ? "error" : "ok");
  }
  cloud.close();
  runtime.close();
  const result = metrics(dir, Date.parse(at(10)), ["staff"]);
  assert.deepEqual(result, {
    onboardingTotals: null,
    creatorsWithFirstSuccess: 6,
    medianSetupToResultMs: 86400100,
    knownSetupTimes: 6,
    independentCreatorsIssuingLinks: 1,
    eligibleRecipientVisits: null,
    externalRecipientsActivated: 2,
    externalRecipientsSucceeded: 1,
    creatorsWithSuccessfulRecipient: 1,
    creatorsWithMultipleSuccessfulRecipients: 0,
    ownersWithSecondSuccessfulWorkflow: 1,
    currentActiveRecurringOwners: 6,
    pendingOwners: 1,
    noRepeatDueWorkflows: 1,
    missingRepeatWorkflows: 1,
    failedRepeatWorkflows: 1,
    day7: { qualifiedActiveOwners: 2, target: 100, basis: result.day7.basis },
  });
});

test("remote MCP forecasts public recipes without account access or execution", async (t) => {
  const dir = temp();
  const cloud = await startCloudServer({ port: 0, dataDir: dir });
  t.after(async () => {
    await cloud.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = (method: string, params = {}, headers: Record<string, string> = {}, path = "/mcp") =>
    fetch(cloud.url + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const call = async (name: string, args = {}) =>
    (await (await post("tools/call", { name, arguments: args })).json()).result;
  assert.equal((await post("tools/list", {}, {}, "/mcp/manage")).status, 401);
  assert.equal((await post("tools/list", {}, { origin: "https://other.invalid" })).status, 403);
  assert.equal((await post("tools/list", { data: "x".repeat(17000) })).status, 413);
  assert.equal((await (await post("initialize")).json()).result.serverInfo.name, "slingrun");
  const listed = await (await post("tools/list")).json();
  assert.deepEqual(
    listed.result.tools.map((t: { name: string }) => t.name),
    ["list_recipes", "inspect_recipe", "preview_schedule"],
  );
  const url = "https://example.invalid/private";
  for (const [name, args] of [
    ["list_recipes", { url }],
    ["inspect_recipe", { slug: url }],
    ["inspect_recipe", { slug: "uptime-alert", url }],
    ["preview_schedule", { cron: url }],
  ] as const) {
    const rejected = await call(name, args);
    assert.equal(rejected.isError, true);
    assert.ok(!JSON.stringify(rejected).includes(url));
  }
  const recipes = (await call("list_recipes")).structuredContent.recipes;
  assert.equal(recipes.length, 5);
  for (const { slug } of recipes) {
    const detail = (await call("inspect_recipe", { slug })).structuredContent;
    assert.ok(detail.exampleInputs);
    assert.ok(!("source" in detail));
    assert.ok(detail.forecast.runsIn30Days > 0);
  }
  const preview = (await call("preview_schedule", { cron: "*/5 * * * *" })).structuredContent;
  assert.equal(preview.runsIn30Days, 8640);
  assert.equal(preview.nextRuns.length, 5);
  for (const name of ["workflows", "runs", "deploy", "delete", "share", "validate", "dry-run"]) {
    const reply = await call(name, { source: "private-marker" });
    assert.equal(reply.isError, true);
    assert.ok(!JSON.stringify(reply).includes("private-marker"));
  }
  assert.equal((await call("preview_schedule", { cron: "70 * * * *" })).isError, true);
  assert.equal((await call("inspect_recipe", { slug: "constructor" })).isError, true);
});

test("OpenAI directory package declares only public read-only tools and complete review assets", () => {
  const dir = "integrations/openai";
  const plugin = json(join(dir, "plugin.json"));
  const meta = plugin.extensions["com.openai"];
  const servers = json(join(dir, "mcp.json")).mcpServers;
  assert.deepEqual(Object.keys(servers), ["slingrun"]);
  assert.equal(servers.slingrun.url, "https://slingrun.com/mcp");
  assert.equal(servers.slingrun.extensions["com.openai"].auth.type, "none");
  assert.equal(meta.review.test_cases.positive.length, 5);
  assert.equal(meta.review.test_cases.negative.length, 3);
  for (const path of [meta.interface.logo, meta.interface.composerIcon, "skills/slingrun/SKILL.md", "README.md"]) {
    assert.ok(readFileSync(join(dir, path)).length);
  }
  assert.equal(meta.review.demo_recording_url, "https://slingrun.com/directory-demo.mp4");
  assert.equal(readFileSync("site/directory-demo.mp4").toString("ascii", 4, 8), "ftyp");
});

test("discover, deploy, run and hand off a starter between independent accounts", async t => {
  const dir = temp();
  const cloud = await startCloudServer({ port: 0, dataDir: dir });
  t.after(async () => {
    await cloud.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const page = async (path: string) => {
    const r = await fetch(cloud.url + path);
    assert.equal(r.status, 200, path);
    return r.text();
  };
  const home = await page("/");
  const map = await page("/sitemap.xml");
  const agents = await page("/llms.txt");
  for (const slug of ["run-typescript-on-a-schedule", "share-a-script-with-a-client", "website-change-alerts"]) {
    const path = "/guides/" + slug;
    for (const index of [home, map, agents]) assert.ok(index.includes(path));
    assert.ok((await page(path)).includes('rel="canonical" href="https://slingrun.com' + path + '"'));
  }
  const app = await page("/app");
  assert.ok(app.includes("Deploy daily report"));
  for (const html of [home, app]) {
    const inline = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(inline);
    new Function(inline[1]);
  }
  const catalog = JSON.parse(await page("/v1/recipes")).recipes;
  assert.equal(new Set(catalog.map((r: { slug: string }) => r.slug)).size, 15);
  for (const r of catalog) {
    assert.ok(map.includes("/r/" + r.slug + "</loc>"));
    assert.ok((await page("/r/" + r.slug)).includes("clone " + r.slug));
  }
  const post = (path: string, body = {}, headers = {}) =>
    fetch(cloud.url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const account = async () => ({ authorization: "Bearer " + (await (await post("/v1/auth/instant")).json()).token });
  const creator = await account();
  const client = await account();
  const load = async (slug: string) => JSON.parse(await page("/v1/recipes/" + slug)).recipe;
  const report = await load("daily-window");
  const start = performance.now();
  const deploy = () => post("/v1/deploy", { source: report.source }, { ...creator, "if-none-match": "*" });
  const deployed = await (await deploy()).json();
  assert.equal(deployed.cron, report.schedule);
  const first = await (await post(new URL(deployed.webhookUrl).pathname, report.defaultInput, creator)).json();
  assert.equal(first.status, "ok");
  assert.equal(Date.parse(first.output.toExclusive) - Date.parse(first.output.fromInclusive), 86400000);
  t.diagnostic("Local API deploy and first run in ms " + Math.round(performance.now() - start));
  assert.equal((await deploy()).status, 412);
  const quote = await load("project-quote");
  const share = await (await post("/v1/shares", { source: quote.source }, creator)).json();
  const path = "/v1/shares/" + share.shareId;
  const input = { ...quote.defaultInput, hours: 8 };
  assert.equal((await post(path + "/preview", { input })).status, 200);
  const copy = await (await post(path + "/activate", { input, cron: null }, client)).json();
  assert.equal(copy.cron, null);
  const run = await post(new URL(copy.webhookUrl).pathname, input, client);
  assert.equal((await run.json()).output.total, 600);
  const result = metrics(dir);
  assert.equal(result.creatorsWithFirstSuccess, 1);
  assert.equal(result.externalRecipientsSucceeded, 1);
  assert.equal(result.creatorsWithSuccessfulRecipient, 1);
  assert.equal(result.knownSetupTimes, 1);
});

test("hosted request budgets isolate owners and expire at the next minute", async () => {
  const { WorkerPool } = await import("../src/runtime/isolation.ts");
  const pool = new WorkerPool();
  for (let i = 0; i < 60; i++) assert.ok(pool.allowOutbound("a", "https://example.com/" + i, 0));
  assert.equal(pool.allowOutbound("a", "https://Example.com./", 1), false);
  assert.ok(pool.allowOutbound("b", "https://example.com/", 1));
  for (let i = 0; i < 60; i++) assert.ok(pool.allowOutbound("a", "https://other.example/", 2));
  assert.equal(pool.allowOutbound("a", "https://third.example/", 59999), false);
  assert.ok(pool.allowOutbound("a", "https://example.com/", 60000));
});

test("Antigravity bundles canonical guidance, branding and only the public planner", t => {
  const dir = temp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync("integrations/antigravity", dir, { recursive: true });
  const manifest = json(join(dir, "plugin.json"));
  assert.equal(manifest.name, "slingrun");
  assert.equal(manifest.displayName, "Slingrun");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.suggestedPrompts.length, 3);
  assert.equal(manifest.logo, "assets/icon.png");
  const logo = readFileSync(join(dir, manifest.logo));
  assert.equal(logo.readUInt32BE(16), logo.readUInt32BE(20));
  assert.ok(logo.readUInt32BE(16) >= 128);
  assert.match(readFileSync(join(dir, "README.md"), "utf8"), /agy plugin uninstall slingrun/);
  assert.deepEqual(json(join(dir, "mcp_config.json")), {
    mcpServers: { planner: { url: "https://slingrun.com/mcp" } },
  });
  const skill = readFileSync(join(dir, "skills/slingrun/SKILL.md"), "utf8");
  assert.ok(skill.startsWith(readFileSync("SKILL.md", "utf8")));
  for (const tool of ["list_recipes", "inspect_recipe", "preview_schedule"]) assert.ok(skill.includes(tool));
});

test("starter drafts use fixed templates, validated inputs and anonymous counters", async t => {
  const dir = temp();
  const cloud = await startCloudServer({ port: 0, dataDir: dir });
  t.after(async () => {
    await cloud.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const submit = (body: unknown, endpoint = "starter", origin = cloud.url) =>
    fetch(cloud.url + "/v1/demo/" + endpoint, {
      method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body),
    });
  const report = { kind: "schedule", hour: 17, report: 'Returns "UK" $&', source: "untrusted" };
  const { recipe } = await (await submit(report)).json();
  assert.equal(recipe.schedule, "0 17 * * *");
  assert.equal(recipe.defaultInput.report, report.report);
  assert.ok(!recipe.source.includes("untrusted"));
  assert.ok(recipe.source.includes(JSON.stringify(report.report)));
  const share = { kind: "share", hours: 2.5, hourlyRate: 50, depositPercent: 10 };
  const quote = (await (await submit(share)).json()).recipe;
  assert.ok(!quote.source.includes("cron:"));
  assert.equal(quote.defaultInput.hours, 2.5);
  const monitor = { kind: "monitor", url: "https://example.org/", selector: "h1" };
  assert.equal((await (await submit(monitor)).json()).recipe.defaultInput.url, monitor.url);
  for (const input of [null, {}, { ...report, hour: 24 }, { ...report, hour: 0.5 },
    { ...share, depositPercent: 101 }, { ...monitor, url: "https://example.org/?key=123" },
    { ...monitor, url: "https://a:b@example.org/" }, { ...monitor, selector: "" }]) {
    assert.equal((await submit(input)).status, 400);
  }
  assert.equal((await submit(report, "starter", "https://other.example")).status, 403);
  assert.equal((await submit({stage: "signup"}, "event")).status, 400);
  assert.equal((await submit({stage: "preview"}, "event")).status, 200);
  assert.deepEqual(metrics(dir).onboardingTotals, { preview: 1 });
});

test("all skills cover safe recovery and only non-Claude packages link to the audit", () => {
  for (const dir of ["plugins/slingrun", "plugins/slingrun-codex", "integrations/openai", "integrations/antigravity"]) {
    const skill = readFileSync(join(dir, "skills/slingrun/SKILL.md"), "utf8");
    if (dir !== "plugins/slingrun") {
      assert.equal(json(join(dir, "plugin.json")).version, "1.2.0");
      assert.match(skill, /releases\/tag\/plugins-v1\.2\.0/);
    }
    assert.match(skill, /plain TypeScript workflow/);
    assert.match(skill, /Never replay an uncertain write/);
  }
});
