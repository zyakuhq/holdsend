# One draft on two devices

Finished for 0.3: the code went out early with 0.2.0 ([decision 0011](decisions/0011-what-0.2.0-ships.md)) and its API was settled before 0.3.0 ([decision 0025](decisions/0025-drafts-api-before-0.3.md)). It joins the 1.0 promise only if that API does not change after 0.3.0 and the final audit finds nothing that needs a change ([decision 0015](decisions/0015-drafts-and-the-1.0-promise.md)). Design: [decision 0009](decisions/0009-two-device-drafts.md). This is the hard part of offline writing, and nothing here is perfect: the aim is that **no edit is silently lost**. The library never merges text and never picks a winner.

## How it works

Each edit is one update, sent through the outbox with the update id as the Idempotency-Key. The server stores every update, gives it the next revision number (not a device clock), and never refuses it for being stale. `readDraft` from `@holdsend/core/drafts` reads the log and returns the open heads. One head means no conflict. Two or more mean two edits share a base, and a person has to settle them with an update whose `resolves` lists the ids it closes.

## Server

```ts
import { MemoryIdempotencyStore, MemoryDraftLog, acceptDraftUpdate, readDraftState } from "@holdsend/server";

const store = new MemoryIdempotencyStore();
const log = new MemoryDraftLog();

// PUT /drafts: the Idempotency-Key header is the update id.
const answer = await acceptDraftUpdate({
  store, log, owner: session.userId, headers: req.headers,
  update: { draftId: "d1", baseRev: 3, reason: "edit", writtenAt, payload: { text } },
});
// answer.body is { id, draftId, rev }

// GET /drafts/d1
const state = await readDraftState(log, session.userId, "d1");
// state.conflicted, state.heads, state.latest; plain JSON, so it can be sent as is
```

For Postgres, run `postgresDraftSchema()` at startup (several instances at once are fine) and use `new PostgresDraftLog({ db })` with `PostgresIdempotencyStore`. The update and its idempotency record commit together.

## Rules for your app

- Send one device's updates one at a time, in order, and give each `baseId` (the update it was written on). Updates that arrive out of order show up as a false conflict (reported, never lost). An `Outbox` alone does not keep this order: when one item gets no answer it carries on with the next ([decision 0008](decisions/0008-flush-order.md)). [Hold an edit back](#sending-edits-in-order) until the one it sits on has gone.
- Keep `writtenAt` the same on every retry of an update, because it is part of what the key stands for. It is for display only; it is not checked against the clock.
- A payload is plain JSON up to 256 KiB (counted in UTF-8 bytes), without NUL characters or lone surrogates. Larger or malformed updates are answered 400 and not stored. Set your own request size limit too.
- Postgres needs READ COMMITTED. `pgPoolTransaction` starts every transaction at that level, whatever the database's default; a `transaction` function you write yourself must do the same.
- `readDraftState` loads the whole log of one draft, so keep drafts to a sensible number of edits.

## On the device

`editLinks` and `resolveLinks` from `@holdsend/core/drafts` build the link fields, so an app does not hand-write them:

```ts
import { readDraft, editLinks, resolveLinks } from "@holdsend/core/drafts";

const state = readDraft(logFromServer, "d1"); // the draft id is required
// A normal edit: name the update the person's text came from (the head the box
// was filled from, or this device's own unsent update), or null for a new draft.
const links = editLinks(state, { writtenOn: textFrom }); // textFrom: { id, baseRev? } | null
// A person kept one version: base on it, close the others they saw.
const keep = resolveLinks(state, { chosenId, seenIds: idsOnScreen }); // { baseId, baseRev, resolves }
// A person wrote a version using several: pass the heads the text was made from.
const both = resolveLinks(state, { seenIds: idsTheTextWasMadeFrom });
```

`editLinks` never closes a head, and never builds on a head the person did not load. Keep track of what the edit box was filled from and pass that: if another device wrote on it meanwhile, the new edit and theirs show as a conflict, instead of yours silently replacing theirs as the current version. After a save, the box holds your own update: pass it next, with its `baseRev` (the revision it was written on). If it never reaches the server, because a person discarded it or the server refused it, the next edit falls back to that revision; without `baseRev` it starts a second line, which shows as a conflict. The notes example keeps this in `textFrom`.

`resolveLinks` closes heads, so call it only after a person has seen the heads side by side. `seenIds` is required: only those heads are closed, and a head that arrived meanwhile stays open for the next look. For a combined version, pass the heads its text was made from, not every head drawn since; a head drawn while the person typed is not in their text. Without `chosenId` the update sits on the newest open head in `seenIds`. It throws when `chosenId` is not an open head in `seenIds`, when none of `seenIds` is still open (show the heads again), or when it would settle more than 100 other heads, which the server refuses (settle in steps of at most 101 seen heads).

### Sending edits in order

If the request for a person's first edit is lost and their second gets through, the server sees the second first, and the person is asked to settle a conflict with themselves. So check in `send` that the edit below has left the device:

```ts
import { Outbox, type Sender } from "@holdsend/core";

const sendInOrder: Sender<DraftEdit> = async (item, context) => {
  const base = (await outbox.list()).find((e) => e.item.key === item.payload.baseId);
  if (base?.status === "waiting" || base?.status === "sending") {
    return { type: "retry", noAnswer: true, error: { message: "Waiting for the edit before it" } };
  }
  return sendDraftEdit(item, context); // your request, as in the package README
};
const outbox: Outbox<DraftEdit> = new Outbox({ store, send: sendInOrder });
```

An edit held back this way sends nothing and does not use up an attempt, but it does get a backoff. When a flush has sent something (`report.sent > 0` in `onReport`), call `outbox.reconnected(owner)` and then `kick()`, so the next edit goes at once. An edit that is stuck, or too old to send without asking, does not hold the next one: it waits for the person, and the next edit falls back to its `baseRev`. If the person sends the stuck one later, it shows as a conflict.

## Limits

- Two edits to different parts of one draft still count as a conflict. A person confirms.
- Revisions follow arrival at the server, not the order people wrote. On Postgres they follow commit order; the in-memory log (tests, one process) numbers them when the write starts, so they can differ from commit order there.
- A conflict stays open until a person resolves it. Show conflicted drafts in your app.
- Every update is kept, so storage grows with edits. Nothing prunes it yet.
- A `null` payload is stored as no payload, and `writtenAt: null` counts as absent.
- An update id is the idempotency key. While its idempotency record lives, the same id with different content is refused as a conflict. After `completedTtlMs` has purged the record, the log answers the same id with the update it already stored, so never reuse an id for new content.
- If you write a `DraftLog` for another database: a method added to that interface after 1.0 will be optional, so your log keeps working. Compare owner, draft id and update id exactly (a binary collation: not case- or accent-insensitive, no trimmed trailing spaces), and make the columns wide enough for a 128-character id, and for draft ids, owners, reasons and base ids of 200 UTF-16 code units (up to 600 bytes of UTF-8). Otherwise a new edit is taken for a retry of another and dropped while the device is told it was stored. Run your log through `test/draft-log-contract.ts`, which checks both.
- The conflict screen is an example, not a library component: see `/drafts` in [examples/notes](../examples/notes) (`src/drafts-client.mjs`). It shows every open version side by side, lets a person keep one or write a version using both, and refuses to settle while this device still has unsent edits. It sends only while the page is open (no background sending for drafts yet).
