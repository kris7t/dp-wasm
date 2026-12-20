import bytes from "bytes-iec";
import * as z from "zod";

import { Timeout } from "./duration.ts";
import { isExactScore, SCORE_DECIMALS } from "./score.ts";

const MiB = 1024 * 1024;

/** Parses SI and IEC sizes and plain byte counts. */
export function parseByteSize(value: string | number): number {
  try {
    const size = bytes.parse(typeof value === "string" ? value.trim() : value);
    if (size !== null && Number.isSafeInteger(size) && size > 0) return size;
  } catch {
    // Report parser errors as invalid byte sizes too.
  }
  throw new ManifestError(`invalid byte size: ${String(value)}`);
}

const byteSize = z.union([z.string(), z.number()]).transform((value, ctx) => {
  try {
    return parseByteSize(value);
  } catch (error) {
    ctx.addIssue({ code: "custom", message: (error as Error).message });
    return z.NEVER;
  }
});

/** Resource limits for grading one submission. */
export interface Limits {
  /** Compiling the submission (runs student compile-time code). */
  readonly compileTimeoutMs: number;
  /** Loading the compiled submission into a fresh VM for a test. */
  readonly loadTimeoutMs: number;
  /** Cumulative time budget for student VM requests in a test. */
  readonly testTimeoutMs: number;
  /** Default wall-clock budget for one grader test case. */
  readonly graderTimeoutMs: number;
  /** Compiling a grader, once per assignment, including what it precomputes. */
  readonly graderCompileTimeoutMs: number;
  /** Wall-clock deadline for grading one submission, all graders included. */
  readonly jobTimeoutMs: number;
  /** Maximum Wasm memory of a student VM. */
  readonly memoryBytes: number;
  /** Maximum Wasm memory of a grader VM. */
  readonly graderMemoryBytes: number;
  /** Combined stdout and stderr a student VM may write during compilation or one test. */
  readonly outputBytes: number;
  /** Size of a call payload or reply, or a compiled submission. */
  readonly payloadBytes: number;
  /**
   * Size of a compiled grader, which may embed what it precomputes, such as
   * expected answers from a compile-only reference solution. Checked when
   * the grader is compiled: a grader compiled ahead keeps that check, and
   * jobs don't check it again.
   */
  readonly graderArtifactBytes: number;
}

export const DEFAULT_LIMITS: Limits = Object.freeze({
  compileTimeoutMs: 10_000,
  loadTimeoutMs: 5_000,
  testTimeoutMs: 2_000,
  graderTimeoutMs: 15_000,
  graderCompileTimeoutMs: 60_000,
  jobTimeoutMs: 120_000,
  memoryBytes: 256 * MiB,
  graderMemoryBytes: 512 * MiB,
  outputBytes: 64 * 1024,
  payloadBytes: 1 * MiB,
  graderArtifactBytes: 16 * MiB,
});

const positive = z.int().positive();

/** {@link Limits} as a job holds them, in milliseconds and bytes. */
export const Limits = z.strictObject({
  compileTimeoutMs: positive,
  loadTimeoutMs: positive,
  testTimeoutMs: positive,
  graderTimeoutMs: positive,
  graderCompileTimeoutMs: positive,
  jobTimeoutMs: positive,
  memoryBytes: positive,
  graderMemoryBytes: positive,
  outputBytes: positive,
  payloadBytes: positive,
  graderArtifactBytes: positive,
}) satisfies z.ZodType<Limits>;

/** {@link Limits} as a manifest gives them, with units and defaults. */
export const LimitsSetting = z
  .strictObject({
    compileTimeout: Timeout.default(DEFAULT_LIMITS.compileTimeoutMs),
    loadTimeout: Timeout.default(DEFAULT_LIMITS.loadTimeoutMs),
    testTimeout: Timeout.default(DEFAULT_LIMITS.testTimeoutMs),
    graderTimeout: Timeout.default(DEFAULT_LIMITS.graderTimeoutMs),
    graderCompileTimeout: Timeout.default(DEFAULT_LIMITS.graderCompileTimeoutMs),
    jobTimeout: Timeout.default(DEFAULT_LIMITS.jobTimeoutMs),
    memory: byteSize.optional(),
    graderMemory: byteSize.optional(),
    outputSize: byteSize.default(DEFAULT_LIMITS.outputBytes),
    payloadSize: byteSize.default(DEFAULT_LIMITS.payloadBytes),
    graderArtifactSize: byteSize.default(DEFAULT_LIMITS.graderArtifactBytes),
  })
  .transform((limits): Limits => ({
    compileTimeoutMs: limits.compileTimeout,
    loadTimeoutMs: limits.loadTimeout,
    testTimeoutMs: limits.testTimeout,
    graderTimeoutMs: limits.graderTimeout,
    graderCompileTimeoutMs: limits.graderCompileTimeout,
    jobTimeoutMs: limits.jobTimeout,
    memoryBytes: limits.memory ?? DEFAULT_LIMITS.memoryBytes,
    graderMemoryBytes: limits.graderMemory ?? DEFAULT_LIMITS.graderMemoryBytes,
    outputBytes: limits.outputSize,
    payloadBytes: limits.payloadSize,
    graderArtifactBytes: limits.graderArtifactSize,
  }))
  .pipe(Limits);

