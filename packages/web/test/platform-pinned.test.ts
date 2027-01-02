/** How the web package meets the browser: rules no test held the code to (decision 0047). */
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexedDbStore, SenderLock, onBackgroundSync, requestBackgroundSync, requestPersistentStorage, type LeaseStorage, type WebLockApi } from "../src/index.js";

const NOW = Date.parse("2026-10-25T12:00:00.000Z");
const RECORD = "holdsend-sender.holder";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function memoryStorage(initial?: unknown) {
  const map = new Map<string, string>();
  if (initial !== undefined) map.set(RECORD, typeof initial === "string" ? initial : JSON.stringify(initial));
  const storage: LeaseStorage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
  return { map, storage, record: () => JSON.parse(map.get(RECORD) ?? "null") as { holder: string; until: number; lease: number } | null };
}

const granting: WebLockApi = { request: (_name, _options, callback) => callback({}) };

describe("SenderLock with Web Locks", () => {
  it("runs a task that fails once, and does not try it again under the lease", async () => {
    const { storage, map } = memoryStorage();
    let runs = 0;
    const lock = new SenderLock({ webLocks: granting, leaseStorage: storage, confirmDelayMs: 0 });
    await expect(
      lock.run(async () => {
        runs += 1;
        throw new Error("the flush failed");
      }),
    ).rejects.toThrow("the flush failed");
    expect(runs).toBe(1);
    expect(map.size).toBe(0);
    // And the tab is free to try again later.
    expect(await lock.run(async () => "ok")).toEqual({ ran: true, via: "web-lock", value: "ok" });
  });

  it("finds the browser's own locks and storage, unless told not to use them", async () => {
    const { storage } = memoryStorage();
    vi.stubGlobal("navigator", { locks: granting });
    vi.stubGlobal("localStorage", storage);
    const via = async (options: ConstructorParameters<typeof SenderLock>[0]) => {
      const run = await new SenderLock({ confirmDelayMs: 0, ...options }).run(async () => 1);
      return run.ran && run.via;
    };
    expect(await via({})).toBe("web-lock");
    expect(await via({ webLocks: null })).toBe("lease");
    expect(await via({ webLocks: null, leaseStorage: null })).toBe("alone");
    vi.stubGlobal("navigator", { locks: {} });
    expect(await via({})).toBe("lease");
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("localStorage", {});
    expect(await via({})).toBe("alone");
  });
});

