export type {
  AttemptOutcome,
  ItemError,
  ItemState,
  ItemStatus,
  OutboxItem,
  Policy,
  PolicyOptions,
  AttemptReason,
  StuckReason,
} from "./types.js";
export { DEFAULT_POLICY, resolvePolicy } from "./types.js";

export { KEY_PATTERN, isValidKey, newKey } from "./key.js";

export {
  DEFAULT_WRITTEN_AT_BOUNDS,
  acceptWrittenAt,
  formatWrittenAt,
  wasWrittenOffline,
  type WrittenAtBounds,
} from "./time.js";

export {
  ERROR_GONE,
  ERROR_IN_PROGRESS,
  ERROR_KEY_CONFLICT,
  IDEMPOTENCY_KEY_HEADER,
  REPLAYED_HEADER,
  WRITTEN_AT_HEADER,
  classifyResponse,
  classifyThrown,
  requestHeaders,
  type RequestHeaderOptions,
} from "./protocol.js";

// The state machine itself (claim, settle, renewal and the rest) stays
// internal, so it can change without breaking anyone; use Outbox.
export { needsConfirmation, statusOf, type CancelResult, type DiscardResult, type RetryOptions, type RetryResult, type RetryStarted } from "./transitions.js";

export { NotJsonError, assertPlainJson } from "./json.js";

export { MemoryStore, type Store } from "./store.js";

export { createFlushScheduler, type FlushScheduler, type SchedulerOptions } from "./scheduler.js";

export {
  Outbox,
  type AddOptions,
  type FlushReport,
  type OutboxEntry,
  type OutboxOptions,
  type SendContext,
  type Sender,
} from "./outbox.js";