/**
 * How the tests of a job are kept apart, for its student and its grader VMs
 * each: `process` runs each test in a VM of its own, in a host process of its
 * own (and compiles the submission in one too); `vm` runs each test in a VM
 * of its own; `reset` runs a test in the VM of the test before it, once that
 * VM undid what the test left behind (or in a VM of its own, where the
 * runtime can't); `none` runs it in that VM as it is. A VM that failed (e.g.
 * crashed or timed out) is never reused, so tests can't count on what an
 * earlier test left behind.
 */
export const IsolationMode = z.enum(["process", "vm", "reset", "none"]);
export type IsolationMode = z.infer<typeof IsolationMode>;

export interface Isolation {
  readonly student: IsolationMode;
  readonly grader: IsolationMode;
}

export const DEFAULT_ISOLATION: Isolation = Object.freeze({
  student: "vm",
  grader: "reset",
});

export const Isolation = z.strictObject({
  student: IsolationMode.default(DEFAULT_ISOLATION.student),
  grader: IsolationMode.default(DEFAULT_ISOLATION.grader),
});

export const Visibility = z.enum(["public", "hidden"]);
export type Visibility = z.infer<typeof Visibility>;

const MAX_MIN_POINTS = 1e6;
const DECIMALS = `with at most ${String(SCORE_DECIMALS)} decimal places`;
const POINTS_RULE = `above 0 and at most ${String(MAX_MIN_POINTS)}, ${DECIMALS}`;
const PERCENT_RULE = `above 0% and at most 100%, ${DECIMALS}`;

function invalidMinScore(value: string, rule: string): string {
  return `invalid minimum score: ${value} (${rule})`;
}

/** Above 0, at most `max`, and exact (see `ExactScore`). */
function validMinimum(value: number, max: number): boolean {
  return value > 0 && value <= max && isExactScore(value);
}

/**
 * The least a grader's tests must score together for it to pass (see
 * `Verdict`): points, or a percentage of the grader's maximum, both exact
 * (see `ExactScore`). Points must be at most the maximum, and a percentage
 * needs tests that score: both are checked against the grader's plan once
 * it is compiled (`checkPlan`), which also checks this schema, since a
 * caller may build a minimum score rather than read it from a manifest.
 */
export const MinScore = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("points"),
      points: z.number({ error: (issue) => invalidMinScore(String(issue.input), POINTS_RULE) }),
    })
    .check((ctx) => {
      const { points } = ctx.value;
      if (validMinimum(points, MAX_MIN_POINTS)) return;
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        message: invalidMinScore(String(points), POINTS_RULE),
      });
    }),
  z
    .object({
      kind: z.literal("percent"),
      percent: z.number({
        error: (issue) => invalidMinScore(`${String(issue.input)}%`, PERCENT_RULE),
      }),
    })
    .check((ctx) => {
      const { percent } = ctx.value;
      if (validMinimum(percent, 100)) return;
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        message: invalidMinScore(`${String(percent)}%`, PERCENT_RULE),
      });
    }),
]);
export type MinScore = Readonly<z.output<typeof MinScore>>;

/** A percentage, e.g. `"40%"` or `"62.5 %"`, with at most as many decimal places as scores. */
const PERCENT = new RegExp(`^\\s*(\\d+(?:\\.\\d{1,${String(SCORE_DECIMALS)}})?)\\s*%\\s*$`);

/** A {@link MinScore} as a manifest gives it: points, or a percentage such as `"40%"`. */
export const MinScoreSetting = z
  .union([z.number(), z.string()], {
    error: (issue) => invalidMinScore(String(issue.input), 'points, or a percentage such as "40%"'),
  })
  .transform((value, ctx) => {
    if (typeof value === "number") return { kind: "points" as const, points: value };
    const match = PERCENT.exec(value);
    if (match === null) {
      ctx.addIssue({
        code: "custom",
        message: invalidMinScore(value, `a percentage ${PERCENT_RULE}`),
      });
      return z.NEVER;
    }
    return { kind: "percent" as const, percent: Number(match[1]) };
  })
  .pipe(MinScore);

