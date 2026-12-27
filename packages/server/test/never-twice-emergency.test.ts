// Random histories of emergency messages, a gap the final audit named (docs/audits/2026-12-26-final-audit.md).
// Two people on one phone write, tap again, press Send, Send all, Try again, Discard and hand off to
// SMS, while two pages and a service worker's plain Outbox send from the same queue over a bad
// network, with failing saves, kills and a clock that moves. The rules checked are the ones in
// docs/emergency.md, worked out here from the stored rows and not with the library's own helpers.
// Time is virtual. HOLDSEND_RUNS sets the number of histories; HOLDSEND_SEED replays one.
import { createHash } from "node:crypto";
import fc from "fast-check";
import { afterAll, expect, it, vi } from "vitest";
import { ERROR_KEY_CONFLICT, Outbox, classifyResponse, type OutboxItem, type RetryResult, type SendContext, type Store } from "@holdsend/core";
import { EMERGENCY_KIND, EmergencyOutbox, type EmergencyMessage } from "@holdsend/core/emergency";
import { KeyValueStore } from "@holdsend/react-native";
import { MemoryIdempotencyStore, handleIdempotent, type MemoryTx } from "../src/index.js";

type Item = OutboxItem<EmergencyMessage>;
const S = 1000, MIN = 60 * S, H = 60 * MIN, DAY = 24 * H;
/** The library's defaults, written out: a change to one of them should fail here. */
const STALE = 2 * MIN, WINDOW = 10 * MIN, ASK = DAY;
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

/** The same words typed different ways, by the number of the message they are. */
const WORDS = [
  ["help at the school", "Help at the school", "  help  at the\nschool "],
  ["water rising", "WATER RISING"],
  ["caf\u00e9 roof", "cafe\u0301 roof"],
  ["we are safe"],
] as const;
const meaning = (text: string) => WORDS.findIndex((ways) => ways.some((w) => w.trim() === text));

