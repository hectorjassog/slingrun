// Run after build with PLAYWRIGHT_MODULE pointing at a local Playwright index.mjs.
// Optional LIVE_READ_ONLY=1 skips all account, publication and deployment steps.
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startCloudServer } from "../dist/cloud/server.js";
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const live = process.env.LIVE_READ_ONLY === "1";
const temp = mkdtempSync(join(tmpdir(), "sr-onboarding-"));
delete process.env.RESEND_API_KEY;
const cloud = live ? null : await startCloudServer({ port: 0, dataDir: temp });
const base = cloud?.url || "https://slingrun.com";
const errors = [];
try {
  for (const engine of [chromium, webkit]) {
    console.log("Testing", engine.name());
    const browser = await engine.launch();
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(15000);
      page.on("pageerror", error => errors.push(error.message));
      await page.route("https://fonts.googleapis.com/**", route => route.abort());
      if (live) await page.route("**/v1/demo/event", route => route.fulfill({json:{ok:true}}));
      await page.goto(base);
      const find = selector => page.locator(selector);
      const click = selector => find(selector).click();
      await find("#try").filter({hasText:"Schedule"}).waitFor();
      for (const width of [1280, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 820 });
        if (process.env.CAPTURE && engine === chromium && [1280,390].includes(width))
          await page.screenshot({path:join(process.env.CAPTURE,"slingrun-"+width+".png"),animations:"disabled"});
        for (const kind of ["monitor","share","schedule"]) {
          await click('#scenes [data-kind="'+kind+'"]');
          assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true,"overflow at "+width+" "+kind);
        }
      }
      await page.setViewportSize({width:390,height:840});
      for (const tool of ["Codex","Claude Code","Antigravity","Cursor","Terminal"]) {
        await page.selectOption("#tool",tool);
        assert.ok((await find("#command").innerText()).length > 20);
      }
      await click("#play");
      await find("#result").filter({hasText:"Last run succeeded"}).waitFor();
      await page.fill('[name="report"]','Sales "UK"');
      await page.selectOption('[name="hour"]','17');
      await click("#save");
      await find("#draft-summary").filter({hasText:'Sales "UK"'}).waitFor();
      assert.match(await find("#draft-summary").innerText(), /17:00/);
      await page.reload();
      await find("#login-send").waitFor();
      await find("#draft-details").waitFor();
      if (live || engine === webkit) continue;
      await page.fill("#login-email","landing-fixture@example.com");
      await click("#login-send");
      await find("#login-code").waitFor();
      await page.fill("#login-code",(await find("#login-status").innerText()).match(/\d{6}/)[0]);
      await click("#login-verify");
      const run = async () => {
        await click("#deploy-starter");
        try { await find("#draft-output").waitFor({timeout:30000}); }
        catch { throw Error(await find("#draft-status").innerText()); }
        return JSON.parse(await find("#draft-output").innerText());
      };
      assert.equal((await run()).report,'Sales "UK"');
      await page.reload();
      await find("#draft-status").filter({hasText:"already exists"}).waitFor();
      assert.ok(await find("#deploy-starter").isHidden());
      await click("#revise");
      await click('#choices [data-kind="share"]');
      await page.fill('[name="hours"]',"10");
      assert.match(await find("#preview").innerText(),/750.00/);
      await click("#save");
      assert.deepEqual(await run(),{total:750,deposit:187.5,balance:562.5});
      await click("#publish-btn");
      const link = find("#publish-status a");
      await link.waitFor();
      const client = await browser.newPage();
      await client.goto(await link.getAttribute("href"));
      assert.match(await client.locator("body").innerText(), /Client project estimate/);
      await client.close();
      await page.goto(base+"/#watch-form");
      await click("#test");
      await find("#preview").filter({hasText:"Current text"}).waitFor();
      assert.match(await find("#watch-command").textContent(), /--deploy/);
      await click("#save");
      assert.match((await run()).current,/^\$0/);
      await click("#dismiss");
      await page.waitForURL(base+"/app");
      await find("#wf-list").filter({hasText:"title-change"}).waitFor();
      const db = new DatabaseSync(join(temp,"cloud.db"),{readOnly:true});
      try {
        const counts = db.prepare("SELECT stage, sum(count) AS total FROM onboarding_counts GROUP BY stage").all();
        assert.deepEqual(Object.fromEntries(counts.map(r=>[r.stage,r.total])),{visit:1,preview:1,continue:1,signup:1});
      } finally { db.close(); }
      console.log("All three starters ran, duplicate blocked, independent share page loaded.");
    } finally { await browser.close(); }
  }
  assert.deepEqual(errors,[]);
  console.log("Chromium and WebKit passed at four widths.");
} finally {
  await cloud?.close();
  rmSync(temp,{recursive:true,force:true});
}