/** Paths relative to the assignment directory. */
const Files = z.array(z.string().min(1)).default([]);

/**
 * Options for all graders: their files come before each grader's own, and
 * their minimum score is each grader's unless it sets its own (`null` for
 * none). Its included files are part of every grader, so they are as
 * public as the most public one.
 */
export const AllGraders = z.strictObject({
  include: Files,
  compileOnly: Files,
  minScore: MinScoreSetting.optional(),
});

const GraderEntry = z.strictObject({
  name: z.string().min(1),
  /** Path relative to the assignment directory. */
  file: z.string().min(1),
  /**
   * Public graders may be shipped to browsers for pre-submission checks, so
   * a grader is hidden unless it says otherwise.
   */
  visibility: Visibility.default("hidden"),
  /**
   * Support files (paths relative to the assignment directory), compiled in
   * order before the grader script, e.g. helpers shared by several graders.
   * A public grader's included files are as public as the grader.
   */
  include: Files,
  /**
   * Files compiled first, and available only while the grader compiles: to
   * precompute test cases and expected answers, e.g. with a reference
   * solution. They are not part of the compiled grader, so nothing that ships
   * a grader (e.g. to browsers) ships them; the grader must not call them at
   * run time.
   */
  compileOnly: Files,
  /**
   * Without it, and without required tests, the grader's verdict is `none`.
   * Overrides the one for all graders; `null` for none despite it.
   */
  minScore: MinScoreSetting.nullable().optional(),
});

export const AssignmentManifest = z
  .strictObject({
    $schema: z.string().optional(),
    runtime: z.string().min(1),
    submission: z
      .strictObject({
        fileName: z.string().min(1),
        maxSize: byteSize.default(100_000),
      })
      .transform(({ fileName, maxSize }) => ({ fileName, maxBytes: maxSize })),
    limits: LimitsSetting.default(LimitsSetting.parse({})),
    isolation: Isolation.default(Isolation.parse({})),
    allGraders: AllGraders.default({ include: [], compileOnly: [] }),
    /** Run in order, each in grader VMs of its own. */
    graders: z
      .array(GraderEntry)
      .min(1)
      .refine((graders) => new Set(graders.map((g) => g.name)).size === graders.length, {
        error: "grader names must be unique",
      }),
  })
  .transform(({ allGraders, graders, ...manifest }) => ({
    ...manifest,
    // Each with what applies to it, so that nothing after needs allGraders.
    graders: graders.map((grader) => withAllGraders(allGraders, grader)),
  }));
/** A parsed manifest, frozen (see {@link parseAssignmentManifest}). */
export type AssignmentManifest = DeepReadonly<z.infer<typeof AssignmentManifest>>;
/** A grader of a parsed manifest, with what applies to all graders. */
export type GraderSpec = AssignmentManifest["graders"][number];

/** A grader with the files and minimum score for all graders. */
function withAllGraders(
  all: z.infer<typeof AllGraders>,
  { minScore, ...grader }: z.infer<typeof GraderEntry>,
): Omit<z.infer<typeof GraderEntry>, "minScore"> & { minScore?: MinScore } {
  const effective = minScore === null ? undefined : (minScore ?? all.minScore);
  return {
    ...grader,
    include: [...all.include, ...grader.include],
    compileOnly: [...all.compileOnly, ...grader.compileOnly],
    ...(effective === undefined ? {} : { minScore: effective }),
  };
}

export class ManifestError extends Error {
  override name = "ManifestError";
}

/**
 * Validates a parsed `assignment.json`, filling in default limits. The
 * result is frozen, deeply: every job of a batch shares it, so none may
 * change the limits or criteria the others are graded by.
 */
export function parseAssignmentManifest(json: unknown): AssignmentManifest {
  const result = AssignmentManifest.safeParse(json);
  if (!result.success) throw new ManifestError(z.prettifyError(result.error));
  return deepFreeze(result.data);
}

/** `value`, with every object and array in it frozen. */
function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const field of Object.values(value)) deepFreeze(field);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

/** `T` with every object and array in it read-only, as a deeply frozen value's are. */
export type DeepReadonly<T> = T extends readonly (infer E)[]
  ? readonly DeepReadonly<E>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;
