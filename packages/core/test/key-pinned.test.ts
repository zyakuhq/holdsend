/** Keys on phones and browsers without crypto.randomUUID. Nothing tested these paths (decision 0047). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { isValidKey, newKey } from "../src/index.js";

const NOW = Date.parse("2026-10-25T12:00:00.000Z");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const real = globalThis.crypto;
const fails = () => {
  throw new Error("not allowed here");
};
const getRandomValues = <T extends Uint8Array>(array: T) => real.getRandomValues(array);

describe("newKey", () => {
  it("is the platform's UUID where there is one", () => {
    vi.stubGlobal("crypto", { randomUUID: () => "from-the-platform", getRandomValues: fails });
    expect(newKey()).toBe("from-the-platform");
  });

  it("makes a UUID v4 that keeps every random bit when there are only random bytes", () => {
    const fill = (value: (n: number) => number) =>
      vi.stubGlobal("crypto", {
        getRandomValues(array: Uint8Array) {
          expect(array).toHaveLength(16);
          return array.map((_, n) => value(n));
        },
      });
    fill((n) => n * 17);
    expect(newKey()).toBe("00112233-4455-4677-8899-aabbccddeeff");
    fill(() => 0);
    expect(newKey()).toBe("00000000-0000-4000-8000-000000000000");
    fill(() => 255);
    expect(newKey()).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
  });

  it("falls back to the time and 16 random characters without any crypto", () => {
    vi.useFakeTimers({ now: NOW });
    vi.stubGlobal("crypto", undefined);
    vi.spyOn(Math, "random").mockReturnValueOnce(0.123456789).mockReturnValueOnce(0.5);
    const first = (0.123456789).toString(36).slice(2, 10);
    // A short random number is filled up, so a key never gets too short to be valid.
    expect(newKey()).toBe(`hs-${NOW.toString(36)}-${first}i0000000`);
  });

  it("is valid and never repeats within one millisecond, whatever the platform has or refuses", () => {
    vi.useFakeTimers({ now: NOW });
    const platforms = {
      "nothing": undefined,
      "an empty object": {},
      "not an object": "crypto",
      "random bytes": { getRandomValues },
      "a UUID that throws": { randomUUID: fails, getRandomValues },
      "everything throws": { randomUUID: fails, getRandomValues: fails },
    };
    for (const [name, crypto] of Object.entries(platforms)) {
      vi.stubGlobal("crypto", crypto);
      const keys = Array.from({ length: 5000 }, newKey);
      expect(keys.every(isValidKey), name).toBe(true);
      expect(new Set(keys).size, name).toBe(5000);
    }
  });
});
