// End-to-end: the plain notes page, the emergency page and the drafts page in a real browser.
//
//   npm run e2e                              (from the repository root, after npm run build)
//   HOLDSEND_BROWSER=webkit npm run e2e      (or firefox; the default is chromium)
import { runDraftScenarios } from "./drafts.mjs";
import { runEmergencyScenarios } from "./emergency.mjs";
import { runNotesScenarios } from "./scenarios.mjs";
import { runStoreScenarios } from "./stores.mjs";

runNotesScenarios();
runEmergencyScenarios();
runDraftScenarios();
runStoreScenarios();
