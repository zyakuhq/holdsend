/** KeyValueStore rules no test held the code to (decision 0047). */
import { describe, expect, it } from "vitest";
import type { OutboxItem } from "@holdsend/core";
import { CorruptOutboxError, KeyValueStore, OutboxTooLargeError, type AsyncKeyValue } from "../src/index.js";

const KEY = "holdsend:outbox";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage: AsyncKeyValue = {
    getItem: async (k) => data.get(k) ?? null,
    setItem: async (k, v) => void data.set(k, v),
    removeItem: async (k) => void data.delete(k),
  };
  return { storage, data, stored: () => data.get(KEY)! };
}

const item = (key: string, text = ""): OutboxItem => ({ key, kind: "note", payload: { text }, writtenAt: 1_700_000_000_000, state: "waiting", attempts: 0, touched: false });
const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const failure = (run: Promise<unknown>) => run.then(() => undefined, (err: unknown) => err);

describe("the size of a queue", () => {
  it("is counted in UTF-8 bytes, for every length a character can have", async () => {
    // The first and last character of each length, in code points.
    for (const text of ["\u0020\u007e\u007f", "\u0080\u07ff", "\u0800\ud7ff\ue000\uffff", "\u{10000}\u{1f600}\u{10ffff}", "नमस्ते 👋 hello"]) {
      const err = await failure(new KeyValueStore(memoryStorage().storage, { maxBytes: 1 }).update((items) => void items.push(item("synthetic-a", text))));
      expect(err).toBeInstanceOf(OutboxTooLargeError);
      expect(err).toMatchObject({ name: "OutboxTooLargeError", bytes: bytesOf([item("synthetic-a", text)]), maxBytes: 1 });
    }
  });

  it("may reach the limit and not pass it, 1,500,000 bytes unless the app says otherwise", async () => {
    const room = 1_500_000 - bytesOf([item("synthetic-a")]);
    const fits = memoryStorage();
    await new KeyValueStore(fits.storage).update((items) => void items.push(item("synthetic-a", "x".repeat(room))));
    expect(fits.stored()).toHaveLength(1_500_000);
    const over = memoryStorage();
    await expect(new KeyValueStore(over.storage).update((items) => void items.push(item("synthetic-a", "x".repeat(room + 1))))).rejects.toBeInstanceOf(OutboxTooLargeError);
    expect(over.data.size).toBe(0);
  });

  it("over the limit, grows by what settling needs (4096 bytes) and no more", async () => {
    const before = [item("synthetic-a", "x".repeat(20_000))];
    for (const [extra, written] of [[4096, true], [4097, false]] as const) {
      const { storage, stored } = memoryStorage({ [KEY]: JSON.stringify(before) });
      const err = await failure(new KeyValueStore(storage, { maxBytes: 21_000 }).update((items) => void ((items[0]!.payload as { text: string }).text += "x".repeat(extra))));
      expect(err === undefined).toBe(written);
      expect(stored().length - JSON.stringify(before).length).toBe(written ? extra : 0);
    }
  });

  it("past the ceiling, lets only a new claim grow the queue", async () => {
    const claimed: OutboxItem = { ...item("synthetic-a", "x".repeat(20_000)), state: "sending", claimToken: "one" };
    const attempt = async (change: (items: OutboxItem[]) => void) => {
      const { storage } = memoryStorage({ [KEY]: JSON.stringify([claimed]) });
      return failure(new KeyValueStore(storage, { maxBytes: 10_000 }).update(change));
    };
    expect(await attempt((items) => void Object.assign(items[0]!, { claimToken: "two and longer" }))).toBeUndefined();
    // The same claim, more bytes.
    expect(await attempt((items) => void (items[0]!.claimedAt = 1_700_000_000_000))).toBeInstanceOf(OutboxTooLargeError);
    // Another, longer item in the place of the one that was there.
    expect(await attempt((items) => void items.splice(0, 1, item("synthetic-b", "x".repeat(20_100))))).toBeInstanceOf(OutboxTooLargeError);
  });
});

describe("what is stored is not a queue", () => {
  it("is an error that leaves it alone, for valid JSON that is not a list too", async () => {
    for (const raw of ["{broken", '{"items":[]}', "null", '"text"']) {
      const { storage, stored } = memoryStorage({ [KEY]: raw });
      const store = new KeyValueStore(storage);
      for (const run of [() => store.read(), () => store.update((items) => void items.push(item("synthetic-a")))]) {
        const err = await failure(run());
        expect(err).toBeInstanceOf(CorruptOutboxError);
        expect(err).toMatchObject({ name: "CorruptOutboxError", raw });
      }
      expect(stored()).toBe(raw);
    }
  });
});

describe("two outboxes on one storage", () => {
  it("each keep every change when both are written at once", async () => {
    const { storage } = memoryStorage();
    const stores = ["outbox:one", "outbox:two"].map((key) => new KeyValueStore(storage, { key }));
    await Promise.all(Array.from({ length: 40 }, (_, n) => stores[n % 2]!.update((items) => void items.push(item(`synthetic-${n}`)))));
    for (const store of stores) expect(await store.read()).toHaveLength(20);
  });
});
