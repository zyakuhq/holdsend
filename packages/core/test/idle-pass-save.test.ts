// Decision 0033: a flush pass that sent nothing does not save the queue.
import { describe, expect, it } from "vitest";
import { MemoryStore, Outbox, classifyResponse, type OutboxItem } from "../src/index.js";

type Payload = { text: string };

class CountingStore extends MemoryStore<Payload> {
  updates = 0;
  override update<T>(fn: (items: OutboxItem<Payload>[]) => T): Promise<T> {
    this.updates += 1;
    return super.update(fn);
  }
}

function setup(answer: () => number, online: () => boolean = () => true) {
  const t = Date.parse("2026-12-14T12:00:00.000Z");
  const store = new CountingStore();
  const outbox = new Outbox<Payload>({
    store,
    send: async () => classifyResponse(answer()),
    now: () => t,
    isOnline: online,
    policy: { claimRenewMs: 0 },
  });
  return { store, outbox };
}

describe("a pass that sends nothing (decision 0033)", () => {
  it("does not save when every item is waiting on its backoff", async () => {
    const { store, outbox } = setup(() => 503);
    await outbox.add("post.create", { text: "a" });
    await outbox.flush();
    const before = store.updates;
    const report = await outbox.flush();
    expect(store.updates).toBe(before);
    // 503 is a "retry": the first retry delay (1 s), computed from the read copy.
    expect(report.nextCheckInMs).toBe(1_000);
    expect(await outbox.list()).toHaveLength(1);
  });

  it("wakes for another sender's live claim without saving", async () => {
    const { store, outbox } = setup(() => 201);
    await outbox.add("post.create", { text: "a" });
    await store.update((items) => {
      for (const i of items) {
        i.state = "sending";
        i.claimedAt = Date.parse("2026-12-14T12:00:00.000Z");
        i.claimToken = "another-tab";
      }
    });
    const before = store.updates;
    const report = await outbox.flush();
    expect(store.updates).toBe(before);
    // Default staleClaimMs is two minutes; the claim is looked at again just after.
    expect(report.nextCheckInMs).toBe(120_000 + 1);
  });

  it("does not save when offline mid-flush, and still reports deferredOffline", async () => {
    let online = true;
    const { store, outbox } = setup(() => 201, () => online);
    await outbox.add("post.create", { text: "a" });
    online = false;
    const before = store.updates;
    const report = await outbox.flush();
    expect(report.deferredOffline).toBe(true);
    expect(report.nextCheckInMs).toBeUndefined();
    expect(store.updates).toBe(before);
  });

  it("reports deferredOffline on the saving path too (offline after a send)", async () => {
    let online = true;
    const { store, outbox } = setup(() => {
      online = false;
      return 201;
    }, () => online);
    await outbox.add("post.create", { text: "a" });
    await outbox.add("post.create", { text: "b" });
    const report = await outbox.flush();
    expect(report.sent).toBe(1);
    expect(report.deferredOffline).toBe(true);
    const left = await store.read();
    expect(left).toHaveLength(1);
    expect(left[0]!.state).not.toBe("sent");
  });

  it("does not save an empty queue", async () => {
    const { store, outbox } = setup(() => 201);
    const report = await outbox.flush();
    expect(store.updates).toBe(0);
    expect(report.nextCheckInMs).toBeUndefined();
  });

  it("still prunes a sent item, including one another sender marked sent", async () => {
    const { store, outbox } = setup(() => 201);
    await outbox.add("post.create", { text: "a" });
    await outbox.flush();
    expect(await store.read()).toHaveLength(0);

    // Another sender (a second tab) settled an item as sent and stopped
    // before its own pass ended: the next pass here removes it.
    await outbox.add("post.create", { text: "b" });
    await store.update((items) => {
      for (const i of items) i.state = "sent";
    });
    const before = store.updates;
    await outbox.flush();
    expect(store.updates).toBe(before + 1);
    expect(await store.read()).toHaveLength(0);
  });
});
