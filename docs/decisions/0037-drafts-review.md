# 0037: Drafts on two devices, reviewed before the audit

Date: 2026-12-19. Status: accepted.

## Context

Drafts were the last area of the final-audit brief with contract checks but no dedicated review. A separate agent that did not write the drafts code reviewed `@holdsend/core/drafts`, the server helpers, `test/draft-log-contract.ts` and the docs, and proved each defect with a test that failed on the code before any change. Decision 0015 lets drafts join the 1.0 promise only if no API change is needed, so the review also asked that question.

It found no path in the shipped code that loses, hides or doubles an edit. Two devices on one base keep both edits as heads; retries of the same id (one after another, or five at once on memory and PGlite) store one update; the same id with other content is refused; unknown or other-draft parents fall back to `baseRev` or become a root and are reported as dangling; a state sent as JSON still works; `editLinks` and `resolveLinks` never build on or close a head the person did not see.

## Findings and fixes

- **The contract checks passed logs that drop edits.** Every id in the checks was short lower-case ASCII. A log on a database with a case- or accent-insensitive collation, trimmed trailing spaces, or an id column narrower than the 128-character key passed all ten checks, yet through `acceptDraftUpdate` it took a new edit for a retry of another: the device got `201` and the edit was never stored. A new check appends ids that differ only in case, accents, a trailing space or after 64 characters, with full-length ids, draft ids, reasons and base ids. docs/drafts.md now says a log for another database must compare exactly and have wide enough columns. The built-in logs (`TEXT` columns, exact comparison, a `Map`) were never affected.
- **The contract checks passed a log that drops `writtenAt: 0`.** `checkDraftUpdate` accepts it. Check 1 now appends one.
- **`resolveLinks` could build an update the server refuses.** With more than 101 open heads the person saw, it listed over 100 ids in `resolves`, and `acceptDraftUpdate` answers that with 400, so the conflict could never be settled that way. It now throws a `RangeError`; settle in steps of at most 101 seen heads. The signature is unchanged. Before, the same case failed at the server, so no working app changes.
- **`postgresDraftSchema()` failed when several instances ran it at once.** Two `CREATE TABLE IF NOT EXISTS` at the same moment can fail on `pg_type_typname_nsp_index`; on Postgres 16 in this container 10 at once failed 90 times in 20 rounds. It now takes a transaction-scoped advisory lock, as `postgresSchema()` has since decision 0019. Lock and `CREATE TABLE` are one `DO` statement: a second reviewer found that two statements broke `db.query(postgresDraftSchema())` on PGlite and any driver that prepares statements. A real-Postgres test fails on the old code.
- **Docs.** The `baseRev` doc comment and decision 0009 said "the revision the device had seen"; an app that writes links by hand and follows that hides an edit (the case decision 0025 fixed in `editLinks`). Both now say the revision of the update the edit was written on. Decision 0009 still showed the draft id of `readDraft` as optional.

## Consequences

- No public API changed, so both conditions of decision 0015 still start from the 0.3.0 API.
- Twenty-three broken logs now show each contract check can fail (three new ones).
