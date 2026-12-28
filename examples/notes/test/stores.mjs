// @holdsend/web on the browser's own IndexedDB and Web Locks, with real tabs.
// The unit tests run the same store contract over a fake IndexedDB; an engine
// can differ from it, so the contract also runs here, in each engine.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { launchBrowser } from "./browser.mjs";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

export function runStoreScenarios() {
  let server;
  let base;
  let browser;

  before(async () => {
    const bundle = await build({
      entryPoints: [here("./stores-page.mjs")],
      bundle: true,
      write: false,
      format: "iife",
      // The contract checks compare plain JSON values with Node's helper.
      alias: { "node:util": here("./deep-equal.mjs") },
    });
    const script = bundle.outputFiles[0].text;
    server = createServer((req, res) => {
      if (req.url === "/page.js") return res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(script);
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end('<!doctype html><title>stores</title><script src="/page.js"></script>');
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
  });

  async function openTab(context) {
    const page = await context.newPage();
    await page.goto(base);
    await page.waitForFunction(() => window.stores !== undefined);
    return page;
  }

  test("stores: IndexedDbStore keeps the store contract on the browser's own IndexedDB", async (t) => {
    const context = await browser.newContext();
    const page = await openTab(context);
    const names = await page.evaluate(() => window.stores.checkNames);
    assert.ok(names.length >= 11, `expected every contract check, got ${names.length}`);
    for (const name of names) {
      await t.test(name, async () => {
        assert.equal(await page.evaluate((n) => window.stores.runCheck(n), name), "ok");
      });
    }
    await context.close();
  });

  test("stores: two tabs updating one queue at the same time lose nothing", async () => {
    const context = await browser.newContext();
    const tabs = [await openTab(context), await openTab(context)];
    const rounds = 100;
    await tabs[0].evaluate(() => window.stores.addCounter("two-tabs"));
    await Promise.all(tabs.map((tab, n) => tab.evaluate(([who, r]) => window.stores.countUp("two-tabs", who, r), [`tab-${n}`, rounds])));
    // Read by a third tab, after the two that wrote are gone.
    await Promise.all(tabs.map((tab) => tab.close()));
    const items = await (await openTab(context)).evaluate(() => window.stores.readAll("two-tabs"));
    assert.equal(items.find((i) => i.key === "counter")?.attempts, 2 * rounds, "every increment from both tabs");
    assert.equal(items.length, 1 + 2 * rounds, "every item both tabs added");
    await context.close();
  });

  test("stores: createWebStore gives every tab that opens at once a store that keeps things", async () => {
    const context = await browser.newContext();
    const tabs = await Promise.all(Array.from({ length: 4 }, () => openTab(context)));
    const durable = await Promise.all(tabs.map((tab) => tab.evaluate(() => window.stores.openWebStore("at-once"))));
    assert.deepEqual(durable, [true, true, true, true]);
    await context.close();
  });

  for (const via of ["web-lock", "lease"]) {
    test(`stores: one tab sends at a time, and closing it lets another send (${via})`, async () => {
      const context = await browser.newContext();
      const a = await openTab(context);
      const b = await openTab(context);
      assert.equal(await a.evaluate((v) => window.stores.holdLock(v), via), via);
      assert.equal(await b.evaluate((v) => window.stores.tryLock(v), via), "busy");
      await a.close();
      const end = Date.now() + 15_000;
      let got = "busy";
      while (got === "busy" && Date.now() < end) {
        got = await b.evaluate((v) => window.stores.tryLock(v), via);
        if (got === "busy") await new Promise((r) => setTimeout(r, 200));
      }
      assert.equal(got, via, "the other tab can send once the first is gone");
      await context.close();
    });
  }
}
