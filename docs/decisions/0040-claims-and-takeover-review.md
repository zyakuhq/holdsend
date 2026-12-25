# 0040: Claims and takeover, reviewed

Date: 2026-12-25. Status: accepted.

## Context

[The final-audit brief](../final-audit.md) lists claims and takeover first under "Where to look hardest". It was the one area with no dedicated review, on the grounds that the never-twice suite covers it. A separate agent reviewed it, proving each defect with a failing test, and also looked at what that suite cannot reach.

It could not: the clock moved only between steps, so no sender was ever taken over while alive, no answer came late, and no server claim was lost. Removing the server's check that a request still holds its claim, the rule that "never twice" rests on, left the suite green.

## Found

With the same person signed in throughout, no order of events loses or doubles an item.

| # | Finding | Kind | What we did |
| --- | --- | --- | --- |
| 1 | An item whose backoff ends, or whose dead sender's claim goes stale, while a pass is sending something else was in no report: `nextWakeMs` counted only items not yet due. The scheduler set no timer, Background Sync resolved, `runBackgroundFlush` said `done`. The item waited for the next outside event. | other (stalls) | Fixed: such an item counts as due in 0 ms. |
| 2 | A flush already running does not notice that someone else signed in. With cookie sessions the rest goes out as the new person, and an item the server already has for the first person is created again for the second. | docs promise too much; can double | Documented in the web, React Native and server READMEs, production.md and `OutboxItem.owner`. The examples were safe: they send the item's owner. |
| 3 | An item waiting with more attempts than this sender's `maxAttempts` showed `sending`, was never sent, and `retry()` refused it. | wrong state shown | Fixed: `stuck`, and Try again works. |
| 4 | A sender that died on the last attempt left the reason of an earlier attempt (`server_busy`), though the docs say no value. | wrong state shown | Fixed: a claim clears the old reason. |
| 5 | The docs said attempts with no answer do not count. One whose sender died does. | docs promise too much | Documented. The behaviour stays: it stops an item that crashes the app from being tried for ever. |
| 6 | A server request that lost its claim and then returns a non-2xx result answers with it, though the other request created the item. | wrong state shown | Documented. Needs a `create` slower than `staleClaimMs` and a duplicate request at the same time; Try again gets the stored answer. |

## Choices

- **A pass that ends with `deferredOffline` sets no `nextCheckInMs`.** Otherwise it would now say 0, and an app's own scheduler that follows it would spin while offline. The built-in scheduler looks at `deferredOffline` first either way. A second review found that the examples registered a background sync on `nextCheckInMs` without reading `deferredOffline`; they now read both.
- **Finding 2 is not fixed in the library.** Only the app knows who is signed in, and only the server can check it without a race: a check in `send()` still leaves the moment between the check and the request.
- **The never-twice suite now has late requests, late answers, a server slow enough to lose its claim, purging, and Try again, Send and Discard at any point.** It fails when the claim check at completion is removed, and when `discard()` says `discarded` for an item that may exist; before, it passed with either.

## Limits

- A 401 for an item of someone else uses up attempts, so a tab that still thinks the first person is signed in can bring the item to `stuck`. It keeps its key, and Try again sends it.
- In a flush with several passes, one pass may report an item that the next pass then sends. The result is one more look that finds nothing, or one more background sync.
- The suite still has no failing saves, claim renewal, senders with different policies, clocks set back halfway or key conflicts. The reviewer's own generator covered all of these but renewal and key conflicts over 20,000 histories and found nothing; it is not in the repository.
- Core: 5,477 bytes, budget unchanged at 5,480.
