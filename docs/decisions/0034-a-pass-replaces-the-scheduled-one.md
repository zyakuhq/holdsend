# 0034: A pass that starts replaces the one scheduled

Date: 2026-12-15. Status: accepted.

## Context

`createFlushScheduler` folds a `kick()` that arrives during a pass into one more pass, run from `finally` as soon as the first ends. If the first pass had also scheduled a follow-up (it failed, left items to retry, could not get the lock, stopped offline, or found items held by another sender), that timer stayed set while the folded-in pass ran. When the folded-in pass left nothing behind it scheduled nothing, so the old timer fired and one extra pass ran, usually over an empty or idle queue. Found in the #133 review and noted in STATUS; harmless (since decision 0033 an idle pass only reads) but wasted work on low-end phones, and it made the scheduler harder to reason about.

## Decision

A pass that actually runs (not stopped, not already running, online) clears any scheduled pass before it calls `flush`. A small `clear()` helper now does this everywhere the timer is dropped (`later`, `at`, `pass`, `kick`, `stop`).

## Why this is safe

- Every pass schedules its own follow-up from its own result: `later()` after a failure, `"skipped"`, items to retry or busy, or `deferredOffline`; `at()` when another sender holds items; nothing when it is done. A pass that runs therefore decides the next wake time from the queue as it is now, which the cleared timer was only a guess at.
- If `stop()` is called while the pass runs, nothing is scheduled, as before.
- A pass that returns early because the scheduler is offline does not clear the timer, so a retry the earlier pass set still runs (pinned by a test).
- `kick()` already cleared the timer before its pass, and a timer pass starts with no timer set. The only pass whose behaviour changes is the one folded in from `finally`.
- The scheduler only decides when to call `flush`. Claims, keys and states are untouched, so nothing can be sent twice or lost by this change.

## Size

Core 5,432 bytes gzipped (was 5,431); budget unchanged at 5,440.

## Tests

`packages/core/test/scheduler-folded-kick.test.ts`: a kick folded into a pass that failed, left items to retry, or could not get the lock runs exactly one more pass and nothing after it (all three fail on the old code), and so does one whose first pass found items held by another sender; a folded-in pass that leaves work still retries on the backoff; an offline folded-in pass keeps the earlier retry.
