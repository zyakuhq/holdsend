/**
 * Upgrading from 0.2, against the real 0.2.0 packages from npm.
 *
 * upgrading.md says a saved queue needs no migration. These tests let 0.2.0
 * itself write the queue and the server's table, then carry on with the code
 * in this repository, and the other way round: while a deploy rolls out, an
 * old tab and a new one share one queue, and an old server instance and a
 * new one share one table (decision 0043).
 *
 * The random histories at the end run more cases with HOLDSEND_RUNS.
 */
import { PGlite } from "@electric-sql/pglite";
import { IDBFactory } from "fake-indexeddb";
import fc from "fast-check";
import * as coreOld from "holdsend-core-0.2";
import * as emergencyOld from "holdsend-core-0.2/emergency";
import * as nativeOld from "holdsend-react-native-0.2";
import * as serverOld from "holdsend-server-0.2";
import * as webOld from "holdsend-web-0.2";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as core from "@holdsend/core";
import * as emergency from "@holdsend/core/emergency";
import * as native from "@holdsend/react-native";
import * as server from "@holdsend/server";
import * as web from "@holdsend/web";

type Payload = { text: string };
type Item = core.OutboxItem<Payload>;
type Store = core.Store<Payload>;
type Version = "0.2" | "now";

const T0 = Date.parse("2026-12-29T12:00:00.000Z");
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

/** The same classes from both releases. 0.2's types are close enough to call them alike; its missing methods are never called. */
const CORE = { "0.2": coreOld as unknown as typeof core, now: core };
const EMERGENCY = { "0.2": emergencyOld as unknown as typeof emergency, now: emergency };
const SERVER = { "0.2": serverOld as unknown as typeof server, now: server };
const WEB = { "0.2": webOld as unknown as typeof web, now: web };
const NATIVE = { "0.2": nativeOld as unknown as typeof native, now: native };

/** One device's disk, opened by either release's own store class. */
const disks: Record<string, () => (version: Version) => Store> = {
  IndexedDB: () => {
    const factory = new IDBFactory();
    return (v) => new WEB[v].IndexedDbStore<Payload>({ indexedDB: factory });
  },
  "React Native key-value": () => {
    const values = new Map<string, string>();
    const backend = {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => void values.set(key, value),
      removeItem: async (key: string) => void values.delete(key),
    };
    return (v) => new NATIVE[v].KeyValueStore<Payload>(backend);
  },
};

describe("the 0.2 packages in these tests", () => {
  it("are the published 0.2.0, not this repository's code", async () => {
    expect("reconnected" in coreOld.Outbox.prototype).toBe(false);
    expect("reconnected" in core.Outbox.prototype).toBe(true);
    // 0.2's own server package must run on 0.2's core too.
    expect(serverOld.postgresSchema()).not.toContain("DO $holdsend$");
    expect(server.postgresSchema()).toContain("DO $holdsend$");
    for (const name of ["core", "server", "web", "react-native"]) {
      const { default: manifest } = (await import(`../node_modules/holdsend-${name}-0.2/package.json`)) as { default: { version: string } };
      expect(manifest.version).toBe("0.2.0");
    }
  });
});

