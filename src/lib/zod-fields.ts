import { z } from "zod";

/**
 * Validation building blocks for form fields that may be left empty.
 *
 * A browser form sends an empty text box as "" (never as a missing value).
 * Two things then go wrong with a plain `z.coerce.number().positive().optional()`:
 * `Number("")` is 0, which fails `.positive()` before `.optional()` is ever
 * consulted, and `z.enum([...]).optional()` does not accept "" either. The
 * result was a Save button that did nothing, or a message about "greater than
 * 0" for a box the person had deliberately left empty.
 *
 * Use these for every optional field that comes from a form, so "left blank"
 * is decided in one place.
 */

/** "", spaces and null all mean "nothing was entered". */
function blankToUndefined(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  return value;
}

/** Makes any field optional the way a form needs: a blank entry counts as not given. */
export function blankAsMissing<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(blankToUndefined, schema.optional());
}

/** An optional number that must be above 0 and at most `max` when it is filled in. */
export const optionalPositiveNumber = (max: number) =>
  blankAsMissing(
    z.coerce
      .number({ invalid_type_error: "Enter a number" })
      .positive("Enter a number greater than 0")
      .max(max, `Enter a number no greater than ${max}`),
  );