async function history(seed: number): Promise<void> {
  const r = rng(seed);
  vi.clearAllTimers();
  vi.setSystemTime(Date.parse("2026-12-01T00:00:00Z"));
  let skew = 0;
  let calm = false;
  const now = () => Date.now() + skew;
  const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
  const settleAll = () => vi.advanceTimersByTimeAsync(0);
  // A failed expectation inside send() would be taken for a lost answer, so they are kept here.
  const wrong: string[] = [];

  // server
  const idem = new MemoryIdempotencyStore({ now: Date.now });
  const created: { key: string; owner: string }[] = [];
  const serve = async (item: Item, headers: Record<string, string>) => {
    let row: { key: string; owner: string } | undefined;
    const a = await handleIdempotent<MemoryTx>({
      store: idem, owner: item.owner!, operation: "emergency", headers, content: item.payload, now: Date.now, waitMs: 0, requireKey: true,
      create: async (_tx, ctx) => {
        if (!calm && r.chance(0.15)) await sleep(r.pick([5 * S, 7 * MIN, 45 * MIN]));
        if (!calm && r.chance(0.05)) throw new Error("db");
        row = { key: ctx.key!, owner: item.owner! };
        return { status: 201, body: { ok: true } };
      },
    }).catch(() => ({ status: 500, body: {}, outcome: "error" as const }));
    if (a.outcome === "created" && row) created.push(row);
    return a;
  };
  const copies = (key: string) => created.filter((c) => c.key === key).length;

  // disk
  const disk = new Map<string, string>();
  const failRate = r.pick([0, 0, 0.1]);
  const store: Store<EmergencyMessage> = new KeyValueStore<EmergencyMessage>({
    getItem: async (k) => disk.get(k) ?? null,
    setItem: async (k, v) => {
      const fails = !calm && r.chance(failRate);
      if (fails && r.chance(0.5)) return hit("save failed, not kept"), Promise.reject(new Error("disk"));
      disk.set(k, v);
      if (fails) return hit("save failed, but kept"), Promise.reject(new Error("disk after save"));
    },
    removeItem: async (k) => void disk.delete(k),
  });
  const peek = () => JSON.parse(disk.get("holdsend:outbox") ?? "[]") as Item[];

  // What people did, by key.
  const kept = new Set<string>(); // the app was told it is kept
  const held = new Set<string>(); // must not go before a person says so
  const said = new Set<string>(); // a person pressed Send
  const removed = new Set<string>(); // a person took it out of the queue
  const never = new Set<string>(); // and was told it never left the phone

  // senders: two pages, and a service worker with a plain Outbox that knows nothing of emergencies
  const autoSend = r.pick(["first", "first", "all", "none"] as const);
  let flushingFor: Record<string, string | undefined> = {};
  const lives: Record<string, number> = {};
  const makeSend = (name: string, dead: () => boolean) => async (item: Item, { headers }: SendContext) => {
    const age = now() - item.writtenAt;
    const who = flushingFor[name];
    if (who !== undefined && who !== item.owner) wrong.push(`${name} sent a message of ${item.owner} for ${who}`);
    if (!said.has(item.key)) {
      if (held.has(item.key)) wrong.push("a held message went without a yes");
      if (age > ASK) wrong.push("a message over a day old went without a yes");
      if (age < -STALE) wrong.push("a message from a clock ahead went without a yes");
    }
    if (never.has(item.key)) wrong.push("sent after it was cancelled");
    hit(`${name} sends`);
    if (!calm) {
      if (r.chance(0.2)) throw new Error("lost request");
      if (r.chance(0.12)) return classifyResponse(r.pick([500, 429, 400, 422]));
      if (r.chance(0.04)) return classifyResponse(409, ERROR_KEY_CONFLICT);
      await sleep(r.pick([0, 100, 4 * S, 50 * S, 4 * MIN]));
    }
    const a = await serve(item, headers);
    if (!calm) {
      await sleep(r.pick([0, 0, 100, 20 * S]));
      if (r.chance(0.25)) throw new Error("lost answer");
    }
    if (dead()) hit("answer for a dead sender");
    return classifyResponse(a.status, (a.body as { code?: string } | null)?.code);
  };
  const mortal = () => {
    const life = { dead: false };
    const forever = new Promise<never>(() => undefined);
    const own: Store<EmergencyMessage> = {
      read: async () => (life.dead ? forever : store.read().then((v) => (life.dead ? forever : v))),
      update: async (fn) => (life.dead ? forever : store.update(fn).then((v) => (life.dead ? forever : v))),
      isDurable: async () => true,
    };
    return { life, own };
  };
  const policy = () => ({ claimRenewMs: 0, attemptTimeoutMs: r.pick([30 * S, 3 * MIN]), giveUpAfterMs: calm ? 1000 * DAY : r.pick([MIN, 10 * MIN, DAY]) });
  const makePage = (name: string) => {
    const { life, own } = mortal();
    return { name, life, app: new EmergencyOutbox({ store: own, autoSend, policy: policy(), now, send: makeSend(name, () => life.dead) }) };
  };
  const makeWorker = () => {
    const { life, own } = mortal();
    return { life, outbox: new Outbox<EmergencyMessage>({ store: own, policy: policy(), now, send: makeSend("worker", () => life.dead) }) };
  };
  const pages = [makePage("page 0"), makePage("page 1")];
  let worker = makeWorker();
  const flush = (name: string, outbox: Pick<Outbox<EmergencyMessage>, "flush">, owner: string) => {
    // One owner at a time for each sender, so a send can be matched to the flush that asked for it.
    if (flushingFor[name] !== undefined) return;
    flushingFor[name] = owner;
    const life = lives[name];
    void outbox.flush(owner).then((x) => x.sent > 0 && hit("sent"), () => hit("flush rejected")).then(() => { if (lives[name] === life) flushingFor[name] = undefined; });
  };

  // docs/emergency.md, over the rows as they are on the disk
  const isRefused = (i: Item) => i.state === "stuck" && (i.stuckReason === "refused" || i.stuckReason === "key_conflict");
  const beingSent = (i: Item) => i.state === "sending" && Math.abs(now() - i.claimedAt!) <= STALE;
  const onlyOld = (i: Item) => !i.held && i.approvedAt === undefined && !beingSent(i) && (now() - i.writtenAt > ASK || i.writtenAt - now() > STALE);
  const waitingOf = (owner: string) => peek().filter((i) => i.owner === owner && i.state !== "sent" && !isRefused(i));
  const matches = (i: Item, text: string, writtenAt: number) =>
    meaning(i.payload.text) === meaning(text.trim()) && (Math.abs(i.writtenAt - writtenAt) <= WINDOW || i.writtenAt - now() > STALE);

  const write = async (app: EmergencyOutbox, owner: string, text: string, writtenAt: number) => {
    const before = waitingOf(owner);
    const all = new Set(peek().map((i) => i.key));
    const twins = before.filter((i) => matches(i, text, writtenAt));
    const mustHold = autoSend === "none" || (autoSend === "first" && before.some((i) => !onlyOld(i)));
    let result;
    try {
      result = await app.write(text, { owner, writtenAt });
    } catch {
      hit("write rejected");
      // Told it is not kept, but the disk may have it: it follows the same rules.
      for (const i of peek()) if (!all.has(i.key) && mustHold) held.add(i.key);
      return;
    }
    expect(result.duplicate, `"${text}" is the same message as ${JSON.stringify(twins)}`).toBe(twins.length > 0);
    if (result.duplicate) {
      hit("same message");
      expect(twins.map((i) => i.key)).toContain(result.item.key);
      expect(peek().filter((i) => !all.has(i.key)), "a repeated tap queued nothing").toEqual([]);
      if (result.item.state === "stuck") hit("same as a stuck message");
      return;
    }
    kept.add(result.item.key);
    if (mustHold) held.add(result.item.key);
    expect(result.held, "held").toBe(mustHold);
    if (mustHold) hit("held");
  };

  const check = (when: string) => {
    expect(wrong, when).toEqual([]);
    const queue = new Map(peek().map((i) => [i.key, i]));
    for (const { key } of created) expect(copies(key), `${when}: ${key} once`).toBe(1);
    for (const key of never) expect(copies(key), `${when}: cancelled ${key}`).toBe(0);
    for (const key of kept) {
      if (!queue.has(key) && !removed.has(key)) expect(copies(key), `${when}: ${key} left the queue but is not on the server`).toBe(1);
      if (queue.get(key)?.state === "sent") expect(copies(key), `${when}: ${key} says sent`).toBe(1);
    }
  };

  /** A new key after a yes is a new message on the server; the old one was refused and is gone. */
  const follow = (key: string, result: RetryResult) => {
    if (!result.ok || !result.newKey) return;
    hit("new key after a yes");
    removed.add(key);
    kept.add(result.key);
    if (said.has(key)) said.add(result.key);
    if (held.has(key)) held.add(result.key);
  };

  for (let step = 0; step < 45; step += 1) {
    const page = r.pick(pages);
    const { app } = page;
    const owner = r.pick(["asha", "ben"]);
    const what = r.next();
    await settleAll();
    if (what < 0.3) {
      // A stuck message is what a frightened person types again; by chance alone that is rare.
      const stuck = peek().filter((i) => i.state === "stuck" && i.owner === owner);
      if (stuck.length > 0 && r.chance(0.5)) {
        const { payload, writtenAt } = r.pick(stuck);
        await write(app, owner, r.pick(WORDS[meaning(payload.text)]!), Math.min(now(), writtenAt + r.pick([0, 9 * MIN, 11 * MIN])));
      } else await write(app, owner, r.pick(r.pick(WORDS)), now() - r.pick([0, 0, 0, 5 * MIN, 9 * MIN, 11 * MIN, 25 * H]));
    } else if (what < 0.5) flush(page.name, app.outbox, owner);
    else if (what < 0.6) flush("worker", worker.outbox, owner);
    else if (what < 0.65) await app.outbox.reconnected(owner).catch(() => undefined);
    else if (what < 0.72) {
      const before = peek();
      // Counted before the save, since a rejected save may still be on the disk.
      const conflict = new Set(before.filter((i) => i.stuckReason === "key_conflict").map((i) => i.key));
      const mine = before.filter((i) => i.owner === owner && !conflict.has(i.key));
      const already = new Set(before.filter((i) => i.approvedAt !== undefined).map((i) => i.key));
      for (const i of mine) if (i.held || onlyOld(i)) said.add(i.key);
      const keys = await app.sendAll(owner).catch(() => null);
      for (const i of peek()) {
        if (i.approvedAt !== undefined && !already.has(i.key)) expect(mine.map((m) => m.key), "Send all is for one person, and never for a refused key").toContain(i.key);
      }
      if (keys) {
        if (keys.length > 1) hit("send all, several");
        const at = keys.map((k) => before.find((i) => i.key === k)!.writtenAt);
        expect(at, "oldest first").toEqual([...at].sort((a, b) => a - b));
        for (const i of mine) if ((i.held || onlyOld(i)) && i.state !== "sent" && !beingSent(i) && !already.has(i.key)) expect(keys, "Send all left one out").toContain(i.key);
      }
    } else if (what < 0.92) {
      const stuck = peek().filter((i) => i.state === "stuck");
      const item = stuck.length > 0 && r.chance(0.4) ? r.pick(stuck) : r.pick([undefined, ...peek().filter((i) => i.state !== "sent")]);
      if (item) {
        const key = item.key;
        const button = r.pick(["send", "send", "retry", "discard", "sms", "sms"] as const);
        if (button === "send" || button === "retry") {
          const allowNewKey = r.chance(0.5);
          if (button === "send" && (item.held || onlyOld(item))) said.add(key);
          const queueBefore = new Set(peek().map((i) => i.key));
          const result = button === "send" ? await app.send(key, { allowNewKey }).catch(() => null) : await app.outbox.retry(key, { allowNewKey }).catch(() => null);
          if (result) {
            if (result.ok) hit(`${button} ok`);
            if (result.ok && result.newKey && !allowNewKey) wrong.push("a new key without a yes");
            follow(key, result);
          } else {
            // Rejected, but perhaps on the disk with its new key.
            const fresh = peek().find((i) => !queueBefore.has(i.key));
            if (fresh) follow(key, { ok: true, key: fresh.key, newKey: true });
          }
        } else if (button === "discard") {
          const result = await app.outbox.discard(key).catch(() => null);
          if (!peek().some((i) => i.key === key)) removed.add(key);
          if (result === "discarded") never.add(key);
        } else {
          const result = await app.outbox.cancel(key).catch(() => null);
          if (!peek().some((i) => i.key === key)) removed.add(key);
          hit(`sms ${result}`);
          if (result === "cancelled") {
            never.add(key);
            // The messaging app was closed: "Put it back in the queue", with its real written time.
            if (r.chance(0.5) && item.writtenAt <= now()) await write(app, item.owner!, item.payload.text, item.writtenAt);
          }
        }
      }
    } else if (what < 0.96) {
      hit("killed");
      const index = r.pick([0, 1, 2]);
      const name = index === 2 ? "worker" : `page ${index}`;
      // The dead one's flush never ends; its successor starts with a clean slate.
      flushingFor[name] = undefined;
      lives[name] = (lives[name] ?? 0) + 1;
      if (index === 2) { worker.life.dead = true; worker = makeWorker(); }
      else { pages[index]!.life.dead = true; pages[index] = makePage(name); }
    } else {
      hit("clock changed");
      skew += r.pick([-H, -3 * MIN, 3 * MIN, H]);
    }
    await vi.advanceTimersByTimeAsync(r.pick([0, 0, 1, 500, 3 * S, 31 * S, 2 * MIN, 6 * MIN, 40 * MIN, 13 * H]));
    check(`step ${step}`);
  }

  // calm: the network and disk work, and each person answers for every message of theirs
  calm = true;
  await vi.advanceTimersByTimeAsync(2 * H);
  for (const p of pages) p.life.dead = true;
  worker.life.dead = true;
  skew = 0;
  flushingFor = {};
  for (const name of ["page 0", "page 1", "worker"]) lives[name] = (lives[name] ?? 0) + 1;
  const last = makePage("last");
  for (let round = 0; round < 8; round += 1) {
    for (const { item, status } of await last.app.outbox.list()) {
      if (status === "needs_confirmation") said.add(item.key);
      if (status === "needs_confirmation") follow(item.key, await last.app.send(item.key, { allowNewKey: true }));
      else if (status === "stuck") follow(item.key, await last.app.outbox.retry(item.key, { allowNewKey: true }));
    }
    const flushed = last.app.outbox.flush();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await flushed;
  }
  check("end");
  expect(await last.app.outbox.list(), "every message got out").toEqual([]);
  expect(peek().filter((i) => i.kind !== EMERGENCY_KIND)).toEqual([]);
}

