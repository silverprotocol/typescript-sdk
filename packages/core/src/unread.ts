/**
 * unread.ts: what a package says about a native it can't map. A short notice:
 * what it was, why, and at most its kind. The original goes along only when the
 * app asked for it.
 */
import type { AgBlock, JsonValue } from "./agjson.js";
import { publicErrorCode, publicErrorText } from "./error-text.js";
import { publicNames, publicNative, type PublicNativeOptions, type ReadLimit } from "./public-native.js";
import { toJsonValueSafeWithIssues } from "./wire.js";

type Members = { readonly [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Members => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A native that a normalizer can't map.
 *
 * @beta
 */
export interface UnreadNative {
  /** `part`: an item or part inside an event. */
  unit: "event" | "part" | "member";
  /** `unknown`: a kind without a mapping. `malformed`: a known kind with a value nobody can use. `unplaced`: a
   *  well-formed one with no place in the stream, because it is late, repeated, or answers nothing. */
  reason: "unknown" | "malformed" | "unplaced" | "other";
  /** The native's own name for its kind, or the member's name. Never a key that an app, a model or a tool chose. */
  name?: unknown;
  /** The native itself, as the framework gave it. */
  original?: unknown;
}

/**
 * How {@link unreadNotice} treats the original.
 *
 * @beta
 */
export interface UnreadOptions extends PublicNativeOptions {
  /** The app's `carryOriginal`. `false`: nothing of the original goes along, not even its size. */
  carryOriginal: boolean;
  /** Takes out what this package leaves out by a rule of the specification. It leaves no mark. */
  reduce?: (original: JsonValue) => JsonValue;
  /** Replaces what {@link publicNative} can't know, such as a sentence in which a framework repeats an error. Whatever
   *  it changes is left out, and that leaves a mark. */
  hide?: (original: JsonValue) => JsonValue;
  /** Members that never go along, at any depth, such as a copy of the app's instructions. In a notice they leave a
   *  mark. A block has none: there `partial` says only that it holds the notice. */
  leaveOut?: readonly string[];
}

/**
 * The payload of an `ext.<vendor>.unparsed` event.
 *
 * A client that reads one must expect more values than these, from a newer package. It reads a `reason` that it doesn't know as
 * `"other"`. A `unit` that it doesn't know still says that something was left out.
 *
 * @beta
 */
export type AgUnreadNotice = {
  unit: UnreadNative["unit"];
  reason: UnreadNative["reason"];
  name?: string;
  native?: JsonValue;
  /** Something is missing in `native` that no rule of the specification takes out. */
  partial?: true;
};

const NAME = /^[A-Za-z0-9_.-]{1,64}$/;
/** One short plain word that is no key: a kind comes from a framework, a provider or a tool. */
const nameOf = (name: unknown): string | undefined => (typeof name === "string" && NAME.test(name) ? publicErrorCode(name) : undefined);

/**
 * The notice for a native that this package can't map, for its
 * `ext.<vendor>.unparsed` event. A name that is not one short plain word, or that
 * looks like a key, is left out, not cut.
 *
 * With `carryOriginal` the original goes along as {@link publicNative} cleans
 * it, but no text stands in for another: a value that would be replaced is left
 * out, and a list that would lose an entry goes as a whole. `partial` says so.
 * An `Error` was reduced before; what it lost then leaves no mark.
 *
 * @beta
 */
export function unreadNotice(what: UnreadNative, options: UnreadOptions): AgUnreadNotice {
  const notice: AgUnreadNotice = { unit: what.unit, reason: what.reason };
  const name = nameOf(what.name);
  if (name !== undefined) notice.name = name;
  if (options.carryOriginal !== true) return notice;
  const { whole, broken } = reduced(what.original, options);
  const lost = { any: broken };
  const shown = hidden(whole, options);
  notice.native = onlyOf(publicNative(shown, options), shown, whole, new Set(options.leaveOut), lost) ?? (Array.isArray(whole) ? [] : isObject(whole) ? {} : null);
  if (lost.any) notice.partial = true;
  return notice;
}

/**
 * The block that stands for a part of a kind this package does not know: its
 * notice, with `partial`, or with `carryOriginal` the part itself, cleaned as
 * {@link publicNative} does.
 *
 * @beta
 */
export function unreadBlock(vendor: string, what: UnreadNative, options: UnreadOptions): Extract<AgBlock, { type: "provider-raw" }> {
  if (options.carryOriginal !== true) return { type: "provider-raw", vendor, raw: { ...unreadNotice(what, options) } as JsonValue, partial: true };
  const names = new Set(options.leaveOut);
  return { type: "provider-raw", vendor, raw: cleaned(without(reduced(what.original, options).whole, names), options) };
}

/**
 * What a package knows of one kind of frame that it passes on: `"plain"` for a member that holds a text, a number, a boolean,
 * `null` or a list of these, `true` for one that goes out whole, a list for one whose own members are known, and a list in
 * brackets for an array of such.
 *
 * Give `true` only for what the app, a model or a tool put there, however it looks: that is theirs. A member of theirs has
 * a name that they chose, and such a name is never told. For a framework's own member `true` would let an object out that
 * nobody has read, should one ever stand there; that is what `"plain"` is for.
 *
 * @beta
 */
export type KnownMembers = true | "plain" | readonly [KnownMembers] | { readonly [name: string]: KnownMembers };

/**
 * What {@link memberFilter} gives for one frame.
 *
 * @beta
 */
export interface FilteredMembers {
  value: JsonValue;
  /** One for each name that this run has not told yet, for an `ext.<vendor>.unparsed` event each. */
  notices: readonly AgUnreadNotice[];
}

/** What holds for one call of a {@link memberFilter}.
 *
 * @beta
 */
export interface FilterOptions {
  /** `stay`: this bag's unlisted members stay whole. */
  unlisted?: "name" | "stay";
  /** The limit of the event that the frame stands in. The filter is for a whole run, so it can't have one itself. */
  limit?: ReadLimit;
}

/** More names than any framework adds; above that a frame is a map that somebody fills, and its names are not told. */
const MOST_NAMES = 200;

/**
 * For a frame whose content is a framework's or a provider's, and that a package passes on as it is: a member that the
 * package doesn't know is not in it, and a notice tells its name. With `carryOriginal` it stays in its place, in every frame
 * that has it, less known forms of keys and what `reduce` and `hide` take out; the notice still tells the name alone. A name
 * inside a member stands behind that member's: `usage.new_part`.
 *
 * One filter is for one run: a name is told once for each kind of frame. `unlisted: "stay"` is for a bag of a provider
 * that the package doesn't know, where one of the members may have to go back to it unchanged: nothing is taken out then,
 * and nothing is told.
 *
 * A known member that holds a text or something else where its own members should be is treated the same, with the reason
 * `malformed`; so is one with an object where a plain value should be. A number, a boolean and `null` stay.
 *
 * @beta
 */
export function memberFilter(options: UnreadOptions): (frame: string, value: JsonValue, known: KnownMembers, more?: FilterOptions) => FilteredMembers {
  const told = new Set<string>();
  return (frame, value, known, { unlisted, limit } = {}) => {
    const notices: AgUnreadNotice[] = [];
    if (unlisted === "stay") return { value, notices };
    const own = limit === undefined ? options : { ...options, limit };
    const names = new Set(options.leaveOut);
    const leave = (path: string, last: string, original: JsonValue, reason: "unknown" | "malformed", beside?: { readonly [k: string]: JsonValue }): JsonValue | undefined => {
      const key = `${frame}\n${path}`;
      if (!told.has(key) && told.size < MOST_NAMES) {
        told.add(key);
        notices.push(unreadNotice({ unit: "member", reason, name: path.length <= 64 ? path : last, original }, { ...own, carryOriginal: false }));
      }
      // A name that is a key itself can't stay, whatever it holds.
      if (options.carryOriginal !== true || publicErrorText(last) !== last) return undefined;
      // What stands beside it can say what it is: a value next to a name like "password", for example.
      const around = beside === undefined ? [] : Object.entries(beside).filter(([k, x]) => k !== "__proto__" && (typeof x !== "object" || x === null));
      const shown = hidden(without(reduced({ ...Object.fromEntries(around), [last]: original }, own).whole, names), own);
      const kept = publicNative(shown, own);
      if (!isObject(kept) || !isObject(shown) || !Object.hasOwn(shown, last)) return undefined;
      return kept[Object.hasOwn(kept, last) ? last : publicNames(shown)(last)];
    };
    const read = (v: JsonValue, by: KnownMembers, path: string, last: string, beside?: { readonly [k: string]: JsonValue }): JsonValue | undefined => {
      if (by === true || v === null || typeof v === "number" || typeof v === "boolean") return v;
      if (by === "plain") {
        if (typeof v === "string" || (Array.isArray(v) && !v.some((x) => typeof x === "object" && x !== null))) return v;
        return leave(path, last, v, "malformed", beside);
      }
      if (Array.isArray(by)) return Array.isArray(v) ? v.map((x) => read(x, by[0] as KnownMembers, path, last)).filter((x) => x !== undefined) : leave(path, last, v, "malformed", beside);
      if (!isObject(v)) return leave(path, last, v, "malformed", beside);
      const out: { [k: string]: JsonValue } = {};
      const nameIn = publicNames(v);
      for (const [k, x] of Object.entries(v)) {
        if (k === "__proto__") continue;
        const at = path === "" ? k : `${path}.${k}`;
        const isKnown = Object.hasOwn(by, k);
        const kept = isKnown ? read(x, (by as { readonly [name: string]: KnownMembers })[k]!, at, k, v) : leave(at, k, x, "unknown", v);
        if (kept !== undefined) out[isKnown ? k : nameIn(k)] = kept;
      }
      return out;
    };
    return { value: read(value, known, "", "") ?? {}, notices };
  };
}

/** `broken`: something in it could not be read at all, or is no JSON, and has something else in its place. */
function reduced(original: unknown, options: UnreadOptions): { whole: JsonValue; broken: boolean } {
  const { value, issues } = toJsonValueSafeWithIssues(original, { errorMessages: options.carryErrorText });
  return { whole: options.reduce === undefined ? value : options.reduce(value), broken: issues.some(({ kind }) => kind !== "bigint") };
}

const hidden = (whole: JsonValue, { hide }: UnreadOptions): JsonValue => (hide === undefined ? whole : hide(whole));
const cleaned = (whole: JsonValue, options: UnreadOptions): JsonValue => publicNative(hidden(whole, options), options);

function without(v: JsonValue, names: ReadonlySet<string>): JsonValue {
  if (Array.isArray(v)) return v.map((x) => without(x, names));
  return isObject(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "__proto__" && !names.has(k)).map(([k, x]) => [k, without(x, names)])) : v;
}

/** `clean` with only those values that `whole` has at the same place. `shown`: what `clean` was made of, so that a name is found again. */
function onlyOf(clean: JsonValue | undefined, shown: JsonValue | undefined, whole: JsonValue, names: ReadonlySet<string>, lost: { any: boolean }): JsonValue | undefined {
  const no = (): undefined => {
    lost.any = true;
    return undefined;
  };
  if (Array.isArray(whole)) {
    if (!Array.isArray(clean) || !Array.isArray(shown) || clean.length !== whole.length) return no();
    const entries = whole.map((x, i) => onlyOf(clean[i], shown[i], x, names, lost));
    return entries.some((x) => x === undefined) ? undefined : (entries as JsonValue[]);
  }
  if (!isObject(whole)) return clean === whole ? whole : no();
  if (!isObject(clean) || !isObject(shown)) return no();
  const out: { [k: string]: JsonValue } = {};
  const nameOf = publicNames(shown);
  for (const [k, x] of Object.entries(whole)) {
    if (k === "__proto__") continue;
    // A name that can't go out is no reason to lose the member.
    const name = Object.hasOwn(clean, k) ? k : nameOf(k);
    const isThere = !names.has(k) && Object.hasOwn(shown, k) && Object.hasOwn(clean, name);
    const kept = isThere ? onlyOf(clean[name], shown[k], x, names, lost) : no();
    if (name !== k) lost.any = true;
    if (kept !== undefined) out[name] = kept;
  }
  return out;
}
