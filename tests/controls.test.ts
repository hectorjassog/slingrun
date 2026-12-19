import { CronScheduler } from "../src/server/cron.ts";
import type { WorkflowMetadata } from "../src/runtime/sandbox.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { request } from "node:http";
import { startCloudServer } from "../src/cloud/server.ts";
import { WorkerPool, BusyError } from "../src/runtime/isolation.ts";
import { executeWorkflowFile } from "../src/runtime/sandbox.ts";
import { assertSafeHttpUrl, destination, publicFetch } from "../src/runtime/outbound.ts";
import { fixture } from "./transport.mjs";

it("rejects nonpublic destinations before transport and refuses redirects", async () => {
  const target = new URL("https://fixture.example/");
  for (const address of ["127.0.0.1", "0.0.0.0", "10.0.0.1", "172.16.0.1", "192.168.1.1",
    "169.254.169.254", "::1", "::", "fc00::1", "fe80::1", "::ffff:127.0.0.1"]) {
    assert.throws(() => assertSafeHttpUrl("https://" + (address.includes(":") ? "[" + address + "]" : address)));
    await assert.rejects(destination(target, async () => [
      { address: "93.184.216.34", family: 4 }, { address, family: address.includes(":") ? 6 : 4 },
    ]), /Blocked/);
  }
  for (const name of ["localhost", "metadata.google.internal"]) {
    assert.throws(() => assertSafeHttpUrl("https://" + name), /Blocked/);
  }
  let requests = 0;
  const restore = fixture(() => ({ status: ++requests === 1 ? 302 : 200, html: "" }));
  try {
    await assert.rejects(publicFetch(target.href, { signal: AbortSignal.timeout(500) }), /redirects/);
    assert.equal(requests, 1);
  } finally { restore(); }
});

it("enforces tenant and global capacity without queueing and releases slots on error", async () => {
  const pool = new WorkerPool();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const hold = () => pending;
  const active = [pool.run("a", hold), pool.run("a", hold)];
  await assert.rejects(pool.run("a", hold), BusyError);
  active.push(pool.run("b", hold));
  await assert.rejects(pool.run("c", hold), BusyError);
  release();
  await Promise.all(active);
  await assert.rejects(pool.run("a", async () => { throw Error("fixture"); }));
  assert.equal(await pool.run("a", async () => 1), 1);
});

const source = `import { defineWorkflow, s } from "slingrun";
export default defineWorkflow({ id: "counter", description: "Synthetic counter",
  trigger: { webhook: true, mcp: true }, input: s.object({}),
  output: s.object({ count: s.number(), marker: s.string() }),
  async run({state, secrets}) {
    const count = (await state.get("n") ?? 0) + 1;
    await state.set("n", count);
    return { count, marker: await secrets.get("MARKER") };
  }
});`;

