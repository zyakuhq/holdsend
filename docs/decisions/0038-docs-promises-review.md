# 0038: Docs that make promises, checked against the code

Date: 2026-12-22. Status: accepted.

## Context

The final-audit brief lists the docs that make promises: every promise must match the code. The earlier pre-audit reviews each covered one area of the code. A separate agent read the README files and guides against the source and ran the snippets, some of them on a real Postgres. The packages did what they should. Several snippets taught an app to do the wrong thing.

## Findings and fixes

- **The emergency `send()` left out the error code.** Without it `409 in_progress` is a refusal. A message whose first attempt was slow became stuck, and because refused messages are left out of matching, the same words written again made a second message: two rows on the server. The snippet now reads the code like the others.
- **The service worker and background task snippets sent everyone's items when nobody was signed in.** `flush()` without an owner means every owner. The snippets passed whatever the stored owner was. They now return first, as the notes example already did.
- **"Ask when `retry()` reports `newKey: true`" was too late.** By then the item has its new key and any flush may send it; `cancel()` refuses it. The docs now say to ask before calling `retry()`, `approve()` or `emergency.send()` when `stuckReason` is `"key_conflict"`. The examples asked for Try again only; now they ask for Send too, and the emergency and drafts pages ask too.
- **A `2xx` with the body `null` was never marked sent.** `body.code` threw, which counts as no answer. Every `send()` now reads `body?.code`.
- **A malformed draft update's `400` had no `code`.** Added next to `error`. No name or type changes, so decision 0015's condition for drafts is not affected.
- **Smaller.** The server snippet compiles under `strict`. PGlite needs `exec()` for `postgresSchema()`. Registering a sync on open can add one attempt. A `401` is retried only up to `maxAttempts` answers. Statements that were out of date (Android background task, durable stores, core budget) are corrected.

`test/doc-snippets.test.ts` checks the first, second and fourth in every snippet, and a browser scenario in the notes and React examples checks that a No to the question sends nothing.

## Recorded, not changed

- **The question uses the item as last drawn.** If another tab retried it in the last two seconds and the server then refused its key, a click here gives it a new key with no question. Reading the item again first would narrow this, not close it; closing it needs a `retry()` that can refuse to change the key, which is an API question for the final audit. (Settled two days later: [decision 0039](0039-a-new-key-needs-a-yes.md).)
- **Not covered by tests:** the question on the emergency and drafts pages and in the Expo app, and the snippets inside doc comments (the test reads Markdown only).
- **`flush()` with no owner still sends every owner's items.** That is right for an app with one person, and the type does not allow `null`. Making the owner required, or refusing `null`, would change the API or the core's size (3 bytes left). The final audit should say whether 1.0 should keep it. (Kept: [decision 0039](0039-a-new-key-needs-a-yes.md).)
- **The code snippets are checked by rules, not compiled in CI.** Compiling them needs stubs for React Native and Express.