describe("SenderLock with a lease", () => {
  it("is refused settings under which a held lease would run out", () => {
    expect(() => new SenderLock({ leaseMs: 5000, refreshMs: 5000 })).toThrow(RangeError);
    expect(() => new SenderLock({ leaseMs: 5001, refreshMs: 5000 })).not.toThrow();
  });

  it("holds 15 s, is refreshed every 5 s while the task runs, and is gone after it", async () => {
    vi.useFakeTimers({ now: NOW });
    const { storage, record, map } = memoryStorage();
    const lock = new SenderLock({ webLocks: null, leaseStorage: storage });
    let finish!: () => void;
    let started = false;
    const run = lock.run(() => ((started = true), new Promise<void>((resolve) => (finish = resolve))));
    expect(record()).toEqual({ holder: lock.holderId, until: NOW + 15_000, lease: 15_000 });
    await vi.advanceTimersByTimeAsync(49);
    expect(started).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toBe(true);
    await vi.advanceTimersByTimeAsync(4999);
    expect(record()!.until).toBe(NOW + 15_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(record()!.until).toBe(NOW + 50 + 5000 + 15_000);
    finish();
    expect(await run).toMatchObject({ ran: true, via: "lease" });
    expect(map.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not run when another tab's record is there after the pause", async () => {
    const { storage } = memoryStorage();
    const other = { holder: "other-tab", until: NOW + 15_000, lease: 15_000 };
    const lock = new SenderLock({ webLocks: null, leaseStorage: storage, now: () => NOW, wait: async () => storage.setItem(RECORD, JSON.stringify(other)) });
    let runs = 0;
    expect(await lock.run(async () => void (runs += 1))).toEqual({ ran: false });
    expect(runs).toBe(0);
  });

  it("runs alone, and still sends, when storage refuses writes", async () => {
    const { storage } = memoryStorage();
    const full = { ...storage, setItem: () => { throw new Error("quota"); } };
    expect(await new SenderLock({ webLocks: null, leaseStorage: full }).run(async () => "sent")).toEqual({ ran: true, via: "alone", value: "sent" });
  });

  it("leaves the record of a tab that took over alone, while it runs and after", async () => {
    vi.useFakeTimers({ now: NOW });
    const { storage, record } = memoryStorage();
    const other = { holder: "other-tab", until: NOW + 99_000, lease: 99_000 };
    const lock = new SenderLock({ webLocks: null, leaseStorage: storage, wait: async () => {} });
    await lock.run(async () => {
      storage.setItem(RECORD, JSON.stringify(other));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(record()).toEqual(other);
    });
    expect(record()).toEqual(other);
  });

  it("takes over at the moment a lease ends, and ignores a record it cannot read", async () => {
    const free = [{ holder: "other-tab", until: NOW, lease: 15_000 }, "{broken", "null", { holder: 5, until: NOW + 1000 }, { holder: "other-tab", until: "soon" }];
    for (const record of free) {
      const { storage } = memoryStorage(record);
      const lock = new SenderLock({ webLocks: null, leaseStorage: storage, now: () => NOW, wait: async () => {} });
      expect((await lock.run(async () => 1)).ran, JSON.stringify(record)).toBe(true);
    }
    // Ends exactly one lease from now: just stamped, so respected.
    const { storage } = memoryStorage({ holder: "other-tab", until: NOW + 15_000, lease: 15_000 });
    expect(await new SenderLock({ webLocks: null, leaseStorage: storage, now: () => NOW, wait: async () => {} }).run(async () => 1)).toEqual({ ran: false });
  });

  it("gives every tab its own id, with or without crypto.randomUUID", () => {
    const ids = () => new Set(Array.from({ length: 20 }, () => new SenderLock({ webLocks: null, leaseStorage: null }).holderId));
    vi.stubGlobal("crypto", { randomUUID: () => "from-the-browser" });
    expect([...ids()]).toEqual(["from-the-browser"]);
    vi.stubGlobal("crypto", {});
    expect(ids().size).toBe(20);
  });
});

describe("requestBackgroundSync", () => {
  const registration = (register: unknown) => ({ ready: Promise.resolve({ sync: { register } }) });

  it("uses the page's service worker and says background only after it registered", async () => {
    const tags: string[] = [];
    vi.stubGlobal("navigator", { serviceWorker: registration(async (tag: string) => void tags.push(tag)) });
    expect(await requestBackgroundSync()).toBe("background");
    expect(tags).toEqual(["holdsend"]);
    expect(await requestBackgroundSync({ serviceWorker: null })).toBe("open_app");
    vi.stubGlobal("navigator", {});
    expect(await requestBackgroundSync()).toBe("open_app");
  });

  it("waits three seconds for a service worker that never becomes ready", async () => {
    vi.useFakeTimers({ now: NOW });
    let answer: string | undefined;
    void requestBackgroundSync({ serviceWorker: { ready: new Promise(() => undefined) } }).then((a) => (answer = a));
    await vi.advanceTimersByTimeAsync(2999);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toBe("open_app");
  });
});

describe("onBackgroundSync", () => {
  it("asks for another try only when the result says something is waiting", async () => {
    const done = { sent: 1, retry: 0, busy: 0, stuck: 0 };
    const tries = async (result: unknown) => {
      let waited!: Promise<unknown>;
      onBackgroundSync({ tag: "holdsend", waitUntil: (p) => void (waited = p) }, async () => result);
      return waited.then(() => false, () => true);
    };
    for (const result of [done, { ran: true, value: done }, undefined, null, "text", { ran: true, value: undefined }, { ran: true, value: "text" }]) expect(await tries(result), JSON.stringify(result)).toBe(false);
    for (const more of [{ retry: 1 }, { busy: 1 }, { nextCheckInMs: 0 }, { deferredOffline: true }]) {
      expect(await tries({ ...done, ...more }), JSON.stringify(more)).toBe(true);
      expect(await tries({ ran: true, value: { ...done, ...more } }), JSON.stringify(more)).toBe(true);
    }
    expect(await tries({ ran: false })).toBe(true);
  });
});

describe("IndexedDbStore and its connection", () => {
  /** A factory whose opens are answered by `answers`, in turn. */
  function scripted(answers: ((request: Record<string, unknown> & { [on: string]: unknown }) => void)[]) {
    let opens = 0;
    const factory = {
      open() {
        const request: Record<string, unknown> = {};
        const answer = answers[opens++]!;
        queueMicrotask(() => answer(request));
        return request;
      },
    } as unknown as IDBFactory;
    return { factory, opens: () => opens };
  }
  const fire = (request: Record<string, unknown>, handler: string) => (request[handler] as () => void)();
  const working = async () => {
    const indexedDB = new IDBFactory();
    await new IndexedDbStore({ indexedDB }).read();
    const db = await new Promise<IDBDatabase>((resolve) => {
      const request = indexedDB.open("holdsend", 1);
      request.onsuccess = () => resolve(request.result);
    });
    return (request: Record<string, unknown>) => {
      request["result"] = db;
      fire(request, "onsuccess");
    };
  };

  it("needs an IndexedDB, and uses the browser's when none is given", async () => {
    vi.stubGlobal("indexedDB", undefined);
    expect(() => new IndexedDbStore()).toThrow("IndexedDB is not available");
    const indexedDB = new IDBFactory();
    vi.stubGlobal("indexedDB", indexedDB);
    await new IndexedDbStore().read();
    expect((await indexedDB.databases()).map((db) => db.name)).toEqual(["holdsend"]);
  });

  it("rejects when the database cannot be opened or is blocked, and opens it at the next call", async () => {
    const refuse = (error?: Error) => (request: Record<string, unknown>) => {
      request["error"] = error ?? null;
      fire(request, "onerror");
    };
    const { factory, opens } = scripted([refuse(new Error("no room")), refuse(), (request) => fire(request, "onblocked"), await working()]);
    const store = new IndexedDbStore({ indexedDB: factory });
    await expect(store.read()).rejects.toThrow("no room");
    await expect(store.read()).rejects.toThrow("could not open IndexedDB");
    await expect(store.read()).rejects.toThrow("blocked");
    expect(await store.read()).toEqual([]);
    expect(await store.read()).toEqual([]);
    expect(opens()).toBe(4);
  });

  it("reopens once for a connection that turned out closed, and not for any other error", async () => {
    const broken = (name: string) => (request: Record<string, unknown>) => {
      request["result"] = {
        transaction() {
          throw Object.assign(new Error(`a ${name}`), { name });
        },
      };
      fire(request, "onsuccess");
    };
    for (const name of ["InvalidStateError", "UnknownError"]) {
      const { factory, opens } = scripted([broken(name), await working()]);
      expect(await new IndexedDbStore({ indexedDB: factory }).read()).toEqual([]);
      expect(opens()).toBe(2);
    }
    const { factory, opens } = scripted([broken("NotFoundError"), await working()]);
    await expect(new IndexedDbStore({ indexedDB: factory }).read()).rejects.toThrow("a NotFoundError");
    expect(opens()).toBe(1);
  });

  it("rejects, and does not hang, when the browser fails a read", async () => {
    const failing = (error: Error | null) => (request: Record<string, unknown>) => {
      const tx = {
        objectStore: () => ({
          getAll() {
            const read: Record<string, unknown> = { error };
            queueMicrotask(() => fire(read, "onerror"));
            return read;
          },
        }),
      };
      request["result"] = { transaction: () => tx };
      fire(request, "onsuccess");
    };
    for (const [error, readSays, updateSays] of [[new Error("disk error"), "disk error", "disk error"], [null, "request failed", "read failed"]] as const) {
      const store = new IndexedDbStore({ indexedDB: scripted([failing(error)]).factory });
      await expect(store.read()).rejects.toThrow(readSays);
      await expect(store.update(() => undefined)).rejects.toThrow(updateSays);
    }
  });

  it("steps aside when something else deletes the database, and starts again after", async () => {
    const indexedDB = new IDBFactory();
    const store = new IndexedDbStore({ indexedDB });
    await store.read();
    const outcome = await new Promise((resolve) => {
      const request = indexedDB.deleteDatabase("holdsend");
      request.onsuccess = () => resolve("deleted");
      request.onblocked = () => resolve("blocked");
    });
    expect(outcome).toBe("deleted");
    expect(await store.read()).toEqual([]);
  });

  it("close() closes the connection, and the next call opens a new one", async () => {
    const indexedDB = new IDBFactory();
    const opened: IDBDatabase[] = [];
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (...args) => {
      const request = open(...args);
      request.addEventListener("success", () => opened.push(request.result));
      return request;
    };
    const store = new IndexedDbStore({ indexedDB });
    await store.read();
    store.close();
    await Promise.resolve();
    expect(() => opened[0]!.transaction("items")).toThrow();
    await store.read();
    expect(opened).toHaveLength(2);
  });
});

describe("requestPersistentStorage", () => {
  it("asks only when storage is not persistent yet, and never throws", async () => {
    let asked = 0;
    const ask = (persisted: (() => Promise<boolean>) | undefined, answer: () => Promise<boolean>) => {
      vi.stubGlobal("navigator", { storage: { persisted, persist: () => ((asked += 1), answer()) } });
      return requestPersistentStorage();
    };
    expect(await ask(async () => true, async () => false)).toBe(true);
    expect(asked).toBe(0);
    expect(await ask(async () => false, async () => true)).toBe(true);
    expect(await ask(undefined, async () => false)).toBe(false);
    expect(asked).toBe(2);
    expect(await ask(undefined, async () => Promise.reject(new Error("no")))).toBe(false);
    vi.stubGlobal("navigator", {});
    expect(await requestPersistentStorage()).toBe(false);
  });
});
