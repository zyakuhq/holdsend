/**
 * Decision 0040: what the review of claims and takeover found. Each test
 * fails on the code before it, except the last, which pins what the web
 * README tells apps to do when people switch accounts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore, Outbox, classifyResponse, createFlushScheduler, type AttemptOutcome } from "../src/index.js";

const T0 = Date.parse("2026-12-25T12:00:00Z");
const MIN = 60_000;
const never = () => new Promise<AttemptOutcome>(() => undefined);
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

beforeEach(() => void vi.useFakeTimers({ now: T0 }));
afterEach(() => void vi.useRealTimers());

describe("an item that becomes due while a pass sends something else", () => {
  it("is sent by the scheduler when its backoff ends during the pass", async () => {
    const sent: string[] = [];
    let tries = 0;
    const outbox = new Outbox<string>({
      store: new MemoryStore(),
      send: async (item) => {
        if (item.payload === "x" && (tries += 1) === 1) throw new Error("network");
        if (item.payload === "y") await sleep(1500);
        sent.push(item.payload);
        return { type: "sent" };
      },
    });
    const scheduler = createFlushScheduler({ flush: () => outbox.flush() });
    await outbox.add("post", "x");
    scheduler.kick();
    await vi.advanceTimersByTimeAsync(500); // x failed and is due again at 1 s
    await outbox.add("post", "y");
    scheduler.kick(); // replaces x's timer; x is still in backoff when this pass looks
    await vi.advanceTimersByTimeAsync(MIN);
    scheduler.stop();
    expect(sent).toEqual(["y", "x"]);
  });

  it("is taken over by the scheduler when a dead sender's claim goes stale during the pass", async () => {
    const store = new MemoryStore<string>();
    const dead = new Outbox<string>({ store, send: never, policy: { claimRenewMs: 0, attemptTimeoutMs: 1e9 } });
    await dead.add("post", "x");
    void dead.flush();
    await vi.advanceTimersByTimeAsync(2 * MIN - 1000);
    const sent: string[] = [];
    const outbox = new Outbox<string>({
      store,
      send: async (item) => {
        if (item.payload === "y") await sleep(3000);
        sent.push(item.payload);
        return { type: "sent" };
      },
    });
    await outbox.add("post", "y");
    const scheduler = createFlushScheduler({ flush: () => outbox.flush() });
    scheduler.kick();
    await vi.advanceTimersByTimeAsync(MIN);
    scheduler.stop();
    expect(sent).toEqual(["y", "x"]);
  });
});

describe("what the person sees", () => {
  it("an item waiting with more attempts than this sender allows is stuck, and Try again works", async () => {
    const store = new MemoryStore<string>();
    const before = new Outbox<string>({ store, send: async () => classifyResponse(503), policy: { maxAttempts: 10 } });
    const { key } = await before.add("post", "x");
    for (let i = 0; i < 5; i += 1) {
      await before.flush();
      vi.setSystemTime(Date.now() + 10 * MIN);
    }
    const updated = new Outbox<string>({ store, send: async () => ({ type: "sent" }) });
    expect((await updated.sendNow()).sent).toBe(0);
    expect((await updated.list())[0]?.status).toBe("stuck");
    expect((await updated.retry(key)).ok).toBe(true);
    expect((await updated.flush()).sent).toBe(1);
  });

  it("a sender that dies on the last attempt leaves no reason, not the one from an earlier attempt", async () => {
    let calls = 0;
    const outbox = new Outbox<string>({
      store: new MemoryStore(),
      policy: { claimRenewMs: 0, attemptTimeoutMs: 1e9 },
      send: async () => ((calls += 1) < 5 ? classifyResponse(503) : never()),
    });
    await outbox.add("post", "x");
    for (let i = 0; i < 4; i += 1) {
      await outbox.flush();
      vi.setSystemTime(Date.now() + 10 * MIN);
    }
    expect((await outbox.list())[0]?.item.lastAttempt).toBe("server_busy");
    void outbox.flush();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    const [entry] = await outbox.list();
    expect(calls).toBe(5);
    expect(entry?.status).toBe("stuck");
    expect(entry?.item.lastAttempt).toBeUndefined();
  });
});

describe("someone else signs in during a flush", () => {
  it("send() that compares item.owner sends nothing as the second person, and the item keeps its key", async () => {
    let signedIn = "ann";
    const posts: { as: string; text: string; key: string | undefined }[] = [];
    const outbox = new Outbox<string>({
      store: new MemoryStore(),
      send: async (item, { headers }) => {
        if (item.owner !== signedIn) throw new Error("signed in as someone else");
        posts.push({ as: signedIn, text: item.payload, key: headers["Idempotency-Key"] });
        if (item.payload === "first") signedIn = "ben"; // while this request is on the wire
        return { type: "sent" };
      },
    });
    await outbox.add("post", "first", { owner: "ann", writtenAt: T0 - 1000 });
    const second = await outbox.add("post", "second", { owner: "ann" });
    await outbox.flush("ann");
    expect(posts.map((p) => p.text)).toEqual(["first"]);
    signedIn = "ann";
    vi.setSystemTime(T0 + MIN);
    await outbox.flush("ann");
    expect(posts[1]).toEqual({ as: "ann", text: "second", key: second.key });
  });
});
