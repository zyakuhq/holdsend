# 0047: Change the code one small step at a time, and see what notices

Date: 2027-01-02. Status: accepted.

## Context

Every review so far planted a few bugs by hand and checked that a test caught them. That shows the suite catches the bugs we thought of. Before the API freeze we wanted to know about the others.

## Decision

A script makes one small change at a time to a source file (`<` to `<=`, a condition to `true`, a statement deleted, a number one higher, a fallback dropped) and runs the tests on each. What every test lets through is either a rule no test holds the code to, or a change that makes no difference. A person reads the list and says which.

Run on 2027-01-02 on the files that decide whether an item is lost or sent twice:

| Files | Changes | Not caught before | Not caught now |
| --- | --- | --- | --- |
| core: `transitions`, `outbox`, `scheduler` | 685 | 105 | 32 |
| stores and browser: `kv-store`, `indexeddb-store`, `sender-lock`, `background-sync` | 415 | 150 | 40 |
| server: `handler`, `memory-store` | 252 | 36 | 13 |
| core: `key` | 41 | 39 | 8 |

`emergency`, run the same day with its own random histories, was already well held: 11 of 141 not caught, all limits moved by one or starting values that are always overwritten. It is not in the table and got no new test.

The code was right in every case: no bug was found in the packages. What was missing were tests. Until now, each of these could have broken without one failing:

- a flush that failed under Web Locks running a second time under the localStorage lease;
- Try again leaving the old backoff or the old silence on the item, so that it waits or is stuck again at once;
- a sender that lost its claim renewing the claim of the one that took it;
- a busy answer setting no delay;
- a server request so slow that another took its claim answering with an error, and not with what the other one stored;
- `subscribe()` never calling anyone;
- keys made without `crypto.randomUUID`, which is how some phones make them;
- a queue with Hindi text or emoji measured wrongly against the size limit that keeps Android able to read it back.

The new tests are the files named `*-pinned.test.ts`.

What is still not caught was read one by one. It is code that guards the same thing twice (the scheduler checks `stopped` in two places), fallbacks the checked options never reach, a limit moved by one where either value is fine, or the wording of an error.

## A test that failed by chance

Running the suite many times at once also showed that one Background Sync test failed in 5 of 32 runs on a busy machine. It wrote two items and expected the first to go first. In the same millisecond they have the same written time, and then the order is the store's (here, by random key), as the `Store` contract says. The test now gives them different times: 48 runs under the same load, no failure.

## What we did not do

- Run it in CI or in `npm run check`. A file takes from half a minute to a quarter of an hour, and its answer needs a person. `npm run mutate` runs it by hand.
- Chase zero. A test for a guard that cannot matter only makes the code harder to change.
- Cover everything. Not run: `postgres-store` and `drafts` (most of their rules are SQL or have their own contract checks with planted faults), the auto-flush helpers, and the examples. The quick tests came first and the slow suites were left out, so "not caught before" means by the suites that exercise the file, not by all of them. The browser tests in CI were not counted either; they cover some of the same ground.