it("emergency messages go once, only when they may, and none is lost", async () => {
  vi.useFakeTimers();
  // The real digest finishes in real time, while virtual time could jump past an attempt's timeout.
  const digest = vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementation(async (_name, data) => {
    const hash = createHash("sha256").update(new Uint8Array(data as ArrayBuffer)).digest();
    return new Uint8Array(hash).buffer;
  });
  const bad: unknown[] = [];
  const onRejection = (e: unknown) => bad.push(e);
  process.on("unhandledRejection", onRejection);
  try {
    if (process.env.HOLDSEND_SEED) return await history(Number(process.env.HOLDSEND_SEED));
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 2 ** 31 }), history), { numRuns: RUNS, endOnFailure: true });
    expect(bad).toEqual([]);
  } finally {
    process.off("unhandledRejection", onRejection);
    digest.mockRestore();
    vi.useRealTimers();
  }
}, Math.max(120_000, RUNS * 100));

// The histories must reach the cases this file exists for, or passing says nothing.
afterAll(() => {
  if (process.env.HOLDSEND_SHOW_STATS) console.log(stats);
  if (process.env.HOLDSEND_SEED || RUNS < 100) return;
  for (const k of ["save failed, not kept", "save failed, but kept", "killed", "clock changed", "sent", "worker sends", "same message", "same as a stuck message", "held", "send ok", "retry ok", "send all, several", "sms cancelled", "sms in_flight", "new key after a yes"]) {
    expect(stats[k] ?? 0, k).toBeGreaterThan(0);
  }
});