describe.each(Object.keys(disks))("a queue saved by 0.2 in %s", (disk) => {
  /** Lets 0.2.0 leave one item in every state it can store. */
  async function savedByOld() {
    const open = disks[disk]!();
    let t = T0 - 40 * DAY;
    const outcomes: Record<string, core.AttemptOutcome | "dies"> = {
      silent: { type: "retry", noAnswer: true, error: { message: "offline" } },
      busy: { type: "retry", error: { message: "500" } },
      exhausted: { type: "retry", error: { message: "500" } },
      conflict: { type: "conflict", error: { code: "key_conflict", message: "different content" } },
      refused: { type: "refused", error: { message: "too long" } },
      died: "dies",
    };
    const old = (policy: core.PolicyOptions = {}) =>
      new CORE["0.2"].Outbox<Payload>({
        store: open("0.2"),
        now: () => t,
        policy: { claimRenewMs: 0, ...policy },
        send: async (item) => {
          const outcome = outcomes[item.payload.text];
          if (outcome === undefined) throw new Error(`0.2 must not send ${item.payload.text}`);
          return outcome === "dies" ? new Promise<core.AttemptOutcome>(() => undefined) : outcome;
        },
      });
    const keys: Record<string, string> = {};
    const add = async (text: string, options: core.AddOptions<Payload> = {}) => {
      keys[text] = (await old().add("post.create", { text }, { owner: "p1", ...options })).key;
    };
    await add("old");
    t = T0;
    for (const text of ["silent", "busy", "conflict", "refused"]) await add(text);
    await old().flush("p1");
    t += 10 * MIN;
    await add("exhausted");
    // One attempt is all this sender allows; the others are not due for it.
    const once = old({ maxAttempts: 1, retryDelaysMs: [DAY] });
    await once.flush("p1");
    await add("died");
    void old({ retryDelaysMs: [DAY] }).flush("p1");
    await expect.poll(async () => (await open("0.2").read()).find((i) => i.key === keys.died)?.state).toBe("sending");
    await add("held", { decide: () => "hold" });
    await add("asks", { askAfterMs: MIN });
    await add("fresh");
    return { open, keys, at: t };
  }

  it("is read as it was: same items, same keys, the same thing on screen", async () => {
    const { open, keys, at } = await savedByOld();
    const list = async (v: Version, now: number) =>
      Object.fromEntries((await new CORE[v].Outbox<Payload>({ store: open(v), now: () => now, send: async () => ({ type: "sent" }) }).list()).map((e) => [e.item.payload.text, [e.item.key, e.status]]));
    const before = await list("0.2", at);
    expect(await list("now", at)).toEqual(before);
    expect(before).toEqual({
      old: [keys.old, "needs_confirmation"],
      silent: [keys.silent, "sending"],
      busy: [keys.busy, "sending"],
      exhausted: [keys.exhausted, "stuck"],
      conflict: [keys.conflict, "stuck"],
      refused: [keys.refused, "stuck"],
      died: [keys.died, "sending"],
      held: [keys.held, "needs_confirmation"],
      asks: [keys.asks, "waiting"],
      fresh: [keys.fresh, "waiting"],
    });
  });

  it("is finished once each with the same keys, and nothing that waits for a person goes by itself", async () => {
    const { open, keys, at } = await savedByOld();
    let t = at;
    const sent: string[] = [];
    const now = new core.Outbox<Payload>({
      store: open("now"),
      now: () => t,
      policy: { claimRenewMs: 0 },
      send: async (item, { headers }) => {
        expect(headers["Idempotency-Key"]).toBe(item.key);
        sent.push(item.key);
        return { type: "sent" };
      },
    });
    // The 0.2 sender of "died" may still be alive: its claim is respected until it goes stale.
    await now.flush("p1");
    expect(sent).not.toContain(keys.died);
    expect(sent).toContain(keys.fresh);
    t += 6 * MIN;
    await now.flush("p1");
    // "asks" went in the first flush, before its minute was over.
    expect([...sent].sort()).toEqual([keys.silent, keys.busy, keys.died, keys.fresh, keys.asks].sort());

    for (const text of ["exhausted", "refused"]) expect(await now.retry(keys[text]!)).toEqual({ ok: true, key: keys[text], newKey: false });
    for (const text of ["old", "held"]) expect(await now.approve(keys[text]!)).toEqual({ ok: true, key: keys[text], newKey: false });
    expect(await now.retry(keys.conflict!)).toEqual({ ok: false, reason: "key_conflict" });
    await now.flush("p1");
    expect([...sent].sort()).toEqual(Object.values(keys).filter((k) => k !== keys.conflict).sort());
    expect((await now.list()).map((e) => e.item.key)).toEqual([keys.conflict]);
  });

  it("keeps emergency messages as one across the upgrade", async () => {
    const open = disks[disk]!();
    const box = (v: Version) => new EMERGENCY[v].EmergencyOutbox({ store: open(v) as core.Store<emergency.EmergencyMessage>, now: () => T0, send: async () => ({ type: "sent" }) });
    const first = await box("0.2").write("We are on the roof", { owner: "p1" });
    const second = await box("0.2").write("Water is rising", { owner: "p1" });
    expect([first.held, second.held]).toEqual([false, true]);
    // The same tap again, after the app updated itself.
    expect(await box("now").write("we are on the  roof", { owner: "p1" })).toMatchObject({ duplicate: true, held: false, item: { key: first.item.key } });
    expect(await box("now").write("Water is rising", { owner: "p1" })).toMatchObject({ duplicate: true, held: true, item: { key: second.item.key } });
    expect(await box("now").outbox.flush("p1")).toMatchObject({ sent: 1 });
    expect((await box("now").outbox.list()).map((e) => e.item.key)).toEqual([second.item.key]);
  });
});

