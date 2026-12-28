# 0042: Browser tests in three engines, Postgres tests on three versions

Date: 2026-12-28. Status: accepted.

## Context

`@holdsend/web` keeps what a person wrote in IndexedDB and uses Web Locks or a localStorage lease so one tab sends at a time. These differ between browser engines, but CI ran the browser scenarios in Chromium only, and the store contract ran over a fake IndexedDB only. The README said so. The server's race tests ran on Postgres 16 only.

## Decision

- The example scenarios run in Chromium, Firefox and WebKit on every pull request. `HOLDSEND_BROWSER` picks the engine; Chromium stays the default.
- The client store contract, two tabs writing at once, four tabs opening at once, and both kinds of sender lock run on each browser's own storage (`examples/notes/test/stores.mjs`).
- The real Postgres tests run on 15 (the oldest release still supported), 16 and 18.
- A scenario is skipped in an engine only when the engine lacks the feature. Today that is one: Background Sync, which only Chromium has.

## What the first run showed

The store contract, the two-tab writes, the locks and the Postgres tests passed everywhere at once. Ten browser scenarios failed, eight in WebKit and two in Firefox. All ten came from how the tests imitate a lost connection or a refused request, not from the packages:

- **WebKit, loading a page while offline.** Playwright's offline mode ends the navigation with an internal error before the service worker is asked. In WebKit the tests now make the server unreachable for real while the page loads. The page then opens from the service worker's cache, as it should.
- **WebKit, imitated refusals.** A test's route does not see a request that passes through a service worker. Those two scenarios now block the worker, in every engine.
- **Firefox, reconnecting after a page was loaded offline.** The page never got an `online` event. Firefox compares with the state the page started in, and takes that from the system's connection, not from the forced offline mode (`InitWasOffline` in `nsGlobalWindowInner.cpp`, read on 2026-12-28). With a system that is offline the two agree, so by that source the event fires. The tests fire it themselves in this one case; scenarios that go offline after loading still use Firefox's own event. This was read, not tried on a machine with its network off.

## Limits

WebKit from Playwright on Linux is not Safari on a phone. Gate 2 in [production.md](../production.md#what-10-needs-before-the-readme-changes) (real phones) is not met by this.
