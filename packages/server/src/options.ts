/** Reads the two store lifetimes, so every store refuses the same bad values when it is made, not on a request. */
import type { StoreOptions } from "./types.js";

const DEFAULT_STALE_CLAIM_MS = 5 * 60 * 1000;
/** Longer than anyone needs, and short enough that now plus this is still a date Postgres stores. */
const MAX_MS = 100 * 366 * 24 * 60 * 60 * 1000;

const valid = (ms: unknown) => typeof ms === "number" && ms >= 0 && ms <= MAX_MS;

export function staleClaimMsOf(options: StoreOptions): number {
  const ms = options.staleClaimMs ?? DEFAULT_STALE_CLAIM_MS;
  if (!valid(ms)) throw new RangeError("staleClaimMs must be a number of milliseconds from 0 to 100 years");
  return ms;
}

/** `undefined` means completed records never expire. `Infinity` says the same. */
export function completedTtlMsOf(options: StoreOptions): number | undefined {
  const ms = options.completedTtlMs ?? undefined;
  if (ms === undefined || ms === Infinity) return undefined;
  if (!valid(ms)) throw new RangeError("completedTtlMs must be a number of milliseconds from 0 to 100 years, or Infinity");
  return ms;
}
