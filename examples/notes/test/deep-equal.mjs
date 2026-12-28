// Stands in for node:util when the store contract checks run in a browser.
// They only compare values that came out of JSON.parse.
const sorted = (_key, value) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value;

export const isDeepStrictEqual = (a, b) => JSON.stringify(a, sorted) === JSON.stringify(b, sorted);
