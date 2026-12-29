/**
 * failure.ts: what a client reads about a failure. The words of a framework, a
 * runtime or a provider stay on the server unless the app asks for them.
 */
import { publicErrorCode, publicErrorText } from "./error-text.js";

/**
 * Stands for the words of a failed run, reply or connection.
 *
 * @beta
 */
export const REQUEST_FAILED = "The request failed. Details are not shown.";

/**
 * Stands for what a framework says when a tool call fails.
 *
 * @beta
 */
export const TOOL_FAILED = "The tool call failed. Details are not shown.";

/**
 * The result of a call that may have run before its run was stopped, and that
 * doesn't run again. It is ours and holds no secret, so it goes out also where
 * the words of a failure don't.
 *
 * @beta
 */
export const RESULT_UNKNOWN = "It is not known whether this call ran.";

/**
 * A package was given a value for an option that it does not accept. It is
 * thrown when the normalizer is created, never out of `push()`.
 *
 * @beta
 */
export class UnsupportedOptionError extends RangeError {
  override readonly name = "UnsupportedOptionError";
  constructor(
    /** The option's name. */
    readonly option: string,
    /** What it accepts, in words. */
    readonly accepted: string,
  ) {
    super(`The option ${option} accepts: ${accepted}`);
  }
}

/**
 * The option `carryErrorText` as every framework package reads it: whether the
 * words of a failure go to the clients. Anything but `true`, `false` or nothing
 * is refused, so that `"false"` does not turn it on.
 *
 * @beta
 */
export function checkCarryErrorText(value: unknown): boolean {
  if (value === undefined || value === false) return false;
  if (value === true) return true;
  throw new UnsupportedOptionError("carryErrorText", "true or false");
}

/**
 * The text and the code of a failure that a framework, a runtime or a provider
 * worded. By default {@link REQUEST_FAILED} or {@link TOOL_FAILED}; with
 * `carry` its own text as {@link publicErrorText} gives it. The code stays when
 * {@link publicErrorCode} lets it through, and so does a text that is only that
 * code. Not for a text the app wrote, nor for a tool's own answer: run those
 * through `publicErrorText`.
 *
 * @beta
 */
export function failureOf(
  what: "request" | "tool",
  failure: { readonly text?: unknown; readonly code?: unknown },
  carry: boolean,
): { message: string; code?: string } {
  const code = publicErrorCode(failure.code);
  const { text } = failure;
  const fixed = what === "tool" ? TOOL_FAILED : REQUEST_FAILED;
  const own = typeof text === "string" && text !== "" && (carry || text === code) ? publicErrorText(text) : fixed;
  return { message: own, ...(code !== undefined ? { code } : {}) };
}
