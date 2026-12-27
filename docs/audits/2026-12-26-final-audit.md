# Final audit before 1.0 (2026-12-26)

Read at commit `ab6ea18`, the code of 0.3.0 (its tag was not made yet). The brief is [final-audit.md](../final-audit.md). Two separate agents that did not write the code did it, one for the client packages and one for the server, the contract checks and what gets published. Each proved its findings with tests that fail on that commit.

**Result: nothing sends an item twice, and nothing loses an item the app was told is kept.** The most serious finding is number 1.

## Findings

| # | Finding | Kind | What we did |
| --- | --- | --- | --- |
| 1 | Two storage checks at once wrote to one key and read each other's value. Two calls to `isDurable()` could say `false` on a working disk, and with three or more tabs opening at once `createWebStore` gave some a memory store. What is written there is gone when the tab closes, though the app is told it is not durable. | wrong state shown | Fixed: every check has its own key. |
| 2 | The idempotency store checks passed a store that ignores case or accents in ids, or cuts them at 64 characters. One person's request then gets another's answer and their item is never created. [Decision 0037](../decisions/0037-drafts-review.md) had fixed the same gap in the draft log checks only. | weak test | New check, and the rule is in the server README and production.md. |
| 3 | The checks passed a store whose purge reads stale claims and then deletes them by key. If the request commits in between, its record is deleted and a retry creates a second copy. | weak test | New check. |
| 4 | `completedTtlMs: Infinity` made every request fail on Postgres; `staleClaimMs: Infinity` broke `purgeExpired()`. | other (stalls) | Fixed: `Infinity` means for ever for the first; other impossible values throw when the store is made. |
| 5 | With a database default of REPEATABLE READ or SERIALIZABLE, `claim()` threw for about four in ten of the duplicates that arrived together. Each item was still created once. | other (errors) | Fixed: it tries again. |
| 6 | `fromMmkv` did not fit react-native-mmkv 4 (`remove()` instead of `delete()`). The queue worked; `removeItem` threw. | API | Fixed before the freeze: either method will do. |
| 7 | An attempt timeout longer than a timer holds ended every attempt after 1 ms. | other (stalls) | Fixed: limited to what a timer holds. |
| 8 | A `headerOptions` that throws, or a written time no date can hold, failed the whole flush after the item was claimed. | other (stalls) | Fixed: a failed attempt of that item, and `add()` refuses such a time. |
| 9 | The device store checks never changed an item's key, so they passed a store that keeps the old row next to the new one. | weak test | New check. |
| 10 | `concurrentTransactions` could be left out of the idempotency harness, which skipped the check at commit without a word. | weak test | Required. |
| 11 | The checks passed a store that replays `0`, `false` or `""` as `null`, and a draft log that keeps ten of 100 `resolves`. | weak test | Added to the existing checks. |
| 12 | The docs' erasure steps leave draft updates, with the full text, behind. | docs promise too much | Documented. |
| 13 | A `resourceRef` too long for a Postgres index (more than about 2,700 bytes) fails on every retry. | other (stalls) | Documented. Ordinary ids are far shorter. |
| 14 | `MemoryIdempotencyStore` replayed an absent body as `undefined`; the type says `null`. | other | Fixed. |
| 15 | The notes example answered 500 to a note with a NUL character, on every retry. | other (example) | Fixed for notes and emergency messages: 400. |
| 16 | `sendAll()` with no owner means messages without an owner; `flush()` with no owner means everyone's. | API | Kept and documented ([decision 0041](../decisions/0041-final-audit-fixes.md)). |
| 17 | A sender with shorter `retryDelaysMs` ignores a longer wait set by another sender. Same key, so nothing doubles. | docs promise too much | Documented. |
| 18 | The README said 0.2 in one place and 0.3.0 in another. | docs | Fixed. |

## Drafts

Neither reviewer found anything in the drafts code that needs an API change. The second condition of [decision 0015](../decisions/0015-drafts-and-the-1.0-promise.md) holds at this commit.

## Checked and found correct

- **Never twice, never lost, with what the older suite left out**: failing saves (before and after reaching the disk), failed reads, claim renewal, senders with different policies, two app versions that cause key conflicts, kills, late requests, clock changes and a small `maxBytes`. 6,000 random histories passed. Four bugs put in on purpose were each caught within two histories. The test is now in the repository (`packages/server/test/never-twice-failing-saves.test.ts`).
- **Drafts**: 20,000 random histories of three devices. Every update stayed reachable, and none was closed that its closer had not seen (`packages/core/test/drafts-random-histories.test.ts`).
- **The server on real Postgres 16**: twelve senders with takeovers, purges, deletes, 503 answers and killed connections. 4,584 creates, no duplicate row, no confirmed answer without its row, nothing back after a delete.
- **The upgrade from 0.2.0 with data in the table**: replays, tombstones and an open claim survive, and old and new versions work on one table.
- **The mechanical half of the brief** at the same commit: `npm run check`, `test:soak` (3,000 histories), the browser tests, the real Postgres tests (39) and the packed packages installed in an empty folder.
- By reading: late answers, claim tokens, scheduling, `SenderLock`, IndexedDB reopening, Background Sync, emergency matching and holding, lost `COMMIT` answers, `release` against a late commit, the purge, erase and tombstone SQL, and the server entries in upgrading.md.

## Not covered

- Safari, Firefox, real phones, and SMS links (gate 2).
- Postgres versions other than 16, PgBouncer, failover, and drivers other than node-postgres and PGlite.
- The random client test uses `KeyValueStore`, not IndexedDB, and one owner. Emergency messages have no random test.
- `forgetOwner` was not in the run on real Postgres. A request in flight when it runs can create data again; the docs say to delete the account first.
- The doc snippets were not run again by the reviewers; `test/doc-snippets.test.ts` runs in every check.

The fixes changed the packages after the audited commit, so they are read again before 1.0, as the brief asks. That reading is below.

## Second reading (2026-12-27)

A separate agent that wrote none of the fixes read everything from `ab6ea18` to `366aca4`. Nothing in the package changes loses or doubles an item. It found four things, each shown by a test:

| # | Finding | Kind | What we did |
| --- | --- | --- | --- |
| 19 | The new purge check (number 3) passed the broken purge almost every time once each statement took a millisecond or more to reach the database: the purge was over before the completion wrote anything. | weak test | Fixed: one more round starts the purge while a completion is held open. On real Postgres with 3 ms added to each statement, the old check missed the broken purge ten times out of ten and the new one caught it ten times out of ten. |
| 20 | `KeyValueStore.isDurable()` could reject instead of answering, for a hand-written backend whose `removeItem` throws at once or returns nothing. Came in with the fix for number 1. | other | Fixed. |
| 21 | The lookalike check (number 2) did not cover the owner and operation of a deleted resource. | weak test | Added to the check, with two more broken stores. |
| 22 | Number 7 was fixed in the outbox only. A scheduler `backoffMs` longer than a timer holds ran passes without pause, and `runBackgroundFlush` with `budgetMs: Infinity` gave up after 1 ms. | other (stalls) | Fixed in both. |

One gap from "Not covered" is closed: emergency messages have a random test (`packages/server/test/never-twice-emergency.test.ts`). It found no bug in 6,000 histories. The same agent reviewed that test and these fixes, and found that the first version never reached a server taking over a stale claim and counted some presses of Send as a yes when nobody had been asked. Both are corrected, and the test catches eighteen bugs put in on purpose.
