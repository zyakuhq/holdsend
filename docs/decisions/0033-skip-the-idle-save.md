# 0033: A pass that sends nothing does not save

Date: 2026-12-14. Status: accepted.

## Context

Every flush pass ended with one `store.update` that removed sent items and worked out when the next pass is due. That update ran even when the pass sent nothing: every item waiting on its backoff, the device offline mid-flush (decision 0029), or an empty queue. `KeyValueStore` rewrites the whole queue on each update, so each idle pass wrote the whole queue unchanged. (`IndexedDbStore` writes back only rows that changed, so on the web an idle pass cost a read-write transaction and wrote no rows; the gain is mainly on React Native.) Decision 0029 accepted this cost and named skipping the save as a later improvement; on 2026-12-06 it was measured on every pass that sends nothing, not only the offline case. Idle passes come from kicks (the app returning to the foreground, connectivity events), from the scheduler's own backoff pass after a failed attempt whose retry delay is longer than that backoff, and, in decision 0029's case (the scheduler says online, the outbox says offline), about once a minute. On a low-end phone with a long queue each of those was a full rewrite.

## Decision

The end of a pass reads the queue first. Only when it holds an item in state `sent` does it run the update that prunes it; otherwise it works out the next wake time and `deferredOffline` from the read copy and saves nothing.

## Why this is safe

- Nothing in that last step changes an item except `pruneSent`. Without a sent item, the update would have saved exactly what it read.
- The read and the computation are not one atomic step with the store. That is fine: the next wake time is a hint for the scheduler, and it was already stale the moment the old update resolved, since another tab or the service worker can change the queue at any time. Claims, settles and every state change still run inside `update`.
- A sent item another sender left behind (a tab closed between its settle and the end of its pass) is still pruned by the next pass that reads it here. Sent items are hidden from `list()` and never sent again, so one that stays a little longer costs only its bytes.
- A store whose `read` fails now fails the pass where its `update` did before; the flush rejects either way.
- The other way round, a store whose writes fail (a full disk) no longer fails an idle pass: the error now shows at the next claim or `add`. Nothing is lost; the app hears of the full disk when something actually needs saving.
- A pass that does send makes one extra read at its end (for `KeyValueStore`, one `getItem` and parse). That is cheaper than the write it replaces on idle passes, and a pass that sends already writes twice per item.

## Size

The core budget moves from 5,400 to 5,440 bytes gzipped (`scripts/size-check.mjs`). The change adds 32 bytes, about what decision 0030 expected it to need; the core had 1 byte left. Measured after the change: 5,431 bytes.

## Tests

`packages/core/test/idle-pass-save.test.ts`: a pass with every item in backoff, a pass that waits on another sender's live claim, a pass that stops offline and a pass over an empty queue make no `update` call, with the same wake time as before (all four fail on the old code); a pass that goes offline after a send still reports `deferredOffline`, and a sent item left by another sender is still pruned. `packages/react-native/test/scale.test.ts`: two flushes over 50 items in backoff make no `setItem` call on `KeyValueStore` (fails on the old code).
