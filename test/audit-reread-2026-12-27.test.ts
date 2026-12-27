/** Regression tests for what the second reading of the final audit's fixes found (docs/audits/2026-12-26-final-audit.md). */
import { afterEach, expect, it, vi } from "vitest";
import { MemoryStore, Outbox, createFlushScheduler } from "@holdsend/core";
import { KeyValueStore, runBackgroundFlush, type AsyncKeyValue } from "@holdsend/react-native";

afterEach(() => {
  vi.useRealTimers();
});

it.each([
  ["throws at once", () => { throw new Error("synthetic"); }],
  ["returns nothing", () => undefined],
])("KeyValueStore.isDurable() still answers when a hand-written removeItem %s", async (_what, removeItem) => {
  const data = new Map<string, string>();
  const backend = { getItem: async (k: string) => data.get(k) ?? null, setItem: async (k: string, v: string) => void data.set(k, v), removeItem };
  expect(await new KeyValueStore(backend as unknown as AsyncKeyValue).isDurable()).toBe(true);
});

it("a background flush with no limit waits for the flush", async () => {
  const outbox = new Outbox<string>({
    store: new MemoryStore(),
    send: () => new Promise((resolve) => setTimeout(() => resolve({ type: "sent" }), 50)),
  });
  await outbox.add("note", "a");
  expect((await runBackgroundFlush(outbox, { budgetMs: Infinity })).outcome).toBe("done");
});

it("a scheduler backoff longer than a timer holds does not run passes without pause", async () => {
  vi.useFakeTimers();
  let passes = 0;
  const scheduler = createFlushScheduler({
    backoffMs: [30 * 86_400_000],
    flush: async () => {
      passes += 1;
      return { sent: 0, retry: 1, busy: 0, stuck: 0 };
    },
  });
  scheduler.kick();
  await vi.advanceTimersByTimeAsync(60_000);
  scheduler.stop();
  expect(passes).toBe(1);
});
