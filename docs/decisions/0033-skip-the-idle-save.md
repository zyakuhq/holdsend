# 0033: A pass that sends nothing does not save

Date: 2026-12-14. Status: accepted.

## Context

Every flush pass ended with one `store.update` that removed sent items and worked out when the next pass is due. That update ran even when the pass sent nothing: every item waiting on its backoff, the device offline mid-flush (decision 0029), or an empty queue. `KeyValueStore` rewrites the whole queue on each update, and `IndexedDbStore` writes every item back, so each idle pass wrote the queue unchanged. Decision 0029 accepted this cost and named skipping the save as a later improvement; on 2026-12-06 it was measured on every pass that sends nothing, not only the offline case. While items wait, the scheduler runs a pass about once a minute, so on a low-end phone with a long queue this is the most frequent write the library makes.

## Decision

The end of a pass reads the queue first. Only when it holds an item in state `sent` does it run the update that prunes it; otherwise it works out the next wake time and `deferredOffline` from the read copy and saves nothing.

## Why this is safe

- Nothing in that last step changes an item except `pruneSent`. Without a sent item, the update would have saved exactly what it read.
- The read and the computation are not one atomic step with the store. That is fine: the next wake time is a hint for the scheduler, and it was already stale the moment the old update resolved, since another tab or the service worker can change the queue at any time. Claims, settles and every state change still run inside `update`.
- A sent item another sender left behind (a tab closed between its settle and the end of its pass) is still pruned by the next pass that reads it here. Sent items are hidden from `list()` and never sent again, so one that stays a little longer costs only its bytes.
- A store whose `read` fails now fails the pass where its `update` did before; the flush rejects either way.

## Size

The core budget moves from 5,400 to 5,440 bytes gzipped (`scripts/size-check.mjs`). The change adds 32 bytes, about what decision 0030 expected it to need; the core had 1 byte left. Measured after the change: 5,431 bytes.

## Tests

`packages/core/test/idle-pass-save.test.ts`: a pass with every item in backoff, a pass that stops offline, and a pass over an empty queue make no `update` call (all three fail on the old code), and a sent item left by another sender is still pruned.
