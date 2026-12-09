import ms from "ms";
import * as z from "zod";

const milliseconds = z.int().positive();

/** A duration with an explicit unit, normalized to whole milliseconds. */
const durationText = z
  .string()
  .trim()
  .regex(/[a-z]$/i, "specify a duration with units, such as 500ms or 2s")
  .transform((value) => Math.round(ms(value as ms.StringValue)))
  .pipe(milliseconds);

/** Accepts an explicit duration or an integer in milliseconds. */
export const Timeout = z.union([milliseconds, durationText]);
