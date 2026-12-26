/** Regression tests for the server findings of the final audit (docs/audits/2026-12-26-final-audit.md). The last group needs HOLDSEND_PG_URL. */
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryIdempotencyStore, PostgresIdempotencyStore, handleIdempotent, pgPoolTransaction, postgresSchema, type CreateResult, type IdempotencyStore, type Queryable } from "../src/index.js";

const send = <Tx>(store: IdempotencyStore<Tx>, key: string, result: CreateResult) =>
  handleIdempotent<Tx>({ store, owner: "o", operation: "post.create", headers: { "Idempotency-Key": key }, content: { a: 1 }, requireKey: true, create: async () => result });

it("the memory store replays an absent body as null, as Postgres does", async () => {
  const store = new MemoryIdempotencyStore();
  await send(store, "absent-body-1", { status: 204, body: undefined });
  expect(await send(store, "absent-body-1", { status: 204, body: undefined })).toMatchObject({ outcome: "replayed", body: null });
});

describe("store lifetimes", () => {
  const pglite = new PGlite();
  beforeAll(async () => {
    await pglite.exec(postgresSchema());
  });
  afterAll(async () => {
    await pglite.close();
  });
  const stores: [string, (o: { staleClaimMs?: number; completedTtlMs?: number }) => IdempotencyStore<never>][] = [
    ["memory", (o) => new MemoryIdempotencyStore(o) as unknown as IdempotencyStore<never>],
    ["Postgres", (o) => new PostgresIdempotencyStore({ db: pglite, transaction: (fn) => pglite.transaction((tx) => fn(tx as unknown as Queryable)), ...o }) as unknown as IdempotencyStore<never>],
  ];
  describe.each(stores)("%s", (_name, make) => {
    it("completedTtlMs: Infinity keeps records for ever and stops nothing from arriving", async () => {
      const store = make({ completedTtlMs: Infinity });
      expect((await send(store, "infinite-ttl-1", { status: 201, body: 1 })).outcome).toBe("created");
      await store.purgeExpired(Date.now() + 400 * 86_400_000);
      expect((await send(store, "infinite-ttl-1", { status: 201, body: 1 })).outcome).toBe("replayed");
    });
    it.each([
      { staleClaimMs: Infinity },
      { staleClaimMs: NaN },
      { staleClaimMs: -1 },
      { completedTtlMs: NaN },
      { completedTtlMs: -1 },
      { completedTtlMs: Number.MAX_SAFE_INTEGER },
      { staleClaimMs: "300000" as unknown as number },
      { completedTtlMs: "" as unknown as number },
    ])("%o is refused when the store is made, not on a request", (options) => {
      expect(() => make(options)).toThrow(RangeError);
    });
    it("null means the default, for callers without types", async () => {
      const store = make({ staleClaimMs: null, completedTtlMs: null } as unknown as { staleClaimMs?: number });
      const id = { owner: "o", operation: "post.create", key: "null-opts-01", requestHash: "h" };
      const now = Date.now();
      expect((await store.claim({ ...id, now })).type).toBe("claimed");
      expect((await store.claim({ ...id, now: now + 1000 })).type).toBe("in_progress");
      await send(store, "null-opts-02", { status: 201, body: 1 });
      expect(await store.purgeExpired(now + 1000)).toBe(0);
    });
    it("a lifetime of 100 years works", async () => {
      const store = make({ completedTtlMs: 100 * 365 * 86_400_000, staleClaimMs: 100 * 365 * 86_400_000 });
      expect((await send(store, "long-ttl-0001", { status: 201, body: 1 })).outcome).toBe("created");
      expect(await store.purgeExpired()).toBe(0);
    });
  });
});

it("a claim that keeps failing to serialize is given up, and any other error is not retried", async () => {
  const failing = (code: string) => {
    const db = { calls: 0, query: async () => { db.calls += 1; throw Object.assign(new Error("synthetic"), { code }); } };
    return db;
  };
  const claim = (db: ReturnType<typeof failing>) =>
    new PostgresIdempotencyStore({ db, transaction: () => Promise.reject(new Error("not used")) }).claim({ owner: "o", operation: "p", key: "k", requestHash: "h" });
  const busy = failing("40001");
  await expect(claim(busy)).rejects.toThrow("synthetic");
  expect(busy.calls).toBe(5);
  const broken = failing("42P01");
  await expect(claim(broken)).rejects.toThrow("synthetic");
  expect(broken.calls).toBe(1);
});

const url = process.env.HOLDSEND_PG_URL;
describe.skipIf(!url)("real Postgres with a stricter default isolation level", () => {
  const table = "final_audit_records";
  beforeAll(async () => {
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query(postgresSchema(table));
    await pool.end();
  });
  it.each(["repeatable read", "serializable"])("concurrent duplicates at %s get an answer, not an error", async (level) => {
    const pool = new pg.Pool({ connectionString: url, max: 20, options: `-c default_transaction_isolation=${level.replace(" ", "\\ ")}` });
    try {
      const store = new PostgresIdempotencyStore({ db: pool, transaction: pgPoolTransaction(pool), table });
      let created = 0;
      const errors: string[] = [];
      for (let round = 0; round < 20; round += 1) {
        const answers = await Promise.allSettled(Array.from({ length: 10 }, () => send(store, `iso-${level.length}-${round}-key`, { status: 201, body: round })));
        for (const a of answers) {
          if (a.status === "rejected") errors.push(String(a.reason));
          else if (a.value.outcome === "created") created += 1;
        }
      }
      expect(created).toBe(20);
      expect(errors).toEqual([]);
    } finally {
      await pool.end();
    }
  });
});
