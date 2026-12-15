import { afterEach, describe, expect, it, vi } from "vitest";
import { createFlushScheduler, type FlushReport } from "../src/index.js";

const report = (r: Partial<FlushReport> = {}): FlushReport => ({ sent: 0, retry: 0, busy: 0, stuck: 0, ...r });

// A kick that arrives during a pass folds into one more pass, run as soon as
// the first ends. If the first pass also scheduled a retry, the folded-in pass
// replaces it: when that pass leaves nothing behind, no further pass runs.
describe("a kick folded into a pass that scheduled a retry", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  type Step = "throw" | FlushReport | "skipped";

  const run = async (first: Step) => {
    vi.useFakeTimers();
    const steps: Step[] = [first];
    const calls: number[] = [];
    let release: () => void = () => {};
    let started = 0;
    const s = createFlushScheduler({
      flush: async () => {
        calls.push(Date.now());
        started += 1;
        if (started === 1) await new Promise<void>((r) => (release = r));
        const step = steps.shift() ?? report({ sent: 1 });
        if (step === "throw") throw new Error("store down");
        return step;
      },
      onError: () => {},
      backoffMs: [1_000],
    });
    s.kick();
    await vi.advanceTimersByTimeAsync(0);
    s.kick(); // folds into one more pass
    release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    s.stop();
    return calls;
  };

  it("after a failed pass, runs the folded-in pass once and nothing after it", async () => {
    const calls = await run("throw");
    expect(calls.map((t) => t - calls[0]!)).toEqual([0, 0]);
  });

  it("after a pass that left items to retry, runs the folded-in pass once and nothing after it", async () => {
    const calls = await run(report({ retry: 1 }));
    expect(calls.map((t) => t - calls[0]!)).toEqual([0, 0]);
  });

  it("after a pass that could not get the lock, runs the folded-in pass once and nothing after it", async () => {
    const calls = await run("skipped");
    expect(calls.map((t) => t - calls[0]!)).toEqual([0, 0]);
  });

  it("after a pass that found items held by another sender, runs the folded-in pass once and nothing after it", async () => {
    const calls = await run(report({ nextCheckInMs: 5_000 }));
    expect(calls.map((t) => t - calls[0]!)).toEqual([0, 0]);
  });

  it("still retries on the backoff when the folded-in pass leaves work too", async () => {
    vi.useFakeTimers();
    const calls: number[] = [];
    let release: () => void = () => {};
    let started = 0;
    const results = [report({ retry: 1 }), report({ retry: 1 }), report({ sent: 1 })];
    const s = createFlushScheduler({
      flush: async () => {
        calls.push(Date.now());
        started += 1;
        if (started === 1) await new Promise<void>((r) => (release = r));
        return results.shift() ?? report();
      },
      backoffMs: [1_000, 2_000],
    });
    s.kick();
    await vi.advanceTimersByTimeAsync(0);
    s.kick();
    release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    s.stop();
    // kick reset the step, so: first pass sets 1,000 (replaced), folded-in pass sets 2,000.
    expect(calls.map((t) => t - calls[0]!)).toEqual([0, 0, 2_000]);
  });

  it("an offline folded-in pass keeps the retry the failed pass scheduled", async () => {
    vi.useFakeTimers();
    let online = true;
    const calls: number[] = [];
    let release: () => void = () => {};
    let started = 0;
    const s = createFlushScheduler({
      flush: async () => {
        calls.push(Date.now());
        started += 1;
        if (started === 1) {
          await new Promise<void>((r) => (release = r));
          throw new Error("no answer");
        }
        return report({ sent: 1 });
      },
      isOnline: () => online,
      onError: () => {},
      backoffMs: [1_000],
    });
    s.kick();
    await vi.advanceTimersByTimeAsync(0);
    s.kick();
    online = false;
    release();
    await vi.advanceTimersByTimeAsync(0);
    online = true;
    await vi.advanceTimersByTimeAsync(10_000);
    s.stop();
    expect(calls.map((t) => t - calls[0]!)).toEqual([0, 1_000]);
  });
});