describe("an old tab and a new one", () => {
  it.each([
    ["0.2", "now"],
    ["now", "0.2"],
  ] as [Version, Version][])("the lease of a %s tab stops a %s tab, and is free after it", async (first, then) => {
    const values = new Map<string, string>();
    const leaseStorage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v), removeItem: (k: string) => void values.delete(k) };
    const lock = (v: Version) => new WEB[v].SenderLock({ webLocks: null, leaseStorage, now: () => T0, wait: async () => undefined });
    let finish!: () => void;
    const held = lock(first).run(() => new Promise<void>((resolve) => (finish = resolve)));
    await expect.poll(() => finish).toBeTypeOf("function");
    expect(await lock(then).run(async () => "ran")).toEqual({ ran: false });
    finish();
    await held;
    expect(await lock(then).run(async () => "ran")).toMatchObject({ ran: true, value: "ran" });
  });
});

describe("a Postgres table made by 0.2", () => {
  let db: PGlite;
  let t = T0;
  const store = (v: Version) =>
    new SERVER[v].PostgresIdempotencyStore({ db: db as unknown as server.Queryable, transaction: (fn) => db.transaction((tx) => fn(tx as unknown as server.Queryable)), now: () => t });
  const post = (v: Version, key: string, content: unknown, body: unknown = { id: `row-${key}` }) =>
    SERVER[v].handleIdempotent<server.Queryable>({
      store: store(v),
      owner: "p1",
      operation: "post.create",
      headers: { "Idempotency-Key": key },
      content,
      now: () => t,
      waitMs: 0,
      create: async (tx) => {
        await tx.query("INSERT INTO posts (key) VALUES ($1)", [key]);
        return { status: 201, body, headers: { Location: `/posts/${key}` }, resourceRef: key };
      },
    });
  const copies = async (key: string) => (await db.query("SELECT 1 FROM posts WHERE key = $1", [key])).rows.length;

  beforeAll(async () => {
    db = new PGlite();
    await db.waitReady;
  });
  afterAll(() => db.close());
  beforeEach(async () => {
    t = T0;
    await db.exec("DROP TABLE IF EXISTS holdsend_idempotency; DROP TABLE IF EXISTS holdsend_draft_updates; DROP TABLE IF EXISTS posts; CREATE TABLE posts (key TEXT NOT NULL)");
    await db.exec(serverOld.postgresSchema());
    await db.exec(serverOld.postgresDraftSchema());
  });

  it("ends up the same as a table made new, and the 0.2 schema still runs on it", async () => {
    const shape = async () => ({
      columns: (await db.query("SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name LIKE 'holdsend%' ORDER BY 1, 2")).rows,
      indexes: (await db.query("SELECT indexname, indexdef FROM pg_indexes WHERE tablename LIKE 'holdsend%' ORDER BY 1")).rows,
      checks: (await db.query("SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid::regclass::text LIKE 'holdsend%' ORDER BY 1")).rows,
    });
    await db.exec(server.postgresSchema());
    await db.exec(server.postgresDraftSchema());
    const upgraded = await shape();
    // An old instance that restarts during the roll-out runs its own schema again.
    await db.exec(serverOld.postgresSchema());
    await db.exec(serverOld.postgresDraftSchema());
    expect(await shape()).toEqual(upgraded);
    await db.exec("DROP TABLE holdsend_idempotency; DROP TABLE holdsend_draft_updates");
    await db.exec(server.postgresSchema());
    await db.exec(server.postgresDraftSchema());
    expect(await shape()).toEqual(upgraded);
    expect(upgraded.columns.length).toBeGreaterThan(20);
    expect(upgraded.indexes.length).toBeGreaterThan(5);
  });

  // The first request reached one release; the retry reaches the other.
  describe.each([
    ["0.2", "now"],
    ["now", "0.2"],
  ] as [Version, Version][])("a request answered by %s and retried on %s", (first, then) => {
    beforeEach(async () => {
      await db.exec(server.postgresSchema());
    });

    it("gets the original answer, body and headers, and creates nothing", async () => {
      const contents: unknown[] = [{ text: "plain" }, { b: 1, a: { d: [1, null, "é 😀"], c: 1e21 } }, "42", 42, null, [], { __proto__x: -0 }];
      for (const [n, content] of contents.entries()) {
        const key = `answered-${n}`;
        const answer = await post(first, key, content);
        expect(answer.outcome).toBe("created");
        const again = await post(then, key, content);
        expect(again).toMatchObject({ outcome: "replayed", status: 201, body: { id: `row-${key}` }, headers: { Location: `/posts/${key}` } });
        expect(await copies(key)).toBe(1);
      }
    });

    it("is refused when the content differs", async () => {
      await post(first, "different-1", { text: "a" });
      expect(await post(then, "different-1", { text: "b" })).toMatchObject({ status: 409, body: { code: "key_conflict" } });
      expect(await copies("different-1")).toBe(1);
    });

    it("waits for a live claim, takes over a dead one, and the old holder cannot commit", async () => {
      const id = { owner: "p1", operation: "post.create", key: "claimed-01" };
      const requestHash = await SERVER[first].hashRequest(id.operation, { text: "x" });
      const claim = await store(first).claim({ ...id, requestHash, now: t });
      if (claim.type !== "claimed") throw new Error("expected a claim");
      expect(await post(then, id.key, { text: "x" })).toMatchObject({ status: 409, body: { code: "in_progress" } });
      t += 6 * MIN;
      expect(await post(then, id.key, { text: "x" })).toMatchObject({ outcome: "created" });
      const late = store(first).transaction(async (tx) => {
        await tx.query("INSERT INTO posts (key) VALUES ($1)", [id.key]);
        await store(first).completeInTransaction(tx, { ...id, token: claim.token, result: { status: 201, body: {} } });
      });
      await expect(late).rejects.toBeInstanceOf(SERVER[first].ClaimLostError);
      expect(await copies(id.key)).toBe(1);
    });

    it("stays gone after a delete, and purging by either keeps what a retry needs", async () => {
      await post(first, "deleted-01", { text: "x" });
      await post(first, "stays-0001", { text: "y" });
      expect(await store(then).transaction((tx) => store(then).tombstoneResource(tx, { owner: "p1", operation: "post.create", resourceRef: "deleted-01" }))).toBe(1);
      t += 400 * DAY;
      await store(first).purgeExpired();
      await store(then).purgeExpired();
      for (const v of [first, then]) {
        expect(await post(v, "deleted-01", { text: "x" })).toMatchObject({ status: 410, body: { code: "gone" } });
        expect(await post(v, "stays-0001", { text: "y" })).toMatchObject({ outcome: "replayed" });
      }
    });
  });

  it("keeps draft updates: both releases add to one log, and a retry is the same update", async () => {
    await db.exec(server.postgresSchema());
    await db.exec(server.postgresDraftSchema());
    const log = (v: Version) => new SERVER[v].PostgresDraftLog({ db: db as unknown as server.Queryable });
    const accept = (v: Version, id: string, update: Partial<server.NewDraftUpdate>) =>
      SERVER[v].acceptDraftUpdate<server.Queryable>({
        store: store(v),
        log: log(v),
        owner: "p1",
        headers: { "Idempotency-Key": id },
        update: { draftId: "d1", reason: "edit", writtenAt: T0, payload: { text: id }, ...update } as server.NewDraftUpdate,
      });
    expect(await accept("0.2", "update-001", {})).toMatchObject({ status: 201, body: { rev: 1 } });
    expect(await accept("now", "update-002", { baseRev: 1, baseId: "update-001" })).toMatchObject({ status: 201, body: { rev: 2 } });
    // An older phone, still on revision 1, through the old instance: a conflict, not a lost edit.
    expect(await accept("0.2", "update-003", { baseRev: 1, baseId: "update-001" })).toMatchObject({ status: 201, body: { rev: 3 } });
    expect(await accept("now", "update-001", {})).toMatchObject({ outcome: "replayed", body: { rev: 1 } });
    expect(await accept("0.2", "update-002", { baseRev: 1, baseId: "update-001" })).toMatchObject({ outcome: "replayed", body: { rev: 2 } });
    const updates = await log("now").list("p1", "d1");
    expect(await log("0.2").list("p1", "d1")).toEqual(updates);
    expect(updates.map((u) => [u.id, u.payload])).toEqual([1, 2, 3].map((n) => [`update-00${n}`, { text: `update-00${n}` }]));
    const state = await server.readDraftState(log("now"), "p1", "d1");
    expect(state.conflicted).toBe(true);
    expect(state.heads.map((h) => h.id).sort()).toEqual(["update-002", "update-003"]);
  });
});

