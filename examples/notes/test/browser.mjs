// Which browser engine the scenarios run in.
//
//   HOLDSEND_BROWSER=webkit npm run e2e      (chromium, firefox or webkit; default chromium)
//
// WebKit here is Playwright's own build of the engine Safari uses. It is not
// Safari: it cannot show what iOS does to a page in the background.
import { chromium, firefox, webkit } from "playwright";

const engines = { chromium, firefox, webkit };

export const browserName = process.env.HOLDSEND_BROWSER || "chromium";
if (!Object.hasOwn(engines, browserName)) throw new Error(`HOLDSEND_BROWSER must be chromium, firefox or webkit, not "${browserName}"`);

export const launchBrowser = () => engines[browserName].launch();

/**
 * A switch that makes `server` unreachable: it drops the connections it has
 * and every new one, as if the machine were gone.
 */
export function connectionCutter(server) {
  let cut = false;
  server.on("connection", (socket) => {
    if (cut) socket.destroy();
  });
  return (value) => {
    cut = value;
    if (cut) server.closeAllConnections();
  };
}

/**
 * Loads `url` in `page` while its context is offline, as a reload would, and
 * waits until the page is ready.
 *
 * Playwright's offline mode stops a WebKit navigation before the service
 * worker is asked ("WebKit encountered an internal error"). There, cut the
 * server's connections instead for as long as the page loads: the worker
 * then meets a real network failure and must answer from its cache. The old
 * page is left first, still offline, so it cannot start a send that the
 * navigation would kill halfway.
 */
export async function loadOffline(page, url, cutServer) {
  const load = async () => {
    await page.goto(url);
    await page.waitForSelector("body[data-ready='true']");
  };
  if (browserName !== "webkit") return load();
  await page.goto("about:blank");
  cutServer(true);
  try {
    await page.context().setOffline(false);
    await load();
    await page.context().setOffline(true);
  } finally {
    cutServer(false);
  }
}

/**
 * Ends offline mode for a page that was loaded during it.
 *
 * Firefox fires `online` only when the state differs from the one the page
 * started with, and takes that from the system's connection, not from
 * Playwright's offline mode (nsGlobalWindowInner::InitWasOffline). On a
 * device that is really offline it does fire, so fire it here. Scenarios
 * that go offline after loading use the browser's own event.
 */
export async function reconnectAfterOfflineLoad(page) {
  await page.context().setOffline(false);
  if (browserName !== "firefox") return;
  await page.waitForFunction(() => navigator.onLine);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
}
