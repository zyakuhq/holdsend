/**
 * The draft log and idempotency store contract checks on a real Postgres
 * through node-postgres, with many connections. The draft log check that
 * needs a second connection while a transaction is open runs here, which
 * PGlite cannot do. Runs when HOLDSEND_PG_URL is set; CI's postgres job
 * sets it.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresDraftLog, PostgresIdempotencyStore, pgPoolTransaction, postgresDraftSchema, postgresSchema, type IdempotencyStore, type Queryable } from "@holdsend/server";
import { draftLogContractChecks, type DraftLogHarness, type DraftLogUnderTest } from "./draft-log-contract.js";
import { idempotencyContractChecks, type IdempotencyStoreHarness } from "./idempotency-store-contract.js";

const url = process.env.HOLDSEND_PG_URL;

describe.skipIf(!url)("contract checks, real Postgres through node-postgres", () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 10 });
    await pool.query("DROP TABLE IF EXISTS contract_pg_drafts; DROP TABLE IF EXISTS contract_pg_records; DROP TABLE IF EXISTS contract_pg_rows;");
    await pool.query(postgresDraftSchema("contract_pg_drafts"));
    await pool.query(postgresSchema("contract_pg_records"));
    await pool.query("CREATE TABLE contract_pg_rows (id TEXT PRIMARY KEY)");
  });
  afterAll(async () => {
    await pool?.end();
  });

  const draftHarness = (): DraftLogHarness => ({
    async create() {
      await pool.query("TRUNCATE contract_pg_drafts");
      return { log: new PostgresDraftLog({ db: pool, table: "contract_pg_drafts" }), transaction: pgPoolTransaction(pool) } as DraftLogUnderTest<Queryable> as DraftLogUnderTest;
    },
    concurrentTransactions: true,
  });

  const storeHarness = (): IdempotencyStoreHarness => ({
    async create({ clock, staleClaimMs, completedTtlMs }) {
      await pool.query("TRUNCATE contract_pg_records; TRUNCATE contract_pg_rows;");
      return new PostgresIdempotencyStore({
        db: pool,
        table: "contract_pg_records",
        transaction: pgPoolTransaction(pool),
        now: () => clock.now,
        staleClaimMs,
        ...(completedTtlMs === undefined ? {} : { completedTtlMs }),
      }) as IdempotencyStore<unknown>;
    },
    async writeRow(tx, id) {
      await (tx as Queryable).query("INSERT INTO contract_pg_rows (id) VALUES ($1)", [id]);
    },
    async rows() {
      return (await pool.query<{ id: string }>("SELECT id FROM contract_pg_rows ORDER BY id")).rows.map((r) => r.id);
    },
    // The takeover in that check waits for the row lock the open completion
    // holds (the safe behaviour), so the check cannot finish on one test
    // process. It runs on the memory store.
    concurrentTransactions: false,
  });

  for (const check of draftLogContractChecks) {
    it(`DraftLog: ${check.name}`, async () => {
      await check.run(draftHarness());
    });
  }
  for (const check of idempotencyContractChecks) {
    it(`IdempotencyStore: ${check.name}`, async () => {
      await check.run(storeHarness());
    });
  }

  // A purge that reads the stale claims and then deletes them by key, on a
  // database that takes a few milliseconds to reach: the purge is then over
  // before a completion started with it writes anything, so only the round
  // with the completion held open can catch it.
  it("the purge check catches a purge by key over a slow connection", async () => {
    // Before every statement, BEGIN too.
    const pause = () => new Promise((resolve) => setTimeout(resolve, 3));
    const slowly = (db: Queryable): Queryable => ({ query: async (text: string, values?: unknown[]) => (await pause(), db.query(text, values)) }) as Queryable;
    class PurgesByKey extends PostgresIdempotencyStore {
      override async purgeExpired(now: number = Date.now()): Promise<number> {
        const db = slowly(pool);
        const { rows } = await db.query("SELECT owner, operation, key, claimed_at FROM contract_pg_records WHERE state = 'in_progress'");
        for (const r of rows as { owner: string; operation: string; key: string; claimed_at: Date }[]) {
          if (now - new Date(r.claimed_at).getTime() <= 5 * 60_000) continue;
          await db.query("DELETE FROM contract_pg_records WHERE owner = $1 AND operation = $2 AND key = $3", [r.owner, r.operation, r.key]);
        }
        return rows.length;
      }
    }
    const harness = (Store: typeof PostgresIdempotencyStore): IdempotencyStoreHarness => ({
      ...storeHarness(),
      async create({ clock, staleClaimMs }) {
        await pool.query("TRUNCATE contract_pg_records; TRUNCATE contract_pg_rows;");
        const transaction = pgPoolTransaction(pool);
        return new Store({ db: slowly(pool), table: "contract_pg_records", transaction: async (fn) => (await pause(), transaction((tx) => fn(slowly(tx)))), now: () => clock.now, staleClaimMs }) as IdempotencyStore<unknown>;
      },
    });
    const check = idempotencyContractChecks.find((c) => c.name === "a purge never removes a record that completed meanwhile")!;
    await check.run(harness(PostgresIdempotencyStore));
    await expect(check.run(harness(PurgesByKey))).rejects.toThrow("that committed while a purge ran");
  });
});