it("keeps owner state and secret namespaces separate and scopes signed delivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-controls-"));
  const cloud = await startCloudServer({ port: 0, dataDir: dir });
  try {
    const post = (path: string, body: unknown, token?: string) => fetch(cloud.url + path, {
      method: "POST", headers: token ? { authorization: "Bearer " + token } : {}, body: JSON.stringify(body),
    });
    const owners: Array<{ tenant: string; token: string; hook: string }> = [];
    for (const tenant of ["alpha", "bravo"]) {
      const { token } = await (await post("/v1/auth/register", { tenant })).json();
      const hook = "/t/" + tenant + "/run/counter";
      owners.push({ tenant, token, hook });
      const padded = source + "//é" + " ".repeat(262144 - Buffer.byteLength(source + "//é"));
      assert.equal((await post("/v1/deploy", { source: padded }, token)).status, 200);
      const over = await post("/v1/deploy", { source: padded + "x" }, token);
      assert.equal(over.status, 413);
      assert.equal((await over.json()).limitBytes, 262144);
      assert.equal((await post("/v1/secrets", { workflowId: "counter", key: "MARKER", value: tenant }, token)).status, 200);
    }
    for (const { tenant, token, hook } of owners) {
      const other = owners.find(x => x.tenant !== tenant)!;
      assert.equal((await post(hook, {})).status, 401);
      assert.equal((await post(hook, {}, other.token)).status, 401);
      for (const method of ["tools/list", "tools/call"]) {
        const rpc = { jsonrpc: "2.0", id: 1, method, params: { name: "counter", arguments: {} } };
        assert.equal((await post("/t/" + tenant + "/mcp", rpc, other.token)).status, 401);
      }
      const large = await post(hook, { value: "x".repeat(512000) }, token);
      assert.equal(large.status, 413);
      assert.equal((await large.json()).limitBytes, 512000);
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(cloud.url + hook, { method: "POST", headers: { authorization: "Bearer " + token } },
          res => { res.resume(); resolve(res.statusCode); });
        req.on("error", reject);
        req.write(" ".repeat(256000));
        req.end(" ".repeat(256001));
      });
      assert.equal(status, 413);
      const valid = await fetch(cloud.url + hook, { method: "POST", headers: { authorization: "Bearer " + token },
        body: "{}" + " ".repeat(511998) });
      assert.deepEqual((await valid.json()).output, { count: 1, marker: tenant });
      const keyPath = "/v1/webhook-key?workflowId=counter";
      const { secret } = await (await post(keyPath, {}, token)).json();
      function signed() {
        const time = String(Math.floor(Date.now() / 1000)), nonce = randomUUID();
        const signature = createHmac("sha256", secret).update([time, nonce, "POST", hook, "{}"].join("\n")).digest("hex");
        return () => fetch(cloud.url + hook, { method: "POST", body: "{}", headers: {
          "x-slingrun-timestamp": time, "x-slingrun-nonce": nonce, "x-slingrun-signature": signature,
        } });
      }
      const send = signed();
      const delivery = await send();
      assert.equal(delivery.status, 200);
      assert.equal("output" in await delivery.json(), false);
      assert.equal((await send()).status, 409);
      await fetch(cloud.url + keyPath, { method: "DELETE", headers: { authorization: "Bearer " + token } });
      assert.equal((await signed()()).status, 401);
      const rpc = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "counter", arguments: {} } };
      const result = await (await post("/t/" + tenant + "/mcp", rpc, token)).json();
      assert.deepEqual(result.result.structuredContent, { count: 3, marker: tenant });

      // Secret key & size validation
      assert.equal((await post("/v1/secrets", { workflowId: "counter", key: "bad key!", value: "x" }, token)).status, 400);
      assert.equal((await post("/v1/secrets", { workflowId: "counter", key: "BIG_SECRET", value: "x".repeat(8193) }, token)).status, 413);

      // Owner can delete workflow and free slot; unauthenticated delete fails
      assert.equal((await fetch(cloud.url + "/v1/workflows/counter", { method: "DELETE" })).status, 401);
      const del = await fetch(cloud.url + "/v1/workflows/counter", { method: "DELETE", headers: { authorization: "Bearer " + token } });
      assert.equal(del.status, 200);
      assert.equal((await post(hook, {}, token)).status, 404);
    }
  } finally { await cloud.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("enforces the parent deadline while an independent job completes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-deadline-"));
  const pool = new WorkerPool(process.env.SLINGRUN_WORKER_IMAGE);
  try {
    const filePath = join(dir, "delayed.ts");
    writeFileSync(filePath, source.replace('const count =', 'await new Promise(r => setTimeout(r, 15000)); const count ='));
    const slow = executeWorkflowFile({ filePath, pool, workflowId: "a:wait", timeoutMs: 1200 });
    const normal = executeWorkflowFile({ filePath: "examples/calc-metrics.ts", pool, workflowId: "b:normal",
      input: { arpuMonthly: 49, monthlyChurnPct: 3.5, cac: 320 } });
    assert.equal((await slow).status, "timeout");
    assert.equal((await normal).status, "ok");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("pauses tenant execution without a configured public worker and serves health", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-gate-"));
  const prior = process.env.SLINGRUN_WORKER_IMAGE;
  delete process.env.SLINGRUN_WORKER_IMAGE;
  const cloud = await startCloudServer({ port: 0, publicUrl: "https://fixture.example", dataDir: dir });
  if (prior) process.env.SLINGRUN_WORKER_IMAGE = prior;
  try {
    const base = "http://127.0.0.1:" + cloud.port;
    for (const route of ["/v1/auth/instant", "/v1/deploy", "/v1/secrets", "/v1/webhook-key", "/t/alpha/mcp", "/t/alpha/run/counter"]) {
      assert.equal((await fetch(base + route, { method: "POST" })).status, 503);
    }
    assert.equal((await fetch(base + "/v1/workflows/counter", { method: "DELETE" })).status, 503);
    assert.equal((await (await fetch(base + "/health")).json()).hosting, "paused");
  } finally { await cloud.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("does not backfill the startup minute or double-run a scheduled minute", () => {
  let count = 0;
  const wf = { trigger: { cron: "* * * * *" } } as WorkflowMetadata;
  const scheduler = new CronScheduler([wf], () => { count++; });
  scheduler.start();
  try {
    const now = Date.now();
    scheduler.tick(new Date(now));
    assert.equal(count, 0);
    for (let i = 1; i <= 3; i++) {
      scheduler.tick(new Date(now + i * 60000));
      scheduler.tick(new Date(now + i * 60000));
    }
    assert.equal(count, 3);
  } finally { scheduler.stop(); }
});

if (process.env.SLINGRUN_WORKER_IMAGE) {
  it("checks worker readiness before offering production hosting and gates instant signup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sr-preflight-"));
    const prior = process.env.SLINGRUN_ALLOW_INSTANT;
    delete process.env.SLINGRUN_ALLOW_INSTANT;
    const cloud = await startCloudServer({ port: 0, publicUrl: "https://fixture.example", dataDir: dir });
    try {
      const base = "http://127.0.0.1:" + cloud.port;
      assert.equal((await (await fetch(base + "/health")).json()).hosting, "isolated");
      assert.equal((await fetch(base + "/v1/auth/instant", { method: "POST" })).status, 403);
    } finally {
      if (prior) process.env.SLINGRUN_ALLOW_INSTANT = prior;
      await cloud.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
