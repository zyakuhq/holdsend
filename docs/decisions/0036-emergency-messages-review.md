# 0036: Emergency messages, reviewed before the audit

Date: 2026-12-18. Status: accepted.

## Context

The final-audit brief lists emergency messages: repeated taps as one message, the first message going by itself, the SMS hand-off and putting an item back. A separate agent reviewed `@holdsend/core/emergency` against decision 0007 and the docs, and proved each defect with a test before anything changed. It found no path that loses a message. It found one path that can publish the same message twice, one that held a message the person was told would go, and a length rule that did not match its docs.

## Findings and fixes

- **A repeated tap after a message stuck with no answer made a second copy.** `write()` left out every stuck message when matching taps and when deciding "first". A message whose first attempt reached the server but whose answer was lost, and whose later attempts got `503`, becomes stuck (`attempts_exhausted`) a few minutes after it was written, inside the ten-minute window. The same words written again got a new key, went by themselves, and the server stored two copies. The same happened with a stuck `unreachable` message under a short `giveUpAfterMs`. Now only a message the server refused (`refused`, `key_conflict`) is left out, as decision 0007 and docs/emergency.md always said. A message stuck with no answer is matched (`duplicate: true`, same key; the app offers Try again, which keeps the key) and still holds later messages.
- **A store that runs `update` more than once could leave a message held.** `add()` set `held` on the new item in one run of `decide` and never cleared it in a later run. `write()` reported `held: false` (its own flags follow the last run), but the stored message waited for the person. `add()` now clears `held` when the last run does not hold. None of the built-in stores runs `update` twice; the store contract allows it. Core grows 3 bytes (5,437 of 5,440).
- **`maxLength` counted UTF-16 units, but said characters.** An emoji counts two or more. Counting code points was tried and dropped after the second review: the notes example's server and a textarea's `maxlength` count UTF-16 units, so the client would accept text the server then refuses, and the message would never arrive. The docs now say UTF-16 code units and ask servers to count the same way.
- **Send all gave a message a new key without saying so.** A message stuck on a key conflict and older than a day shows as `needs_confirmation`, so `sendAll` approved it, which gives it a new key, and returned only keys, so the app could not see `newKey: true`. `sendAll` now leaves such a message for its own `send(key)`, which reports `newKey`. Other stuck messages over a day old are still approved by Send all and tried again with their key, as before; the doc comment now says so.

Each fix has a test that fails on the old code. A second separate agent reviewed the fixes: its blocker (the length rule above) and its should-fix (the notes example said "It will be sent once" for a duplicate that is stuck; it now says to press Try again) are in. The filter checks the stored state, so a refused message over a day old (shown as needing confirmation) is not matched either.

## Recorded, not changed

- **Held messages over a day old keep holding new ones; unheld ones do not.** An old message that was never held does not hold a new first message (decided on 2026-10-30, so an ignored old message cannot block every later one). An old message that was held still counts as waiting, because it is still waiting for the person. The docs now say so.
- **A clock that jumps forward between two taps of the same words** (more than ten minutes) makes two messages; the second is held. This is the mirror of decision 0026 and cannot be told apart from two real taps at write time. Documented.
- **Put back after `"in_flight"`.** The docs offer "Put it back in the queue" only after `cancel` said `"cancelled"`. After `"in_flight"` the message stays queued; offering put-back then would queue a second copy once the first is delivered. The docs now say not to.
- docs/protocol.md said the client stops after "a day without an answer". The one-day rule counts from the written time; corrected.
