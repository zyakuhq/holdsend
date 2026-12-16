/**
 * Postgres JSONB refuses the NUL character and lone surrogates. A `create`
 * whose answer carried one (a note cut with `slice` in the middle of an
 * emoji, echoed back) failed to complete on every try: the request was
 * answered with an error, rolled back and retried until the item gave up,
 * so it never arrived. Decision 0035.
 */
import { PGlite } from "@electric-sql/pglite";
import { afterAll, describe, expect, it } from "vitest";
import { jsonbText } from "../src/jsonb.js";
import {
  MemoryIdempotencyStore,
  PostgresIdempotencyStore,
  handleIdempotent,
  postgresSchema,
  type IdempotencyStore,
  type Queryable,
} from "../src/index.js";

const db = new PGlite();
afterAll(async () => {
  await db.close();
});

async function postgres(): Promise<IdempotencyStore<unknown>> {
  await db.exec(postgresSchema("holdsend_jsonb"));
  await db.exec("TRUNCATE holdsend_jsonb");
  return new PostgresIdempotencyStore({
    db,
    table: "holdsend_jsonb",
    transaction: (fn) => db.transaction((tx) => fn(tx as unknown as Queryable)),
  }) as IdempotencyStore<unknown>;
}

const cut = "Need water \ud83d"; // "Need water 💧" cut by slice(0, 12)
const cases: [string, unknown, unknown][] = [
  ["a NUL character", { text: "a\u0000b" }, { text: "a�b" }],
  ["a lone high surrogate", { text: cut }, { text: "Need water �" }],
  ["a lone low surrogate", ["\udca7 end"], ["� end"]],
  ["a NUL in a key", { ["k\u0000"]: 1 }, { ["k�"]: 1 }],
];

describe.each([
  ["memory", async () => new MemoryIdempotencyStore() as IdempotencyStore<unknown>, false],
  ["postgres (PGlite)", postgres, true],
] as const)("an answer JSONB cannot hold, %s store", (_name, makeStore, replaced) => {
  it.each(cases)("%s: created once, answered, replayed", async (_what, body, stored) => {
    const store = await makeStore();
    let creates = 0;
    const call = () =>
      handleIdempotent({
        store,
        owner: "person-a",
        operation: "note.create",
        headers: { "idempotency-key": "key-jsonb-00000001" },
        content: { text: "synthetic" },
        create: async () => {
          creates += 1;
          return { status: 201, body, headers: { "x-note": "1", "x-title": "t\ud83d" }, resourceRef: "note\u00001" };
        },
      });
    const first = await call();
    expect(first.outcome).toBe("created");
    expect(first.body).toEqual(body);
    const again = await call();
    expect(again.outcome).toBe("replayed");
    expect(again.status).toBe(201);
    expect(again.body).toEqual(replaced ? stored : body);
    expect(again.headers["x-note"]).toBe("1");
    expect(again.headers["x-title"]).toBe(replaced ? "t\ufffd" : "t\ud83d");
    expect(creates).toBe(1);
  });
});

it("a resourceRef with a NUL is stored, and tombstoning by it still finds the record", async () => {
  const store = await postgres();
  const call = () =>
    handleIdempotent({
      store,
      owner: "person-a",
      operation: "note.create",
      headers: { "idempotency-key": "key-jsonb-00000002" },
      content: { text: "synthetic" },
      create: async () => ({ status: 201, body: { id: 1 }, resourceRef: "note\u00001" }),
    });
  expect((await call()).outcome).toBe("created");
  const gone = await store.transaction((tx) => store.tombstoneResource(tx, { owner: "person-a", operation: "note.create", resourceRef: "note\u00001" }));
  expect(gone).toBe(1);
  expect((await call()).outcome).toBe("gone");
});

describe("jsonbText", () => {
  it("leaves storable JSON exactly as JSON.stringify writes it", () => {
    for (const v of [{ a: "💧 ok", b: [1, null, true] }, "\\u0000 typed by hand", "\\ud83d typed", { d: new Date(0) }, { u: undefined, n: 1 }, null]) {
      expect(jsonbText(v)).toBe(JSON.stringify(v));
    }
  });

  it("keeps a key named __proto__ as data", () => {
    const v = JSON.parse('{"__proto__":{"x":"\\u0000"}}');
    expect(jsonbText(v)).toBe('{"__proto__":{"x":"�"}}');
  });

  it("is accepted by JSONB for every replaced case", async () => {
    for (const [, body] of cases) {
      const text = jsonbText(body);
      const row = await db.query<{ v: string }>("SELECT $1::jsonb::text AS v", [text]);
      expect(JSON.parse(row.rows[0]!.v)).toEqual(JSON.parse(text));
    }
  });
});
