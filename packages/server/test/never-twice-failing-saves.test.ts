// Written by a reviewer for the final audit (docs/audits/2026-12-26-final-audit.md).
// What never-twice-never-lost.test.ts leaves out: saves that fail (before
// or after they reached the disk), claim renewal on real timers, senders with different policies,
// key conflicts (two app versions build different bodies), clock changes, kills, late requests.
// Time is virtual. HOLDSEND_RUNS sets the number of histories; HOLDSEND_SEED replays one.
import fc from "fast-check";
import { afterAll, expect, it, vi } from "vitest";
import { Outbox, classifyResponse, needsConfirmation, type OutboxItem, type PolicyOptions, type Store } from "@holdsend/core";
import { KeyValueStore } from "@holdsend/react-native";
import { MemoryIdempotencyStore, handleIdempotent, type MemoryTx } from "../src/index.js";

type P = { text: string };
const S = 1000, MIN = 60 * S, H = 60 * MIN, DAY = 24 * H;
const RUNS = Number(process.env.HOLDSEND_RUNS ?? 300);
const stats: Record<string, number> = {};
const hit = (k: string) => (stats[k] = (stats[k] ?? 0) + 1);

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, chance: (p: number) => next() < p, pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

async function history(seed: number): Promise<void> {
  const r = rng(seed);
  const start = Date.parse("2026-12-01T00:00:00Z");
  vi.clearAllTimers();
  vi.setSystemTime(start);
  let skew = 0;
  const deviceNow = () => Date.now() + skew;
  const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
  let calm = false;

  // server
  const idem = new MemoryIdempotencyStore({ now: Date.now });
  const created: { key: string; id: string }[] = [];
  const bodyOf = (item: OutboxItem<P>, version: number) => (version === 2 ? { text: item.payload.text, v: 2 } : { text: item.payload.text });
  const serve = async (headers: Record<string, string>, body: { text: string }) => {
    const mine: { key: string; id: string }[] = [];
    const slow = !calm && r.chance(0.15) ? r.pick([5 * S, 3 * MIN, 7 * MIN]) : 0;
    const a = await handleIdempotent<MemoryTx>({
      store: idem, owner: "a", operation: "op", headers, content: body, now: Date.now, waitMs: 0,
      create: async (_tx, ctx) => {
        if (slow) await sleep(slow);
        if (!calm && r.chance(0.05)) throw new Error("db");
        mine[0] = { key: ctx.key!, id: body.text };
        return { status: 201, body: { ok: true } };
      },
    }).catch(() => ({ status: 500, body: {}, outcome: "error" as const }));
    if (a.outcome === "created" && mine[0]) created.push(mine[0]);
    return a;
  };

  // disk: a real KeyValueStore over a backend that fails, sometimes after saving
  const disk = new Map<string, string>();
  const failRate = r.pick([0, 0, 0.05, 0.2]);
  const backend = {
    getItem: async (k: string) => {
      if (!calm && r.chance(failRate / 4)) throw new Error("read failed");
      return disk.get(k) ?? null;
    },
    setItem: async (k: string, v: string) => {
      const fails = !calm && r.chance(failRate);
      if (fails && r.chance(0.5)) return hit("save failed, not kept"), Promise.reject(new Error("disk"));
      disk.set(k, v);
      if (fails) return hit("save failed, but kept"), Promise.reject(new Error("disk after save"));
    },
    removeItem: async (k: string) => void disk.delete(k),
  };
  let shared = new KeyValueStore<P>(backend, { maxBytes: r.pick([Infinity, Infinity, 2500]) });
  const peek = () => JSON.parse(disk.get("holdsend:outbox") ?? "[]") as OutboxItem<P>[];

  // senders, each its own policy and app version
  interface Sender { outbox: Outbox<P>; dead: boolean }
  const makeSender = (index: number): Sender => {
    const staleClaimMs = r.pick([5 * S, 30 * S, 2 * MIN, 10 * MIN]);
    const policy: PolicyOptions = calm ? { claimRenewMs: 0, giveUpAfterMs: 1000 * DAY } : {
      staleClaimMs,
      claimRenewMs: r.pick([0, Math.floor(staleClaimMs / 4), Math.floor(staleClaimMs * 0.9)]),
      maxAttempts: r.pick([1, 2, 5]),
      attemptTimeoutMs: r.pick([3 * S, 40 * S, 2 * MIN, 8 * MIN]),
      confirmAfterMs: r.pick([MIN, H, 30 * DAY]),
      giveUpAfterMs: r.pick([MIN, H, DAY]),
      retryDelaysMs: r.pick([[0], [S, 5 * S], [S, 5 * S, 30 * S, 5 * MIN]]),
    };
    const version = calm ? 1 : index === 2 && r.chance(0.5) ? 2 : 1;
    const me: Sender = { dead: false, outbox: null as unknown as Outbox<P> };
    const never = new Promise<never>(() => undefined);
    const store: Store<P> = {
      read: async () => (me.dead ? never : shared.read().then((v) => (me.dead ? never : v))),
      update: async (fn) => (me.dead ? never : shared.update(fn).then((v) => (me.dead ? never : v))),
      isDurable: async () => true,
    };
    me.outbox = new Outbox<P>({
      store, policy, now: deviceNow,
      send: async (item, { headers }) => {
        hit("sends");
        // Old items ask first, by this sender's own rule, on the copy it was given.
        if (needsConfirmation({ ...item, state: "waiting" }, deviceNow(), me.outbox.policy)) throw Object.assign(new Error("SENT WITHOUT ASKING"), hit("BAD asked"));
        if (!item.touched || peek().find((i) => i.key === item.key)?.touched === false) hit("BAD untouched on the wire");
        const body = bodyOf(item, version);
        if (!calm) {
          if (r.chance(0.15)) throw new Error("lost request");
          if (r.chance(0.05)) return classifyResponse(r.pick([500, 429, 401, 400]));
          await sleep(r.pick([0, 100, 4 * S, 50 * S, 4 * MIN, 12 * MIN]));
        }
        const a = await serve(headers, body);
        if (!calm) {
          await sleep(r.pick([0, 0, 100, 20 * S, 3 * MIN]));
          if (r.chance(0.2)) throw new Error("lost answer");
        }
        return classifyResponse(a.status, (a.body as { code?: string } | null)?.code);
      },
    });
    return me;
  };
  const senders = [0, 1, 2].map(makeSender);

  // what people did, by item id (the payload text), since a key may change after a yes
  const written = new Set<string>(), zero = new Set<string>(), atMostOne = new Set<string>();
  const yes = new Map<string, number>();
  const pending: Promise<unknown>[] = [];
  const copies = (id: string) => created.filter((c) => c.id === id).length;
  const check = (when: string) => {
    const kept = new Map(peek().map((i) => [i.payload.text, i]));
    for (const id of written) {
      expect(copies(id), `${when}: ${id} at most once`).toBeLessThanOrEqual(1 + (yes.get(id) ?? 0));
      if (zero.has(id)) expect(copies(id), `${when}: cancelled ${id}`).toBe(0);
      else if (!atMostOne.has(id) && !kept.has(id)) expect(copies(id), `${when}: ${id} left the queue but is not on the server`).toBeGreaterThan(0);
      const item = kept.get(id);
      if (item?.state === "sent") expect(copies(id), `${when}: ${id} says sent`).toBeGreaterThan(0);
    }
  };

  let n = 0;
  for (let step = 0; step < 45; step += 1) {
    const s = r.pick(senders);
    const what = r.next();
    if (what < 0.22) {
      const id = `item-${(n += 1)}`;
      const age = r.pick([0, 0, 0, 2 * MIN, 2 * H, -10 * MIN]);
      const job = s.outbox.add("k", { text: id }, { owner: "a", writtenAt: deviceNow() - age, ...(r.chance(0.2) && { askAfterMs: MIN }), ...(r.chance(0.15) && { key: `live-key-${id}` }) });
      pending.push(job.then(() => void written.add(id), () => {
        // The app was told it is not kept; if the disk has it after all, it must still go at most once.
        if (peek().some((i) => i.payload.text === id)) {
          written.add(id);
          atMostOne.add(id);
        }
      }));
    } else if (what < 0.55) pending.push(s.outbox.flush(r.chance(0.5) ? "a" : undefined).then((x) => x.sent && hit("sent"), () => hit("flush rejected")));
    else if (what < 0.6) pending.push(s.outbox.sendNow("a").catch(() => undefined));
    else if (what < 0.63) pending.push(s.outbox.reconnected("a").catch(() => undefined));
    else if (what < 0.67) { s.dead = true; senders[senders.indexOf(s)] = makeSender(senders.indexOf(s)); hit("killed"); }
    else if (what < 0.7) { skew += r.pick([-H, -3 * MIN, 3 * MIN, H]); hit("clock changed"); }
    else if (what < 0.86) {
      // A refused key is what a person is most likely to look at; without this a yes to a new key is rare.
      const refused = peek().filter((i) => i.stuckReason === "key_conflict");
      const item = refused.length > 0 && r.chance(0.4) ? r.pick(refused) : r.pick([undefined, ...peek().filter((i) => i.state !== "sent")]);
      if (item) {
        const id = item.payload.text;
        const button = r.pick(["cancel", "discard", "retry", "approve", "retry", "approve"] as const);
        if (button === "cancel" || button === "discard") {
          const touchedBefore = item.touched;
          pending.push(s.outbox[button](item.key).then((res) => {
            hit(`${button}:${res}`);
            if (res === "cancelled" || res === "discarded") {
              zero.add(id);
              atMostOne.add(id);
            }
            if (res === "discarded_may_exist") atMostOne.add(id);
            if (touchedBefore) expect(["cancelled", "discarded"]).not.toContain(res);
          }, () => {
            // Told it failed, but the disk may have it removed: at most once.
            if (!peek().some((i) => i.payload.text === id)) atMostOne.add(id);
          }));
        } else {
          const allowNewKey = r.chance(0.3);
          // Counted before the save, since a rejected save may still be on the disk.
          const conflicted = item.stuckReason === "key_conflict";
          if (allowNewKey && conflicted) yes.set(id, (yes.get(id) ?? 0) + 1);
          pending.push(s.outbox[button](item.key, { allowNewKey }).then((res) => {
            if (res.ok) {
              hit(`${button} ok${res.newKey ? " new key" : ""}`);
              expect(res.newKey, "a new key only with a yes").toBe(res.newKey && allowNewKey);
              if (res.newKey) hit("new key after a yes");
              if (res.newKey && !conflicted) yes.set(id, (yes.get(id) ?? 0) + 1);
              if (!res.newKey) expect(res.key).toBe(item.key);
            } else hit(`${button} ${res.reason}`);
          }, (e: Error) => { if (e.name === "AssertionError") throw e; }));
        }
      }
    }
    await vi.advanceTimersByTimeAsync(r.pick([0, 0, 1, 500, 3 * S, 31 * S, 2 * MIN, 6 * MIN, 40 * MIN]));
    check(`step ${step}`);
  }

  // calm: everything in flight ends, disk and network work, a person answers every question
  calm = true;
  await vi.advanceTimersByTimeAsync(2 * H);
  for (const s of senders) s.dead = true;
  skew = 0;
  // Past the ceiling a refusal cannot be recorded (documented), so the calm end has room again.
  shared = new KeyValueStore<P>(backend, { maxBytes: Infinity });
  const last = makeSender(0).outbox;
  const log: string[] = [];
  for (let round = 0; round < 12; round += 1) {
    for (const e of await last.list()) {
      if (e.status === "needs_confirmation") await last.approve(e.item.key).catch(() => undefined);
      else if (e.status === "stuck") await last.retry(e.item.key).catch(() => undefined);
    }
    const f = last.flush().then((x) => log.push(JSON.stringify(x)), (e) => log.push(String(e)));
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await f;
  }
  await Promise.race([Promise.all(pending), vi.advanceTimersByTimeAsync(1)]);
  check("end");
  for (const e of await last.list()) {
    // Only a refused key may be left. The server usually has that item, but not always: a conflict
    // with a request that was still running and then failed leaves none (protocol.md, rule 6).
    if (!copies(e.item.payload.text)) hit("left as key_conflict, server has none");
    expect(e.item.stuckReason, `left: ${JSON.stringify(e)} ${log.join(" | ")}`).toBe("key_conflict");
    hit("left as key_conflict");
  }
  expect(stats["BAD asked"] ?? 0, "an old item went without asking").toBe(0);
  expect(stats["BAD untouched on the wire"] ?? 0, "sent while the disk says never touched").toBe(0);
}

it("holds with failing saves, renewal, mixed policies and key conflicts", async () => {
  vi.useFakeTimers();
  const bad: unknown[] = [];
  const onRejection = (e: unknown) => bad.push(e);
  process.on("unhandledRejection", onRejection);
  try {
    if (process.env.HOLDSEND_SEED) return await history(Number(process.env.HOLDSEND_SEED));
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 2 ** 31 }), history), { numRuns: RUNS, endOnFailure: true });
    expect(bad).toEqual([]);
  } finally {
    process.off("unhandledRejection", onRejection);
    vi.useRealTimers();
  }
}, Math.max(120_000, RUNS * 100));

// The histories must reach the cases this file exists for, or passing says nothing.
afterAll(() => {
  if (process.env.HOLDSEND_SEED || RUNS < 100) return;
  for (const k of ["save failed, not kept", "save failed, but kept", "killed", "clock changed", "sent"]) expect(stats[k] ?? 0, k).toBeGreaterThan(0);
  // About two in a hundred histories, so only the soak run can count on it.
  if (RUNS >= 3000) expect(stats["new key after a yes"] ?? 0, "new key after a yes").toBeGreaterThan(0);
});
