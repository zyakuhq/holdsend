/** Outbox and scheduler rules no test held the code to (decision 0047). Times are virtual. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore, Outbox, createFlushScheduler, type AttemptOutcome, type FlushReport, type OutboxItem, type OutboxOptions } from "../src/index.js";

const NOW = Date.parse("2026-10-25T12:00:00.000Z");
const SENT: AttemptOutcome = { type: "sent" };

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

function setup(options: Partial<OutboxOptions<string>> = {}) {
  const store = new MemoryStore<string>();
  return { store, outbox: new Outbox<string>({ store, send: async () => SENT, ...options }) };
}

describe("subscribe", () => {
  it("tells a listener about an add, each step of a send and a person's choice, until it unsubscribes", async () => {
    const { outbox, store } = setup();
    const seen: (string | undefined)[] = [];
    let calls = 0;
    const unsubscribe = outbox.subscribe(() => {
      calls += 1;
      void store.read().then((items) => seen.push(items[0]?.state));
    });
    const first = await outbox.add("k", "a");
    expect(calls).toBe(1);
    await outbox.cancel(first.key);
    expect(calls).toBe(2);
    await outbox.add("k", "b");
    expect(calls).toBe(3);
    await outbox.flush();
    // Once when it is claimed (so a screen can show "sending"), once when it settles.
    expect(calls).toBe(5);
    expect(seen).toContain("sending");
    unsubscribe();
    await outbox.add("k", "c");
    expect(calls).toBe(5);
  });
});

describe("add", () => {
  it("refuses a key the server would refuse, and stores nothing", async () => {
    const { outbox } = setup();
    await expect(outbox.add("k", "a", { key: "short" })).rejects.toThrow(TypeError);
    expect(await outbox.list()).toEqual([]);
  });

  it("stores no owner field for an item without an owner, and takes askAfterMs of 0", async () => {
    const { outbox } = setup();
    expect(await outbox.add("k", "a")).not.toHaveProperty("owner");
    expect((await outbox.add("k", "b", { askAfterMs: 0 })).askBy).toBe(NOW);
  });
});

describe("flush", () => {
  it("sends the oldest written first, in whatever order the store gives the items", async () => {
    for (const order of [[1, 2, 3], [3, 2, 1], [2, 3, 1]]) {
      const sent: string[] = [];
      const { outbox } = setup({ send: async (item) => (sent.push(item.payload), SENT) });
      for (const n of order) await outbox.add("k", String(n), { writtenAt: NOW - 1000 + n });
      await outbox.flush();
      expect(sent).toEqual(["1", "2", "3"]);
    }
  });

  it("reports only what happened", async () => {
    const { outbox } = setup();
    await outbox.add("k", "a");
    expect(await outbox.flush()).toStrictEqual({ sent: 1, retry: 0, busy: 0, stuck: 0 });
  });

  it("does not say it stopped offline when it never did, though an item is due again", async () => {
    let first = true;
    const { outbox } = setup({
      send: async (item) => {
        if (item.payload === "b") vi.setSystemTime(Date.now() + 60_000);
        else if (first) return (first = false), { type: "retry", noAnswer: true };
        return SENT;
      },
    });
    await outbox.add("k", "a", { writtenAt: NOW - 2 });
    await outbox.add("k", "b", { writtenAt: NOW - 1 });
    expect(await outbox.flush()).toStrictEqual({ sent: 1, retry: 1, busy: 0, stuck: 0, nextCheckInMs: 0 });
  });

  it("does not carry a flush queued behind a failed one into a later flush", async () => {
    const sent: string[] = [];
    const { outbox, store } = setup({ send: async (item) => (sent.push(item.payload), SENT) });
    await outbox.add("k", "for a", { owner: "person-a" });
    await outbox.add("k", "for b", { owner: "person-b" });
    vi.spyOn(store, "read").mockRejectedValueOnce(new Error("disk"));
    const failing = outbox.flush("person-a");
    const queued = outbox.flush("person-b");
    await expect(failing).rejects.toThrow("disk");
    await expect(queued).rejects.toThrow("disk");
    await outbox.flush("person-a");
    expect(sent).toEqual(["for a"]);
  });

  it("leaves no timer running after an attempt, so nothing renews a finished claim", async () => {
    const { outbox } = setup();
    await outbox.add("k", "a");
    await outbox.flush();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("an attempt", () => {
  it("doubles its time after each timeout in a row, up to sixteen times", async () => {
    const base = 1000;
    for (const [timeouts, factor] of [[0, 1], [1, 2], [3, 8], [4, 16], [9, 16]] as const) {
      const item: OutboxItem<string> = { key: "key-000000001", kind: "k", payload: "a", writtenAt: NOW, state: "waiting", attempts: 0, touched: true, timeouts };
      let signal: AbortSignal | undefined;
      const outbox = new Outbox<string>({
        store: new MemoryStore([item]),
        policy: { attemptTimeoutMs: base },
        send: (_item, context) => ((signal = context.signal), new Promise(() => undefined)),
      });
      const run = outbox.flush();
      await vi.advanceTimersByTimeAsync(base * factor - 1);
      expect(signal!.aborted, `${timeouts} timeouts`).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal!.aborted, `${timeouts} timeouts`).toBe(true);
      expect((await run).retry).toBe(1);
    }
  });

  it("works without AbortController, and passes no signal then", async () => {
    vi.stubGlobal("AbortController", undefined);
    try {
      let context: object | undefined;
      const { outbox } = setup({ send: async (_item, c) => ((context = c), SENT) });
      await outbox.add("k", "a");
      expect((await outbox.flush()).sent).toBe(1);
      expect(context).not.toHaveProperty("signal");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("createFlushScheduler", () => {
  const report = (overrides: Partial<FlushReport> = {}): FlushReport => ({ sent: 0, retry: 0, busy: 0, stuck: 0, ...overrides });

  /** Starts a scheduler and returns the virtual times, from the first pass, at which it flushed. */
  async function passes(answer: () => FlushReport | "skipped", forMs: number, backoffMs?: number[]) {
    const at: number[] = [];
    const scheduler = createFlushScheduler({ flush: async () => (at.push(Date.now() - NOW), answer()), ...(backoffMs && { backoffMs }) });
    scheduler.kick();
    await vi.advanceTimersByTimeAsync(forMs);
    scheduler.stop();
    return at;
  }

  it("backs off 2, 5, 15, 30 and then every 60 seconds by default, also for an empty list", async () => {
    const expected = [0, 2000, 7000, 22_000, 52_000, 112_000, 172_000];
    expect(await passes(() => report({ retry: 1 }), 180_000)).toEqual(expected);
    vi.setSystemTime(NOW);
    expect(await passes(() => "skipped", 180_000, [])).toEqual(expected);
  });

  it("looks again when a pass says so, but not within 250 ms and not later than ten minutes", async () => {
    for (const [asked, waits] of [[0, 250], [5000, 5000], [60 * 60_000, 10 * 60_000]] as const) {
      vi.setSystemTime(NOW);
      let first = true;
      const at = await passes(() => report(first ? ((first = false), { nextCheckInMs: asked }) : {}), 2 * 60 * 60_000);
      expect(at).toEqual([0, waits]);
    }
  });

  it("gives every report to onReport", async () => {
    const reports: unknown[] = [];
    const scheduler = createFlushScheduler({ flush: async () => report({ sent: 2 }), onReport: (r) => reports.push(r) });
    scheduler.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(reports).toEqual([report({ sent: 2 })]);
  });

  it("schedules nothing when it is stopped during a pass", async () => {
    let finish!: (r: FlushReport) => void;
    let calls = 0;
    const scheduler = createFlushScheduler({ flush: () => ((calls += 1), new Promise((resolve) => (finish = resolve))) });
    scheduler.kick();
    scheduler.stop();
    finish(report({ retry: 1 }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer behind when it is stopped between passes", async () => {
    const scheduler = createFlushScheduler({ flush: async () => report({ retry: 1 }) });
    scheduler.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    scheduler.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