/**
 * Random histories in the middle of a roll-out: senders of both releases on
 * one queue, server instances of both on one table, a network that loses
 * requests and answers, and apps killed while sending.
 */
type Fate = "ok" | "drop_request" | "drop_response" | "duplicate" | "server_error" | "write_fails" | "crash";
const FATES: Fate[] = ["ok", "drop_request", "drop_response", "duplicate", "server_error", "write_fails", "crash"];
const version = fc.constantFrom<Version>("0.2", "now");
type Step =
  | { kind: "add"; by: Version }
  | { kind: "flush"; by: Version }
  | { kind: "together" }
  | { kind: "advance"; ms: number }
  | { kind: "press"; by: Version; index: number; button: "send" | "cancel" | "discard" }
  | { kind: "purge"; by: Version };
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("add" as const), by: version }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("flush" as const), by: version }) },
  { weight: 2, arbitrary: fc.constant({ kind: "together" as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("advance" as const), ms: fc.oneof(fc.integer({ min: 0, max: 4 * MIN }), fc.integer({ min: 0, max: DAY })) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("press" as const), by: version, index: fc.nat(20), button: fc.constantFrom("send" as const, "cancel" as const, "discard" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("purge" as const), by: version }) },
);

describe("never twice, never lost, while old and new run side by side", () => {
  const RUNS = Number(process.env.HOLDSEND_RUNS ?? 60);
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec("CREATE TABLE posts (key TEXT NOT NULL, text TEXT NOT NULL)");
    await db.exec(serverOld.postgresSchema());
    await db.exec(server.postgresSchema());
  });
  afterAll(() => db.close());

  async function history(disk: string, steps: Step[], fates: Fate[], routes: Version[]) {
    await db.exec("TRUNCATE holdsend_idempotency; TRUNCATE posts");
    const open = disks[disk]!();
    let clock = T0;
    const now = () => clock;
    let reliable = false;
    let requests = 0;
    let attempts = 0;
    const idem = (v: Version) =>
      new SERVER[v].PostgresIdempotencyStore({ db: db as unknown as server.Queryable, transaction: (fn) => db.transaction((tx) => fn(tx as unknown as server.Queryable)), now });
    const serve = async (item: Item, headers: Record<string, string>, failWrite = false): Promise<core.AttemptOutcome> => {
      // The load balancer picks an instance: a retry may well reach the other release.
      const v = routes[requests++ % routes.length]!;
      const answer = await SERVER[v]
        .handleIdempotent<server.Queryable>({
          store: idem(v),
          owner: "p1",
          operation: "post.create",
          headers,
          content: item.payload,
          now,
          waitMs: 0,
          create: async (tx, { key }) => {
            await tx.query("INSERT INTO posts (key, text) VALUES ($1, $2)", [key, item.payload.text]);
            if (failWrite) throw new Error("database write failed");
            return { status: 201, body: { ok: true } };
          },
        })
        .catch(() => ({ status: 500, body: null }));
      return core.classifyResponse(answer.status, (answer.body as { code?: string } | null)?.code);
    };

    const killed = new Map<Version, () => void>();
    const newSender = (v: Version) =>
      new CORE[v].Outbox<Payload>({
        store: open(v),
        now,
        policy: { claimRenewMs: 0, maxAttempts: 4 },
        send: async (item, { headers }) => {
          const fate = reliable ? "ok" : fates[attempts++ % fates.length]!;
          if (fate === "drop_request") throw new Error("Network request failed");
          if (fate === "server_error") return { type: "retry", error: { message: "500" } };
          if (fate === "crash") {
            // Half the time the request had left: what the server did stays.
            if (attempts % 2) await serve(item, headers);
            killed.get(v)?.();
            return new Promise(() => undefined);
          }
          if (fate === "duplicate") return (await Promise.all([serve(item, headers), serve(item, headers)]))[0]!;
          const answer = await serve(item, headers, fate === "write_fails");
          if (fate === "drop_response") throw new Error("Network request failed");
          return answer;
        },
      });
    const senders: Record<Version, core.Outbox<Payload>> = { "0.2": newSender("0.2"), now: newSender("now") };
    const flush = async (v: Version) => {
      const crash = new Promise<"killed">((resolve) => killed.set(v, () => resolve("killed")));
      if ((await Promise.race([senders[v].flush("p1"), crash])) === "killed") senders[v] = newSender(v);
      killed.delete(v);
    };

    const written: { key: string; text: string }[] = [];
    const never = new Set<string>();
    const maybe = new Set<string>();
    for (const s of steps) {
      if (s.kind === "add") {
        const text = `note ${written.length}`;
        written.push({ key: (await senders[s.by].add("post.create", { text }, { owner: "p1" })).key, text });
      } else if (s.kind === "flush") await flush(s.by);
      else if (s.kind === "together") {
        // Two browser tabs can run different releases at the same moment; a phone app cannot.
        if (disk === "IndexedDB") await Promise.all([flush("0.2"), flush("now")]);
        else for (const v of ["0.2", "now"] as const) await flush(v);
      }
      else if (s.kind === "advance") clock += s.ms;
      else if (s.kind === "purge") await idem(s.by).purgeExpired();
      else {
        const list = await senders[s.by].list();
        const key = list[s.index % Math.max(1, list.length)]?.item.key;
        if (key === undefined) continue;
        if (s.button === "send") await senders[s.by].retry(key);
        else if (s.button === "cancel") {
          if ((await senders[s.by].cancel(key)) === "cancelled") never.add(key);
        } else {
          const result = await senders[s.by].discard(key);
          if (result === "discarded") never.add(key);
          if (result === "discarded_may_exist") maybe.add(key);
        }
      }
    }

    // The upgrade is complete: only the new release is left to finish the queue.
    reliable = true;
    const last = newSender("now");
    routes = ["now"];
    for (let round = 0; round < 6 && (await last.list()).length > 0; round += 1) {
      clock += 10 * MIN;
      for (const { item, status } of await last.list()) if (status === "stuck") await last.retry(item.key);
      await last.flush("p1");
    }
    expect(await last.list()).toEqual([]);

    const rows = (await db.query<{ key: string; text: string }>("SELECT key, text FROM posts")).rows;
    for (const w of written) {
      const mine = rows.filter((r) => r.key === w.key);
      if (never.has(w.key)) expect(mine, `${w.key} was never sent`).toHaveLength(0);
      else if (maybe.has(w.key)) expect(mine.length, `${w.key} was discarded`).toBeLessThanOrEqual(1);
      else expect(mine, `${w.key} must exist exactly once`).toEqual([w]);
    }
    expect(rows.filter((r) => !written.some((w) => w.key === r.key))).toEqual([]);
  }

  it.each(Object.keys(disks))("on %s", async (disk) => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 5, maxLength: 25 }), fc.array(fc.constantFrom(...FATES), { minLength: 1, maxLength: 12 }), fc.array(version, { minLength: 1, maxLength: 5 }), (steps, fates, routes) =>
        history(disk, steps, fates, routes),
      ),
      { numRuns: RUNS },
    );
  });
});
