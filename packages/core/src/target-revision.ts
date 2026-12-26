/**
 * target-revision.ts — the schema revision a normalizer is asked to emit for.
 *
 * A server can be newer than the clients that read from it. Every normalizer package takes the
 * revision as the option `target` and exports the list of those it accepts. To get the
 * package's own schema, pass nothing.
 */

/**
 * A normalizer was asked for a schema revision its package does not accept. It is thrown when
 * the normalizer is created, never out of `push()`.
 *
 * @beta
 */
export class UnsupportedRevisionError extends RangeError {
  override readonly name = "UnsupportedRevisionError";
  constructor(
    /** What was asked for, as it came. */
    readonly requested: unknown,
    /** What the package accepts. */
    readonly accepted: readonly string[],
  ) {
    super(`This package cannot emit for the schema revision ${typeof requested === "string" ? JSON.stringify(requested.slice(0, 80)) : `it was asked for (${requested === null ? "null" : typeof requested}, not a string)`}. It accepts: ${accepted.join(", ")}`);
  }
}

/**
 * Checks what a normalizer was asked for against what its package accepts. `undefined` is no
 * request. Anything else has to be on the list exactly; there is no fallback, because a client
 * would otherwise get a schema it did not ask for, and nobody would notice.
 *
 * @beta
 */
export function checkTargetRevision(requested: unknown, accepted: readonly string[]): string | undefined {
  if (requested === undefined) return undefined;
  if (typeof requested === "string" && accepted.includes(requested)) return requested;
  throw new UnsupportedRevisionError(requested, accepted);
}
