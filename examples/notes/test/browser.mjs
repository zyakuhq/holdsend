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
