/**
 * What a language runtime accepts, known without booting it, so that an
 * assignment can be checked against it when it is loaded rather than once
 * a VM boots, and a runtime never quietly enforces another limit than the
 * one configured.
 */
export interface RuntimeInfo {
  readonly id: string;
  /** The Wasm memory a VM can have: from `min` to `max` bytes, a multiple of `step`. */
  readonly memoryBytes: { readonly min: number; readonly max: number; readonly step: number };
}

/** Why a VM of `runtime` can't have `bytes` of memory, if it can't. */
export function memoryProblem(runtime: RuntimeInfo, bytes: number): string | undefined {
  const { min, max, step } = runtime.memoryBytes;
  if (Number.isSafeInteger(bytes) && bytes >= min && bytes <= max && bytes % step === 0) {
    return undefined;
  }
  return (
    `${runtime.id} takes ${size(min)} to ${size(max)}, in multiples of ${size(step)}, ` +
    `not ${size(bytes)}`
  );
}

const UNITS: readonly [string, number][] = [
  ["GiB", 2 ** 30],
  ["MiB", 2 ** 20],
  ["KiB", 2 ** 10],
];

/** A size in the largest unit it is a whole number of, so that it is exact. */
function size(bytes: number): string {
  const [unit, scale] = UNITS.find(([, scale]) => bytes % scale === 0 && bytes !== 0) ?? [
    "bytes",
    1,
  ];
  return `${String(bytes / scale)} ${unit}`;
}
