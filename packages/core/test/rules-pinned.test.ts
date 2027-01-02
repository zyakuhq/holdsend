/**
 * Rules the code kept but no test held it to. Each test here fails on at
 * least one small change to the source that every other test let through
 * (decision 0047).
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY, needsConfirmation, statusOf, type OutboxItem, type Policy } from "../src/index.js";
import { approve, claim, discard, isClaimLive, isSendable, nextWakeMs, pruneSent, renewClaim, retry, settle } from "../src/transitions.js";

const NOW = Date.parse("2026-10-25T12:00:00.000Z");
const KEY = "key-000000001";
const STALE = DEFAULT_POLICY.staleClaimMs;

function item(overrides: Partial<OutboxItem> = {}): OutboxItem {
  return { key: KEY, kind: "post.create", payload: { text: "synthetic note" }, writtenAt: NOW - 1000, state: "waiting", attempts: 0, touched: false, ...overrides };
}

const policy = (overrides: Partial<Policy>): Policy => ({ ...DEFAULT_POLICY, ...overrides });

describe("a claim's last moment", () => {
  it("is live up to and including staleClaimMs on either side, and not a millisecond more", () => {
    const held = item({ state: "sending", claimedAt: NOW, claimToken: "a" });
    expect(isClaimLive(held, NOW + STALE)).toBe(true);
    expect(isClaimLive(held, NOW + STALE + 1)).toBe(false);
    expect(isClaimLive(held, NOW - STALE)).toBe(true);
    expect(isClaimLive(held, NOW - STALE - 1)).toBe(false);
  });

  it("is when nextWakeMs says to look again: not sendable just before, sendable then", () => {
    const held = item({ state: "sending", attempts: 1, touched: true, claimedAt: NOW - 5000, claimToken: "a" });
    const wake = nextWakeMs([held], NOW)!;
    expect(wake).toBe(STALE - 5000 + 1);
    expect(isSendable(held, NOW + wake - 1)).toBe(false);
    expect(isSendable(held, NOW + wake)).toBe(true);
  });
});

describe("renewClaim", () => {
  it("renews for the sender that holds the claim", () => {
    const items = [item()];
    claim(items, KEY, "a", NOW);
    expect(renewClaim(items, KEY, "a", NOW + 500)).toBe(true);
    expect(items[0]!.claimedAt).toBe(NOW + 500);
  });

  it("changes nothing for a sender that lost the claim, an item not being sent, or one that is gone", () => {
    const items = [item()];
    claim(items, KEY, "old", NOW);
    claim(items, KEY, "new", NOW + STALE + 1);
    expect(renewClaim(items, KEY, "old", NOW + STALE + 900)).toBe(false);
    expect(items[0]!.claimedAt).toBe(NOW + STALE + 1);

    const waiting = [item({ claimToken: "a" })];
    expect(renewClaim(waiting, KEY, "a", NOW)).toBe(false);
    expect(waiting[0]!.claimedAt).toBeUndefined();
    expect(renewClaim([], KEY, "a", NOW)).toBe(false);
  });
});

describe("needsConfirmation at its edges", () => {
  it("asks only once the item is older than confirmAfterMs, or written later than the clock can explain", () => {
    expect(needsConfirmation(item({ writtenAt: NOW - DEFAULT_POLICY.confirmAfterMs }), NOW)).toBe(false);
    expect(needsConfirmation(item({ writtenAt: NOW - DEFAULT_POLICY.confirmAfterMs - 1 }), NOW)).toBe(true);
    expect(needsConfirmation(item({ writtenAt: NOW + STALE }), NOW)).toBe(false);
    expect(needsConfirmation(item({ writtenAt: NOW + STALE + 1 }), NOW)).toBe(true);
  });
});

describe("statusOf", () => {
  it("says sent for a sent item and sending for a first live attempt", () => {
    expect(statusOf(item({ state: "sent", attempts: 1, touched: true }), NOW)).toBe("sent");
    // On its last allowed attempt, a live claim is still "sending", not "stuck".
    expect(statusOf(item({ state: "sending", claimedAt: NOW, claimToken: "a", attempts: DEFAULT_POLICY.maxAttempts, touched: true }), NOW)).toBe("sending");
  });
});

describe("settle", () => {
  function claimed(overrides: Partial<OutboxItem> = {}, p: Policy = DEFAULT_POLICY) {
    const items = [item(overrides)];
    expect(claim(items, KEY, "a", NOW, p)).not.toBeNull();
    return items;
  }

  it("leaves nothing of the earlier attempts on a sent item", () => {
    const items = [item({ state: "stuck", touched: true, attempts: 1, stuckReason: "refused", lastError: { message: "no" }, lastAttempt: "refused", claimedAt: NOW, claimToken: "a" })];
    settle(items, KEY, "late", { type: "sent" }, NOW + 1);
    expect(items[0]).toEqual(item({ state: "sent", touched: true, attempts: 1, sentAt: NOW + 1 }));
  });

  it("frees the claim whatever the answer was", () => {
    for (const outcome of [{ type: "busy" }, { type: "retry", noAnswer: true }, { type: "conflict" }, { type: "refused" }] as const) {
      const items = claimed();
      settle(items, KEY, "a", outcome, NOW);
      expect(items[0], outcome.type).not.toHaveProperty("claimedAt");
      expect(items[0], outcome.type).not.toHaveProperty("claimToken");
    }
  });

  it("waits the first retry delay after busy, and does not count the attempt or a failure", () => {
    const items = claimed();
    settle(items, KEY, "a", { type: "busy" }, NOW);
    expect(items[0]).toMatchObject({ state: "waiting", attempts: 0, retryAt: NOW + DEFAULT_POLICY.retryDelaysMs[0]! });
    expect(items[0]).not.toHaveProperty("failures");
    expect(isSendable(items[0]!, NOW + 1)).toBe(false);
    const fourth = claimed({ attempts: 3, touched: true });
    settle(fourth, KEY, "a", { type: "busy" }, NOW);
    expect(fourth[0]!.attempts).toBe(3);
  });

  it("forgets how long the silence lasted once the server answers", () => {
    for (const outcome of [{ type: "busy" }, { type: "retry" }, { type: "refused" }] as const) {
      const items = claimed({ noAnswerSince: NOW - 1000, noAnswerAt: NOW - 1000 });
      settle(items, KEY, "a", outcome, NOW);
      expect(items[0], outcome.type).not.toHaveProperty("noAnswerSince");
      expect(items[0], outcome.type).not.toHaveProperty("noAnswerAt");
    }
  });

  it("does not use up attempts while nothing answers", () => {
    const items = claimed({ attempts: 3, touched: true });
    settle(items, KEY, "a", { type: "retry", noAnswer: true }, NOW);
    expect(items[0]).toMatchObject({ state: "waiting", attempts: 3, failures: 1 });
  });

  it("counts timeouts in a row only, and not other failures", () => {
    const items = claimed();
    settle(items, KEY, "a", { type: "retry", noAnswer: true }, NOW);
    expect(items[0]).not.toHaveProperty("timeouts");
    const timedOut = claimed({ timeouts: 1 });
    settle(timedOut, KEY, "a", { type: "retry", noAnswer: true, timedOut: true }, NOW);
    expect(timedOut[0]!.timeouts).toBe(2);
  });

  it("gives up after more than giveUpAfterMs of silence, not at it", () => {
    const at = claimed({ noAnswerSince: NOW - DEFAULT_POLICY.giveUpAfterMs, noAnswerAt: NOW });
    settle(at, KEY, "a", { type: "retry", noAnswer: true }, NOW);
    expect(at[0]!.state).toBe("waiting");
    const past = claimed({ noAnswerSince: NOW - DEFAULT_POLICY.giveUpAfterMs - 1, noAnswerAt: NOW });
    settle(past, KEY, "a", { type: "retry", noAnswer: true }, NOW);
    expect(past[0]).toMatchObject({ state: "stuck", stuckReason: "unreachable" });
  });

  it("keeps 500 characters of an error message, and an empty one when a sender gave none", () => {
    const items = claimed();
    settle(items, KEY, "a", { type: "refused", error: { message: "x".repeat(600) } }, NOW);
    expect(items[0]!.lastError!.message).toHaveLength(500);
    const none = claimed();
    settle(none, KEY, "a", { type: "refused", error: { code: "bad" } as unknown as { message: string } }, NOW);
    expect(none[0]!.lastError).toEqual({ code: "bad", message: "" });
  });
});

describe("a person's yes starts afresh", () => {
  const LEFTOVERS: Partial<OutboxItem> = {
    attempts: 4,
    touched: true,
    claimedAt: NOW - 1,
    claimToken: "a",
    retryAt: NOW + 30_000,
    failures: 5,
    noAnswerSince: NOW - DEFAULT_POLICY.giveUpAfterMs - 1,
    noAnswerAt: NOW,
    timeouts: 3,
    lastError: { message: "no" },
    lastAttempt: "no_answer",
  };

  it("Try again leaves no trace of the old run, so the item can go at once", () => {
    const items = [item({ ...LEFTOVERS, state: "stuck", stuckReason: "unreachable" })];
    expect(retry(items, KEY, NOW, undefined)).toEqual({ ok: true, key: KEY, newKey: false });
    expect(items[0]).toEqual(item({ touched: true }));
    expect(isSendable(items[0]!, NOW)).toBe(true);
  });

  it("Send does the same and records the yes", () => {
    const writtenAt = NOW - DEFAULT_POLICY.confirmAfterMs - 1;
    const items = [item({ ...LEFTOVERS, writtenAt })];
    expect(approve(items, KEY, NOW, undefined)).toEqual({ ok: true, key: KEY, newKey: false });
    expect(items[0]).toEqual(item({ writtenAt, touched: true, approvedAt: NOW }));
  });

  it("finds nothing to send, retry or discard in an item that was sent or is gone", () => {
    const sent = item({ state: "sent", sentAt: NOW });
    for (const items of [[sent], []]) {
      expect(approve(items, KEY, NOW, undefined)).toEqual({ ok: false, reason: "not_found" });
      expect(retry(items, KEY, NOW, undefined)).toEqual({ ok: false, reason: "not_found" });
      expect(discard(items, KEY, NOW)).toBe("not_found");
    }
    expect(sent.state).toBe("sent");
  });
});

describe("nextWakeMs", () => {
  const later = (ms: number, overrides: Partial<OutboxItem> = {}) => item({ key: `key-later-${ms}`, retryAt: NOW + ms, attempts: 1, touched: true, ...overrides });

  it("gives the soonest moment, in whatever order the items are", () => {
    expect(nextWakeMs([later(3000), later(1000), later(2000)], NOW)).toBe(1000);
    expect(nextWakeMs([later(1000), later(2000)], NOW)).toBe(1000);
  });

  it("is 0 for an item that may go already, also when its backoff was stamped by a clock that was ahead", () => {
    expect(nextWakeMs([item()], NOW)).toBe(0);
    expect(nextWakeMs([later(365 * 24 * 60 * 60 * 1000)], NOW)).toBe(0);
  });

  it("looks only at the items this flush may send", () => {
    expect(nextWakeMs([later(1000, { owner: "person-a" }), later(3000, { owner: "person-b" })], NOW, DEFAULT_POLICY, "person-b")).toBe(3000);
    expect(nextWakeMs([item({ state: "stuck" }), item({ state: "sent" })], NOW)).toBeUndefined();
    expect(nextWakeMs([later(1000, { attempts: 2 })], NOW, policy({ maxAttempts: 2 }))).toBeUndefined();
  });
});

describe("pruneSent", () => {
  it("removes the sent items and says how many", () => {
    const items = [item({ key: "key-sent-0001", state: "sent" }), item(), item({ key: "key-sent-0002", state: "sent" })];
    expect(pruneSent(items)).toBe(2);
    expect(items).toEqual([item()]);
  });
});
