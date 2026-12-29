# 0043: Upgrade tests run against the packages on npm

Date: 2026-12-29. Status: accepted.

## Context

[upgrading.md](../upgrading.md) says "Saved queues need no migration: 0.3 reads items stored by 0.2". No test checked it. The random histories mix senders with different settings, but both sides run this repository's code, so a change to a stored field, a storage name or the request fingerprint would pass every test and still strand what people wrote when an app updates itself.

An upgrade is also not one moment. For a while an old browser tab and a new one share a queue, and an old server instance and a new one share a table.

## Decision

- The four 0.2.0 packages are dev dependencies under other names (`holdsend-core-0.2` and so on, through npm aliases, at an exact version). Tests run the real released code, not a copy of it or saved samples.
- `test/upgrade-from-0.2.test.ts` checks both directions: 0.2 writes and the new code carries on, and the new code writes while 0.2 is still running. It covers a queue with an item in each state on IndexedDB and on the React Native store, emergency messages, the one-tab lease, the server's table and schema, replays, conflicts, claims, tombstones, purging and the draft log.
- Random histories run senders of both releases on one queue and servers of both on one table, over a bad network with apps killed mid-send. The rule is the usual one: each item once, none lost.
- When a release that people may upgrade from is published, add it the same way (a step in [releasing.md](../releasing.md)). From 1.0 on, 1.0.0 stays in these tests for all of 1.x, because the [stored item format](../protocol.md#the-stored-item-format) is promised for that long.

## What the first run showed

No bug: the promise held, also in 1,000 random histories per store. Since a suite that passes at once proves little, twelve bugs were put into the new code on purpose, one at a time (a changed fingerprint, database version, storage key, lease key, schema column, claim check and so on). Each made it fail.

## Limits

- IndexedDB is the spec-following fake here, and Postgres is PGlite with one connection. The browser and real Postgres suites do not run 0.2.
- Upgrades from 0.1 are not tested.
- The two releases run together on the queue only for IndexedDB. A phone app runs one release at a time, so there the test takes turns.
