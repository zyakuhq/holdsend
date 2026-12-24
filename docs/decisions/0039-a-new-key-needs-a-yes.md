# 0039: A new key needs the person's yes

Date: 2026-12-24. Status: accepted. Settles the two API questions [decision 0038](0038-docs-promises-review.md) left for the final audit.

## Context

When the server refuses an item's key because it holds a different request (`stuckReason: "key_conflict"`), the item can go only with a new key. If the old request was an earlier version of the same content, that publishes a second copy. It is the one case where a person's Try again can break "never twice".

`retry()` and `approve()` gave the new key at once and reported `newKey: true` afterwards, when any flush could already send it. The docs told apps to look at `stuckReason` first and ask. That left two holes: an app that did not read that line sent a possible second copy without asking, and an app that did read it asked about the item as last drawn, so an item that became a key conflict since then (another tab tried again) went with a new key and no question.

## Choice

1. **`retry()`, `approve()` and `emergency.send()` refuse to change the key** unless called with `{ allowNewKey: true }`. Without it they change nothing and return `{ ok: false, reason: "key_conflict" }`. The check runs inside the store's atomic update, on the item as it is, so the second hole closes.
2. **`allowNewKey` is a permission, not a request.** An item that can keep its key keeps it.
3. **`flush()` without an owner still sends every owner's items.** Many apps have one person per device, and for them it is right. Refusing `undefined` would break them, and telling a missing argument from an `undefined` one is a trap of its own. The snippets return first when nobody is signed in (decision 0038), and the doc comment now says so.

`sendAll` has no option: it skips key conflicts, as before, now because `approve()` refuses them.

## Why now, and why breaking

An optional `sameKeyOnly` flag would not break anyone, but the unsafe call would stay the short one. After 1.0 the default could change only in 2.0. 0.3.0 is not tagged and already has breaking changes. An app that does not make the edit loses nothing: the item stays stuck, visible and discardable, and Try again does nothing for it until the app asks.

This is not part of the drafts API, so decision 0015's condition for drafts is not affected.

## Size

The core goes from 5,437 to 5,476 bytes gzipped. The budget moves from 5,440 to 5,480.

## Limits

- The library cannot know that the app really asked. An app that always passes `allowNewKey: true` is back to the old behaviour; production.md says not to.
- A yes answers the question about the key the app passed. If another tab gave the item a new key meanwhile, the call returns `not_found` and nothing changes.
