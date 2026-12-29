/**
 * carry-options.ts: what stays on the server unless the app turns it on. The
 * names live here once, so that one settings object fits every framework
 * package.
 */
import { UnsupportedOptionError } from "./failure.js";
import { givenOption } from "./given-option.js";

/**
 * The options that carry something to the clients of a stream. Each is off by
 * default and is for all clients or for none.
 *
 * - `carryOriginal`: the framework's own event beside ours
 * - `carryErrorText`: the words of a failure
 * - `carryCost`: what a reply cost in money
 * - `carryAccountState`: rate limits, credit and plan of the provider account
 * - `carryToolList`: every tool a connected server offers
 * - `carrySessionSettings`: a session's settings and paths
 * - `carryAgentInstructions`: the instructions configured for a sub-agent, and what a framework writes for the model
 *   itself, such as the text of a skill or a hook
 * - `carryDiagnostics`: technical details of an error
 * - `carrySummary`: the text of a summary that stands in for earlier messages
 * - `carryDocumentAddress`: where a document that a search tool found is kept
 *
 * @beta
 */
export const CARRY_OPTIONS = [
  "carryOriginal",
  "carryErrorText",
  "carryCost",
  "carryAccountState",
  "carryToolList",
  "carrySessionSettings",
  "carryAgentInstructions",
  "carryDiagnostics",
  "carrySummary",
  "carryDocumentAddress",
] as const;

/** @beta */
export type CarryOption = (typeof CARRY_OPTIONS)[number];

/**
 * The options as an app gives them.
 *
 * @beta
 */
export type CarryOptions = { readonly [name in CarryOption]?: boolean | undefined };

/** Also a slip of the pen: `cary…`, `Carry…`, or up to two letters that are wrong, missing or too many in one of the names.
 *  Any other name is no business of this family. */
const looksLikeOne = (name: string): boolean => /^carr?[iy]/i.test(name) || CARRY_OPTIONS.some((known) => Math.abs(known.length - name.length) <= 2 && distance(known.toLowerCase(), name.toLowerCase()) <= 2);

/** How many letters have to be changed, taken out or put in to make one word of the other. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}

/**
 * Reads the {@link CARRY_OPTIONS} out of the options an app gave a normalizer,
 * every one of them as `true` or `false`. A name that a package has no use for
 * is accepted, so one settings object fits several packages.
 *
 * Throws an {@link UnsupportedOptionError} for a value that is not `true`,
 * `false` or `undefined`, and for a name that looks like one of the family and
 * is none, because a misspelt one would silently do nothing. A member of the object's class counts too, but what
 * a library puts on `Object.prototype` turns nothing on.
 *
 * @beta
 */
export function checkCarryOptions(options: object | undefined): Readonly<Record<CarryOption, boolean>> {
  for (const name in options) {
    if (looksLikeOne(name) && !(CARRY_OPTIONS as readonly string[]).includes(name)) {
      throw new UnsupportedOptionError(name.slice(0, 60), `nothing, there is no such option. There are: ${CARRY_OPTIONS.join(", ")}`);
    }
  }
  const read = (name: CarryOption): boolean => {
    const value = givenOption(options, name);
    if (value === undefined || typeof value === "boolean") return value === true;
    throw new UnsupportedOptionError(name, "true or false");
  };
  return Object.freeze(Object.fromEntries(CARRY_OPTIONS.map((name) => [name, read(name)]))) as Readonly<Record<CarryOption, boolean>>;
}
