/**
 * Scores are exact to a micropoint, a millionth of a point. What a test or a
 * manifest declares must be a whole number of micropoints (at most 6
 * decimal places); a score a grader computes is rounded to one, so that
 * e.g. `1 - 0.9` is `0.1`; and scores are summed and compared as integers
 * of micropoints. Floating-point rounding never decides a verdict, and the
 * report shows what was compared.
 */
import * as z from "zod";

/** Decimal places of a score. */
export const SCORE_DECIMALS = 6;

const PER_POINT = 10 ** SCORE_DECIMALS;

/**
 * Scores declared or computed are at most this many points, so that their
 * micropoints are safe integers, far from where rounding to one is inexact.
 */
const MAX_POINTS = 1e9;

/** `points` in micropoints, rounded to the nearest one; `points` must be finite and at most `MAX_POINTS`. */
export function micropoints(points: number): bigint {
  return BigInt(Math.round(points * PER_POINT));
}

/** Micropoints in points: exactly, for scores up to about 9 billion points. */
export function pointsOf(micropoints: bigint): number {
  return Number(micropoints) / PER_POINT;
}

/** Whether `points` is a whole number of micropoints. */
export function isExactScore(points: number): boolean {
  return (
    Number.isFinite(points) &&
    Math.abs(points) <= MAX_POINTS &&
    pointsOf(micropoints(points)) === points
  );
}

/** A score a test or a manifest declares: a whole number of micropoints. */
export const ExactScore = z.number().refine(isExactScore, {
  error: `must have at most ${String(SCORE_DECIMALS)} decimal places`,
});

/** The micropoints of exact scores, summed. */
export function sumMicropoints(scores: Iterable<number>): bigint {
  let sum = 0n;
  for (const score of scores) sum += micropoints(score);
  return sum;
}

/** Exact scores, summed exactly. */
export function sumScores(scores: Iterable<number>): number {
  return pointsOf(sumMicropoints(scores));
}

/**
 * A score a grader computed, clamped to `[0, maxScore]` and rounded to a
 * micropoint; a non-finite one counts as 0. `maxScore` must be exact: a
 * score that rounds to it is it.
 */
export function roundScore(score: number, maxScore: number): number {
  if (!Number.isFinite(score)) return 0;
  return pointsOf(micropoints(Math.min(Math.max(score, 0), maxScore)));
}
