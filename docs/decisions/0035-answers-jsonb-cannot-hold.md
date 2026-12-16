# 0035: Answers that JSONB cannot hold

Date: 2026-12-16. Status: accepted.

## Context

The final-audit brief lists JSON round trips: every place that reads a stored value back. A review of them found that `PostgresIdempotencyStore` stores the 2xx answer of `create` in JSONB columns (`result_body`, `result_headers`), and Postgres JSONB refuses two things that are valid in JSON: the NUL character (`\u0000`) and a lone UTF-16 surrogate. A lone surrogate is easy to get: an app that cuts a note with `text.slice(0, n)` can split an emoji in two, and an answer that echoes the note back (`{ id, text }`) then carries half of it.

When that happened, completing the record failed (`unsupported Unicode escape sequence`, `invalid input syntax for type json`), so the whole transaction rolled back, including the app's row, and the request ended in an error. The client's retry ran `create` again and failed the same way, every time, until the item gave up. Nothing was sent twice, but the item never arrived. `MemoryIdempotencyStore` stored the same answer without trouble. `PostgresDraftLog` already refuses such payloads with a 400 (`storableJson`).

## Decision

`PostgresIdempotencyStore` writes the answer body and headers through `jsonbText`, which replaces each NUL and lone surrogate, in strings and in keys, with U+FFFD (the replacement character) and keeps everything else. JSON that JSONB accepts is written exactly as `JSON.stringify` writes it.

The first answer, which the handler returns from `create` directly, is unchanged. Only a replay from Postgres can differ, and only in those characters.

## Options not taken

- Refuse the answer (as the draft log refuses a payload). The app's write would roll back on every try and the item would still never arrive; for an answer the app wrote, keeping a slightly changed copy is better than losing the item.
- Store the answer as `TEXT` or `BYTEA`. A schema change for every installed table, for a rare case; `postgresSchema()` would need a migration step.
- Refuse such text in `add()` on the device. The core is at its size budget, a NUL is valid JSON that other servers store fine, and the app's own database is where the text goes; refusing it there is the app's choice.

## What the app still owns

The request content is only hashed, never stored, so it is unaffected. But the app's own table may refuse the same text: a Postgres `TEXT` column refuses NUL too. The server README says so.

## Tests

`packages/server/test/jsonb-unstorable.test.ts`: for the memory and Postgres (PGlite) stores, an answer with a NUL, a lone high surrogate, a lone low surrogate, and a NUL in a key is created once and replayed (the four Postgres cases fail on the old code); `jsonbText` leaves storable JSON byte for byte, keeps a key named `__proto__`, and its output is accepted by JSONB.
