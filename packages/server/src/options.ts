/** Reads the two store lifetimes, so every store refuses the same bad values when it is made, not on a request. */
import type { StoreOptions } from "./types.js";

const DEFAULT_STALE_CLAIM_MS = 5 * 60 * 1000;
/** Longer than anyone needs, and short enough that now plus this is still a date Postgres stores. */
const MAX_MS = 100 * 366 * 24 * 60 * 60 * 1000;

export function staleClaimMsOf({ staleClaimMs = DEFAULT_STALE_CLAIM_MS }: StoreOptions): number {
  if (!(staleClaimMs >= 0 && staleClaimMs <= MAX_MS)) throw new RangeError("staleClaimMs must be 0 or more milliseconds, at most 100 years");
  return staleClaimMs;
}

/** `undefined` means completed records never expire. `Infinity` says the same. */
export function completedTtlMsOf({ completedTtlMs }: StoreOptions): number | undefined {
  if (completedTtlMs === undefined || completedTtlMs === Infinity) return undefined;
  if (!(completedTtlMs >= 0 && completedTtlMs <= MAX_MS)) throw new RangeError("completedTtlMs must be 0 or more milliseconds, at most 100 years, or Infinity");
  return completedTtlMs;
}
