import { truncate } from "@dp-wasm/core";

/** At most this much of anything the VM sends goes into a VM's exit detail. */
const MAX_DETAIL = 1000;

/**
 * The fields of an object from the VM that a description shows: those of
 * Popcorn's errors (`PopcornError` in its `index.mjs`), such as a missing
 * asset's `url` or an exit's `reason` and code (`data`).
 */
const DESCRIBED_FIELDS = [
  "reason",
  "kind",
  "message",
  "url",
  "name",
  "targetName",
  "operation",
  "timeoutMs",
  "data",
];

/** At most this much of each field goes into a description. */
const MAX_FIELD = 200;

/**
 * `data` from the VM as text for a diagnostic, of at most `maxLength`
 * characters, in time and memory independent of its size: a string cut
 * short, a number or boolean as it is, and an object as its
 * {@link DESCRIBED_FIELDS} (one level deep); anything else as what it is.
 */
export function describe(data: unknown, maxLength = MAX_DETAIL): string {
  switch (typeof data) {
    case "string":
      return truncate(data, maxLength);
    case "number":
    case "boolean":
    case "undefined":
      return String(data);
    case "object": {
      if (data === null) return "null";
      if (Array.isArray(data)) return "(an array)";
      const fields: string[] = [];
      for (const field of DESCRIBED_FIELDS) {
        if (!Object.hasOwn(data, field)) continue;
        const value: unknown = (data as Record<string, unknown>)[field];
        const nested = typeof value === "object" && value !== null;
        fields.push(`${field}: ${nested ? "(an object)" : describe(value, MAX_FIELD)}`);
      }
      return truncate(fields.length === 0 ? "(an object)" : `{${fields.join(", ")}}`, maxLength);
    }
    default:
      // A BigInt's digits take time to compute; functions and symbols don't clone.
      return `(a ${typeof data})`;
  }
}
