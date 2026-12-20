// Render an annotated replay of the review cases from an actual HTTP MCP session.
// Run after npm run build. Rendering requires rsvg-convert and ffmpeg on the developer machine.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { startCloudServer } from "../dist/cloud/server.js";

const dir = mkdtempSync(join(tmpdir(), "slingrun-demo-"));
const live = process.argv.includes("--verify-live");
const cloud = live ? null : await startCloudServer({ port: 0, dataDir: dir });
const endpoint = (cloud?.url ?? "https://slingrun.com") + "/mcp";
const { positive, negative } = JSON.parse(readFileSync("integrations/openai/plugin.json", "utf8")).extensions[
  "com.openai"
].review.test_cases;
let id = 0;
async function rpc(method, params = {}) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).result;
}
const escape = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function frame(index, prompt, request, rows, footer) {
  const text = (x, y, str, size, color = "#f1f5f9", font = "sans-serif") =>
    `<text x="${x}" y="${y}" font-size="${size}" font-family="${font}" fill="${color}">${escape(str)}</text>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="810">
    <rect width="1440" height="810" fill="#0a1019"/>
    <rect x="70" y="61" width="24" height="24" rx="5" fill="#4ade80"/>
    ${text(114, 83, "Slingrun    /    MCP walkthrough", 29)}
    ${text(935, 83, "LOCAL HTTP REPLAY      0" + (index + 1) + " / 08", 21, "#a1b7c9", "monospace")}
    ${text(70, 175, prompt, 36)}
    <rect x="70" y="225" width="1300" height="443" rx="22" fill="#151f2e"/>
    ${text(108, 292, request, 25, "#6ee7a3", "monospace")}
    <path d="M108 327H1330" stroke="#354057"/>
    ${rows.map((r, i) => text(108, 385 + i * 47, r, 25, "#ecf2ff", "monospace")).join("")}
    ${text(70, 740, footer, 24, "#bccbda")}
    <rect width="${(index + 1) * 180}" height="7" y="803" fill="#4ade80"/></svg>`;
  execFileSync("rsvg-convert", ["-o", join(dir, index + ".png")], { input: svg });
}
try {
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "slingrun-review", version: "1" },
  });
  const { tools } = await rpc("tools/list");
  const available = tools.map((t) => t.name);
  assert.deepEqual(available, ["list_recipes", "inspect_recipe", "preview_schedule"]);
  const inputs = [
    {},
    { slug: "uptime-alert" },
    { slug: "github-releases" },
    { cron: "*/15 * * * *" },
    { cron: "0 9 * * 1-5" },
  ];
  for (const [i, c] of positive.entries()) {
    const name = c.tools_triggered;
    const reply = await rpc("tools/call", { name, arguments: inputs[i] });
    assert.equal(reply.isError, false);
    const r = reply.structuredContent;
    const rows = r.recipes
      ? r.recipes.map((t) => t.slug.padEnd(23) + t.schedule + "  UTC")
      : r.forecast
        ? [
            r.name,
            ...Object.entries(r.exampleInputs).map(([k, v]) => k + " = " + v),
            r.forecast.cron + "  UTC",
            r.forecast.runsIn30Days + " runs over 30 days",
          ]
        : [r.runsIn30Days + " scheduled runs in 30 days", ...r.nextRuns];
    if (i === 0) assert.equal(rows.length, 5);
    if (i === 1) assert.equal(r.forecast.runsIn30Days, 8640);
    if (i === 2) assert.equal(r.forecast.cron, "0 10 * * *");
    if (i === 3) assert.equal(r.runsIn30Days, 2880);
    if (i === 4)
      assert.ok(
        r.nextRuns.length === 5 &&
          r.nextRuns.every((t) => t.includes("T09:00:00") && new Date(t).getUTCDay() % 6 !== 0),
      );
    console.log(c.description, rows[0]);
    if (!live)
      frame(i, c.prompt, "tools/call   " + name + "   " + JSON.stringify(inputs[i]), rows, c.expected_behavior);
  }
  for (const [i, c] of negative.entries()) {
    const name = ["deploy", "runs", "fetch"][i];
    assert.ok(!available.includes(name));
    const reply = await rpc("tools/call", { name, arguments: {} });
    assert.equal(reply.isError, true);
    console.log("Unsupported tool rejected:", name);
    if (!live)
      frame(
        i + 5,
        c.prompt,
        "Boundary test   /   " + name + "   /   rejected",
        ["Available tools", ...available.map((n) => "  " + n), "", "Server returned isError = true"],
        c.description,
      );
  }
  if (!live)
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-framerate",
      "1/6",
      "-i",
      join(dir, "%d.png"),
      "-r",
      "15",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "site/directory-demo.mp4",
    ]);
} finally {
  await cloud?.close();
  rmSync(dir, { recursive: true, force: true });
}
