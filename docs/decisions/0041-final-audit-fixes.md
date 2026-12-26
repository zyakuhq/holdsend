# 0041: What the final audit changed

Date: 2026-12-26. Status: accepted.

## Context

[The final audit](../audits/2026-12-26-final-audit.md) read the code of 0.3.0 at commit `ab6ea18`, before its tag was made. The commit is what the tag will point at, so there was no reason to wait. Findings and fixes are in the write-up; this record keeps the choices.

## Choices

- **0.3.0 stays as it was approved.** The fixes are under "Unreleased" and go out in the next version. None of the bugs is new in 0.3.0, and the approved commit has been checked in full.
- **A storage check writes to its own key and deletes it.** The alternative, a lock around one shared key, does not reach other tabs. If the delete fails, a few bytes stay behind and the check still says `true`, because the write worked.
- **Bad lifetimes fail when the store is made.** `completedTtlMs: Infinity` means for ever, since the memory store always read it so. Everything else that is not a number of milliseconds up to 100 years, and `staleClaimMs: Infinity`, throws a `RangeError`: a claim that never goes stale would block its key for ever after one crash. The limit of 100 years only keeps the sums inside what Postgres stores.
- **`claim()`, `purgeExpired()` and `forgetOwner()` try again on a serialization failure, up to five times.** Each statement runs outside a transaction and a failed one changed nothing, so running it again is safe. `release()` uses the same helper, so it also went from three tries to five.
- **`MmkvLike` has two optional methods, not a union type.** An interface stays easy to extend, and an instance with neither gets a clear error.
- **`sendAll()` with no owner keeps meaning messages without an owner**, unlike `flush()`. Approving is a yes on someone's behalf, so it should not reach everyone by default. Documented.
- **A sender with shorter waits may still retry early.** A wait longer than the sender's own longest is read as a clock that was set back. Storing which sender set it would grow every item for a case that costs one early request with the same key. Documented.
- **The `concurrentTransactions` flag of the idempotency harness is required**, as in the draft log harness, so nobody skips the check at commit without knowing.
- **Core budget: 5,480 to 5,512 bytes** (now 5,509), for the timer limits and for building the headers inside the attempt.

## Review of the fixes

A third agent reviewed the fixes and found mistakes in the first version, all corrected before merging: `add()` had begun to accept a `writtenAt` given as text or as a `Date`; `staleClaimMs: null` had begun to mean 0 rather than the default; and the new purge check could fail a correct store that returns rows in another order, or whose database refuses one side of the clash.

## Drafts

Decision 0015 asks whether the audit found anything in the drafts code that needs an API change. Both reviewers answered no. The drafts API can join the 1.0 promise if it does not change before the freeze.
