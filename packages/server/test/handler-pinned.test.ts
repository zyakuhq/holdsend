/** handleIdempotent rules no test held the code to (decision 0047). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryIdempotencyStore, handleIdempotent, readHeader, type HandleOptions, type MemoryTx } from "../src/index.js";

const NOW = Date.parse("2026-10-25T12:00:00.000Z");
const KEYED = { "Idempotency-Key": "item-key-0001" };

afterEach(() => void vi.useRealTimers());

const handle = (options: Partial<HandleOptions<MemoryTx>> & Pick<HandleOptions<MemoryTx>, "create">) =>
  handleIdempotent<MemoryTx>({ store: new MemoryIdempotencyStore(), owner: "person-a", operation: "note.create", headers: KEYED, content: { text: "synthetic" }, ...options });

describe("what create answers", () => {
  it("is stored from 200 to 299 and rolled back outside that, with a key", async () => {
    for (const [status, stored] of [[199, false], [200, true], [201, true], [299, true], [300, false]] as const) {
      const store = new MemoryIdempotencyStore();
      let runs = 0;
      const once = () => handle({ store, create: async () => ((runs += 1), { status, body: null }) });
      expect(await once(), String(status)).toMatchObject({ status, outcome: stored ? "created" : "not_stored" });
      expect((await once()).outcome, String(status)).toBe(stored ? "replayed" : "not_stored");
      expect(runs).toBe(stored ? 1 : 2);
    }
  });

  it("reaches the app as its own error when it throws, without a key too", async () => {
    const error = new Error("database down");
    for (const headers of [KEYED, {}, undefined]) {
      await expect(handle({ headers, create: () => Promise.reject(error) })).rejects.toBe(error);
    }
  });

  it("is replayed without a headers field when it had none", async () => {
    const store = new MemoryIdempotencyStore();
    const complete = vi.spyOn(store, "completeInTransaction");
    await handle({ store, create: async () => ({ status: 201, body: { id: 1 } }) });
    expect(complete.mock.calls[0]![1].result).toStrictEqual({ status: 201, body: { id: 1 } });
  });
});

describe("waiting for a request with the same key", () => {
  /** The times at which a request that always finds its key busy looks at the store. */
  async function looksOf(options: Partial<HandleOptions<MemoryTx>>) {
    vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "Date"] });
    const store = new MemoryIdempotencyStore();
    const looks: number[] = [];
    vi.spyOn(store, "claim").mockImplementation(async () => (looks.push(Date.now() - NOW), { type: "in_progress" }));
    const answer = handle({ ...options, store, create: () => Promise.reject(new Error("must not run")) });
    // The request is hashed by native crypto, which virtual time does not wait for.
    while (looks.length === 0) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(5000);
    return { looks, answer: await answer };
  }

  it("looks again after 50 ms, then twice as long each time up to 500 ms, and answers 409 at two seconds", async () => {
    const { looks, answer } = await looksOf({});
    expect(looks).toEqual([0, 50, 150, 350, 750, 1250, 1750, 2000]);
    expect(answer).toMatchObject({ status: 409, outcome: "in_progress", headers: { "Retry-After": "1" } });
  });

  it("never looks more often than every 10 ms", async () => {
    expect((await looksOf({ pollMs: 0, waitMs: 30 })).looks).toEqual([0, 10, 30]);
  });
});

describe("a request so slow that another one took its claim", () => {
  /** The first `create` outlives its claim; a retry takes over and finishes while it still runs. */
  async function overtaken(waitMs: number) {
    let now = NOW;
    const store = new MemoryIdempotencyStore({ now: () => now });
    let runs = 0;
    const once = (create: HandleOptions<MemoryTx>["create"]) => handle({ store, now: () => now, waitMs, create });
    const slow = await once(async () => {
      now += 60 * 60_000;
      expect(await once(async () => ((runs += 1), { status: 201, body: { by: "the retry" } }))).toMatchObject({ outcome: "created" });
      return { status: 201, body: { by: "the slow one" } };
    });
    expect(runs).toBe(1);
    return slow;
  }

  it("answers with what the other one stored, while it may still wait", async () => {
    expect(await overtaken(2 * 60 * 60_000)).toMatchObject({ status: 201, body: { by: "the retry" }, outcome: "replayed" });
  });

  it("says in progress once its time is up, so the client asks again", async () => {
    expect(await overtaken(0)).toMatchObject({ status: 409, body: { code: "in_progress" }, outcome: "in_progress", headers: { "Retry-After": "1" } });
  });
});

describe("MemoryIdempotencyStore at the edges of its lifetimes", () => {
  const record = { owner: "person-a", operation: "note.create", key: "item-key-0001" };
  const claimAt = (store: MemoryIdempotencyStore, now: number) => store.claim({ ...record, requestHash: "h", now });

  it("takes over or purges a claim only after staleClaimMs, not at it", async () => {
    const store = new MemoryIdempotencyStore({ staleClaimMs: 1000, now: () => NOW });
    await claimAt(store, NOW);
    expect((await claimAt(store, NOW + 1000)).type).toBe("in_progress");
    expect(await store.purgeExpired(NOW + 1000)).toBe(0);
    expect(await store.purgeExpired(NOW + 1001)).toBe(1);
    await claimAt(store, NOW);
    expect((await claimAt(store, NOW + 1001)).type).toBe("claimed");
  });

  it("forgets a completed record when its lifetime ends", async () => {
    const store = new MemoryIdempotencyStore({ completedTtlMs: 1000, now: () => NOW });
    const claimed = await claimAt(store, NOW);
    if (claimed.type !== "claimed") throw new Error("expected a claim");
    await store.transaction((tx) => store.completeInTransaction(tx, { ...record, token: claimed.token, result: { status: 201, body: null } }));
    expect((await claimAt(store, NOW + 999)).type).toBe("replay");
    expect((await claimAt(store, NOW + 1000)).type).toBe("claimed");
  });
});

describe("readHeader", () => {
  it("says undefined for a header that is not there, whatever the headers are", () => {
    for (const headers of [undefined, {}, new Headers(), { get: () => null }]) expect(readHeader(headers, "Idempotency-Key")).toBeUndefined();
  });
});
