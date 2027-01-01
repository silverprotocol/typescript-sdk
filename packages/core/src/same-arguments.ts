/**
 * same-arguments.ts: compares the arguments of a call. Two questions, and they aren't the same: whether a tool gets what was shown, and
 * whether a card reads like what the tool gets.
 */
type Json = null | boolean | number | string | Json[] | { [member: string]: Json };
const isObject = (v: Json | undefined): v is { [member: string]: Json } => typeof v === "object" && v !== null && !Array.isArray(v);

/** As JSON. Throws on what JSON would change without a word, such as `NaN`, a function or a `Map`. */
function asJson(value: unknown): Json | undefined {
  const text = JSON.stringify(value, (_, v: unknown) => {
    if (typeof v === "function" || typeof v === "symbol" || (typeof v === "number" && !Number.isFinite(v))) throw new TypeError("no JSON");
    if (typeof v === "object" && v !== null && !Array.isArray(v) && Object.prototype.toString.call(v) !== "[object Object]") throw new TypeError("no JSON");
    return v;
  });
  return text === undefined ? undefined : (JSON.parse(text) as Json);
}

/** The same lists and the same members, in any order, and `same` for each value in them. */
function compare(a: Json | undefined, b: Json | undefined, same: (a: Json | undefined, b: Json | undefined) => boolean): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((one, i) => compare(one, b[i], same));
  if (!isObject(a) || !isObject(b)) return !isObject(a) && !isObject(b) && same(a, b);
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((name) => Object.hasOwn(b, name) && compare(a[name], b[name], same));
}

const isSame = (a: Json | undefined, b: Json | undefined): boolean => a === b;
const isWritten = (a: Json | undefined, written: Json | undefined): boolean =>
  a === written || (typeof written === "string" && (typeof a === "number" || typeof a === "boolean") && String(a) === written);
const readsTheSame = (a: Json | undefined, b: Json | undefined): boolean => a === b || (a !== null && b !== null && a !== undefined && b !== undefined && String(a) === String(b));

function holds(a: unknown, b: unknown, same: typeof isSame): boolean {
  try {
    return compare(asJson(a), asJson(b), same);
  } catch {
    return false; // too deep, holds itself, or is no JSON
  }
}

/**
 * Whether two sets of arguments are the same, as JSON: `1` and `"1"` aren't. The order of members doesn't count, and a member that is
 * `undefined` is as good as none. What can't be read as JSON is never the same, not even as itself: `NaN`, a `Map`, a
 * function, and what is nested some thousand levels deep. A `Date` is its text, as JSON writes it. Nothing and nothing are the same, so
 * ask first whether anything was saved.
 *
 * For two that stand on the same side of a tool's schema: both as the model wrote them, or both as the schema has fitted them. So it
 * is the one to ask right before a tool runs, with what it is about to get and what was shown.
 *
 * `isWritten`: a person wrote `shown`, and no schema has fitted it yet. A text there may then stand for the number, the `true` or the
 * `false` that it names, and not the other way round.
 *
 * @beta
 */
export const sameArguments = (args: unknown, shown: unknown, { isWritten: byAPerson = false }: { isWritten?: boolean } = {}): boolean =>
  holds(args, shown, byAPerson ? isWritten : isSame);

/**
 * Whether two sets of arguments read the same as text, place by place, with the same members: `1` and `"1"` do, `1` and `1.7` don't.
 *
 * For one on each side of a tool's schema: what the model wrote, which a card shows, and what the schema made of it. It says whether the
 * card needs a word about a difference. A tool can treat `false` and `"false"` differently, so never let it decide whether a call runs:
 * that is for {@link sameArguments}.
 *
 * @beta
 */
export const argumentsReadTheSame = (shown: unknown, args: unknown): boolean => holds(shown, args, readsTheSame);
