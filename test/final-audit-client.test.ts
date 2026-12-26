/** Regression tests for the client findings of the final audit (docs/audits/2026-12-26-final-audit.md). */
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { MemoryStore, Outbox, type AttemptOutcome } from "@holdsend/core";
import { KeyValueStore, fromMmkv } from "@holdsend/react-native";
import { IndexedDbStore, createWebStore } from "@holdsend/web";

const DAY = 86_400_000;

describe("durability checks that overlap, on storage that works", () => {
  it("every tab that asks is told true", async () => {
    const indexedDB = new IDBFactory();
    const tabs = [1, 2].map(() => new IndexedDbStore({ name: "p", indexedDB }));
    await Promise.all(tabs.map((t) => t.read()));
    expect(await Promise.all(tabs.map((t) => t.isDurable()))).toEqual([true, true]);
  });

  it.each([2, 3, 4, 6])("%i tabs opening at once never fall back to memory", async (n) => {
    const indexedDB = new IDBFactory();
    const reasons: string[] = [];
    const stores = await Promise.all(Array.from({ length: n }, () => createWebStore({ name: "p", indexedDB, onFallback: (r) => void reasons.push(String(r)) })));
    expect(stores.filter((s) => s instanceof MemoryStore)).toEqual([]);
    expect(reasons).toEqual([]);
  });

  it("the check leaves nothing behind in IndexedDB", async () => {
    const indexedDB = new IDBFactory();
    const store = new IndexedDbStore({ name: "p", indexedDB });
    expect(await store.isDurable()).toBe(true);
    const db = await new Promise<IDBDatabase>((resolve) => {
      const open = indexedDB.open("p");
      open.onsuccess = () => resolve(open.result);
    });
    for (const name of Array.from(db.objectStoreNames)) {
      const count = await new Promise<number>((resolve) => {
        const request = db.transaction(name).objectStore(name).count();
        request.onsuccess = () => resolve(request.result);
      });
      expect(count, name).toBe(0);
    }
    db.close();
  });

  it("KeyValueStore answers true to two calls at once and leaves nothing behind", async () => {
    const data = new Map<string, string>();
    const tick = () => new Promise((r) => setTimeout(r, 1));
    const store = new KeyValueStore({
      getItem: async (k) => (await tick(), data.get(k) ?? null),
      setItem: async (k, v) => (await tick(), void data.set(k, v)),
      removeItem: async (k) => (await tick(), void data.delete(k)),
    });
    expect(await Promise.all([store.isDurable(), store.isDurable()])).toEqual([true, true]);
    expect(data.size).toBe(0);
  });
});

it("KeyValueStore removes its test value when reading it back fails", async () => {
  const data = new Map<string, string>();
  const store = new KeyValueStore({
    getItem: async () => Promise.reject(new Error("synthetic read failure")),
    setItem: async (k, v) => void data.set(k, v),
    removeItem: async (k) => void data.delete(k),
  });
  expect(await store.isDurable()).toBe(false);
  expect(data.size).toBe(0);
});

describe("fromMmkv", () => {
  const base = (data: Map<string, string>) => ({ getString: (k: string) => data.get(k), set: (k: string, v: string) => void data.set(k, v) });
  it.each(["remove", "delete"])("removes with an instance that has %s()", async (method) => {
    const data = new Map([["k", "v"]]);
    await fromMmkv({ ...base(data), [method]: (k: string) => data.delete(k) }).removeItem("k");
    expect(data.size).toBe(0);
  });
  it("says so when the instance can do neither", async () => {
    await expect(fromMmkv(base(new Map())).removeItem("k")).rejects.toThrow("neither remove() nor delete()");
  });
});

describe("settings and values that stopped delivery", () => {
  it("an attempt timeout longer than a timer holds does not end the attempt at once", async () => {
    const outbox = new Outbox<string>({
      store: new MemoryStore(),
      policy: { attemptTimeoutMs: 30 * DAY },
      send: () => new Promise<AttemptOutcome>((resolve) => setTimeout(() => resolve({ type: "sent" }), 30)),
    });
    await outbox.add("k", "x");
    expect(await outbox.flush()).toMatchObject({ sent: 1, retry: 0 });
  });

  it("a claimRenewMs longer than a timer holds does not renew without pause", async () => {
    const store = new MemoryStore<string>();
    const update = vi.spyOn(store, "update");
    const outbox = new Outbox<string>({
      store,
      policy: { claimRenewMs: 30 * DAY, staleClaimMs: 90 * DAY },
      send: () => new Promise<AttemptOutcome>((resolve) => setTimeout(() => resolve({ type: "sent" }), 50)),
    });
    await outbox.add("k", "x");
    await outbox.flush();
    expect(update.mock.calls.length).toBeLessThan(8);
  });

  it("a headerOptions that throws for one item is that item's failed attempt, not the flush's", async () => {
    const send = vi.fn(async () => ({ type: "sent" }) as const);
    const outbox = new Outbox<string>({
      store: new MemoryStore(),
      headerOptions: (i) => {
        if (i.payload === "bad") throw new Error("app bug");
        return {};
      },
      send,
    });
    const now = Date.now();
    const bad = await outbox.add("k", "bad", { writtenAt: now - 10 });
    await outbox.add("k", "good", { writtenAt: now });
    expect(await outbox.flush()).toMatchObject({ sent: 1, retry: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    const left = (await outbox.list()).find((e) => e.item.key === bad.key)!.item;
    expect(left).toMatchObject({ state: "waiting", lastError: { message: "app bug" } });
  });

  it("a written time no Date can hold is refused by add()", async () => {
    const outbox = new Outbox<string>({ store: new MemoryStore(), send: async () => ({ type: "sent" }) });
    for (const writtenAt of [Date.now() * 1e6, 864e13 + 1, Infinity, NaN, 0, -1, String(Date.now()) as unknown as number, new Date() as unknown as number]) await expect(outbox.add("k", "x", { writtenAt }), String(writtenAt)).rejects.toThrow(TypeError);
    await expect(outbox.add("k", "x", { writtenAt: 864e13 })).resolves.toMatchObject({ writtenAt: 864e13 });
  });
});
