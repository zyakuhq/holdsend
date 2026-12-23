// Issue #144: a flush that throws before returning a promise must still give
// the browser a rejected promise, or it never retries the sync.
import { describe, expect, it } from "vitest";
import { onBackgroundSync } from "../src/index.js";

function fire(flush: () => Promise<unknown>) {
  const waited: Promise<unknown>[] = [];
  const handled = onBackgroundSync({ tag: "holdsend", waitUntil: (promise) => { waited.push(promise); } }, flush);
  return { handled, waited };
}

describe("a background sync whose flush fails", () => {
  it("rejects waitUntil when flush throws before returning a promise", async () => {
    const { handled, waited } = fire(() => { throw new Error("owner lookup failed"); });
    expect(handled).toBe(true);
    expect(waited).toHaveLength(1);
    await expect(waited[0]).rejects.toThrow("owner lookup failed");
  });

  it("rejects waitUntil the same way when flush returns a rejected promise", async () => {
    const { handled, waited } = fire(async () => { throw new Error("owner lookup failed"); });
    expect(handled).toBe(true);
    expect(waited).toHaveLength(1);
    await expect(waited[0]).rejects.toThrow("owner lookup failed");
  });

  it("starts the flush while the event is being handled, not later", () => {
    let started = false;
    fire(async () => { started = true; });
    expect(started).toBe(true);
  });
});
