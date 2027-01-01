# 0046: A device's draft edits go in order, by a recipe and not by the library

Date: 2027-01-01. Status: accepted.

## Context

The Firefox browser job failed once on `main` on 2026-12-31, in "an edit after a reload sits on the unsent edit from before it". Both edits were stored and the second named the first, yet the page showed a conflict. The test's timing was the trigger, not the cause: the second edit's request got through while the first still sat in its backoff, so the server numbered the second one first. `readDraft` accepts only a parent that arrived earlier, so it read two roots.

A person meets the same thing without any test: one lost request, then a second edit, and the page asks them to settle a conflict with themselves. docs/drafts.md already told apps to send a device's updates in order, but not how, and our own example did not do it. An outbox does not do it alone: after an item with no answer it carries on with later ones (decision 0008).

## Choice

1. The notes example holds an edit back in `send` while the edit it was written on is still in the outbox and will go by itself. It returns "no answer", so no request is made and no attempt is used up. After a flush that sent something, the page calls `reconnected()` and kicks, so the held edit need not sit out its own backoff.
2. An edit that waits for the person (stuck, or too old to send without asking) holds nothing. The next edit falls back to its `baseRev`, as before.
3. docs/drafts.md shows the recipe. `test/drafts-in-order.test.ts` runs it from the page.

No package code changes.

## Alternatives

- **Let `readDraft` accept a base that arrived later.** It would remove the false conflict for every app, but "a parent arrived earlier" is what rules out cycles, and the drafts code has been frozen and audited for 1.0 (decision 0015). Worth another look after 1.0 if apps trip over it.
- **An ordered mode in the core.** Rejected in decision 0008, and the core is at its size budget.
- **Only fix the test's timing.** The page would still show the false conflict to people.

## Limits

- If the page closes in the middle of a send, the next edit waits up to `staleClaimMs` (two minutes) for the first to be taken over. Before, it went first and showed as a conflict.
- An app that sends drafts from several senders (a page and a service worker) must use the same `send` in each.
