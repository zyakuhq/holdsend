/**
 * Postgres JSONB holds less than JSON: it refuses the NUL character
 * (`\u0000`) and a lone UTF-16 surrogate (half of an emoji, left when text is
 * cut by `slice`), and fails the whole statement when a value has one.
 */

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const UNSTORABLE = new RegExp(`\\u0000|${LONE_SURROGATE.source}`, "g");

/** True when the string has no lone surrogate. */
export const wellFormed = (v: string): boolean => !LONE_SURROGATE.test(v);

/** True when a value is plain JSON that Postgres JSONB can store: no NUL, no lone surrogate, and every number finite. */
export function storableJson(v: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (v === null || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v === "string") return !v.includes("\u0000") && wellFormed(v);
  if (Array.isArray(v)) return v.every((x) => storableJson(x, depth + 1));
  if (typeof v === "object") return Object.entries(v as object).every(([k, x]) => storableJson(k, depth + 1) && storableJson(x, depth + 1));
  return false;
}

/** The string with each NUL and lone surrogate replaced by U+FFFD. */
export function storableText(v: string): string {
  return v.replace(UNSTORABLE, "�");
}

function storable(v: unknown): unknown {
  if (typeof v === "string") return storableText(v);
  if (Array.isArray(v)) return v.map(storable);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const key = storableText(k);
      // Two keys that become the same: the first one written stays.
      if (Object.prototype.hasOwnProperty.call(out, key)) continue;
      // defineProperty keeps a key named "__proto__" as plain data.
      Object.defineProperty(out, key, { value: storable(x), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return v;
}

/**
 * JSON text that JSONB accepts. Each NUL and lone surrogate in a string or a
 * key becomes U+FFFD (the replacement character); everything else is kept.
 * When two keys of one object become the same, the first one stays.
 * Value is serialised first, so `toJSON` (a Date) and undefined properties
 * behave as in `JSON.stringify`.
 */
export function jsonbText(value: unknown): string {
  const text = JSON.stringify(value);
  if (!/\\u0000|\\ud[89a-f]/i.test(text)) return text;
  return JSON.stringify(storable(JSON.parse(text)));
}
