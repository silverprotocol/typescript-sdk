/**
 * input-check.ts — the reference AgInput receiver check (draft.4 §0.2,
 * §10 item 29: an input that fails is rejected whole, classed unknown-value,
 * malformed or major-mismatch).
 *
 * A receiver passes unknown object fields through untouched, and REJECTS THE
 * WHOLE INPUT, before acting on any part of it, when the input fails this
 * specification's schema in any way other than an unknown field. The
 * rejection names ONE path and ONE class:
 *
 * - `major-mismatch`, at `["version"]`: `version` differs in MAJOR (§12);
 * - `unknown-value`: the value at the path is a STRING that the closed set
 *   there does not define (an `AgInput.kind`, an `AgHitlAnswer.status`, a
 *   reasoning `mode`, an `AgBlock` `type`, …). The schema alone cannot tell
 *   this from malformed, so the classifier reads the raw value beside it;
 * - `malformed`: every other failure — a missing value, a value of the wrong
 *   JSON type, a value that breaks a stated constraint, a non-JSON input, or
 *   a `protocol` other than `"agjson"` (it names the protocol; it is not a
 *   closed set). An input that is not a JSON object is malformed at `[]`.
 *
 * Order and scope: `protocol` is judged first, then `version`, then the rest.
 * The `AgInputEnvelope` members are checked whatever the `kind`; a member that
 * only an undefined `kind` would select is not checked, nor any other member of
 * an `AgBlock` whose `type` is undefined. When the rest has both malformed and
 * unknown-value problems, the class is malformed, at the path of the first
 * malformed problem in the reference's order; otherwise the first
 * unknown-value. Inside a plain union, only a branch whose shape fits the
 * value's JSON type is read (a string against an enum branch, an object
 * against an object branch).
 *
 * Cost: the check holds O(depth) state whatever the input's size. Validity is
 * decided by the schema's `validate` (zod >= 4.6.0, which stops at the first
 * failing element); a rejected input is then classed by one walk over the
 * schema beside the raw value, which stops at the first malformed problem.
 *
 * An accepted input comes back as an own-property deep copy of the RAW value,
 * so unknown fields stay intact at every depth (`__proto__` dropped, as
 * ingest). A sender that receives `unknown-value` at a path inside an
 * `AgBlock[]` MAY resend without that element.
 */
import { type AgEarlierInput, AGJSON_VERSION, AgInput, EARLIER_INPUTS, type JsonValue } from "./agjson.js";
import { copyJson } from "./copy-json.js";
import { isJsonValue } from "./wire.js";

export type AgInputCheckCode = "unknown-value" | "malformed" | "major-mismatch" | "not-implemented";

export type AgInputCheck =
  | { ok: true; input: AgInput }
  /** `entries`, with `not-implemented` only: every name in `require` that the receiver does not implement. */
  | { ok: false; code: AgInputCheckCode; path: (string | number)[]; entries?: string[] };

/** What a receiver tells {@link checkAgInput} about itself. */
export interface AgInputCheckOptions {
  /**
   * What it applies whole: the names of an input's members (`"answers"`), and the other names that an input can have in
   * `require`. Without it, an input that requires anything is refused.
   */
  implements?: readonly string[];
}

/** An input of an earlier revision, judged by that revision's own schema. It has no `inputId`: supply one. */
export type AgServedInput = { ok: true; input: AgEarlierInput; revision: string };

type Path = (string | number)[];

/** A schema node, as far as the classifier reads it (zod's public `def`). */
interface Node {
  readonly def: {
    readonly type: string;
    readonly innerType?: Node;
    readonly getter?: () => Node;
    readonly entries?: Record<string, unknown>;
    readonly values?: readonly unknown[];
    readonly element?: Node;
    readonly valueType?: Node;
    readonly shape?: Record<string, Node>;
    readonly checks?: readonly unknown[];
    readonly options?: readonly Node[];
    readonly discriminator?: string;
  };
  safeParse(v: unknown): { success: true } | { success: false; error: { issues: readonly { path: PropertyKey[] }[] } };
}

const MAJOR = AGJSON_VERSION.split(".")[0];
const reject = (code: AgInputCheckCode, path: Path): AgInputCheck => ({ ok: false, code, path });
/** Every top-level member an input of any kind can have. */
const MEMBERS: ReadonlySet<string> = new Set((AgInput.options as readonly { shape: object }[]).flatMap((o) => Object.keys(o.shape)));
const LISTS: ReadonlySet<string> = new Set(["messages", "answers", "results"]);
const accept = (raw: unknown): AgInputCheck => ({ ok: true, input: copyJson(raw as JsonValue) as unknown as AgInput });
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (v: Record<string, unknown>, k: string): unknown => (Object.hasOwn(v, k) ? v[k] : undefined);
const toPath = (p: readonly PropertyKey[]): Path => p.filter((k): k is string | number => typeof k !== "symbol");

/** Thrown to unwind the walk at the first malformed problem. */
const STOP: unique symbol = Symbol("malformed");
type State = { unknown: Path | undefined; unknownCount: number; malformed: Path | undefined };

/** A lazy node's schema, built once (zod's public getter rebuilds it on every read). */
const lazyInner = new WeakMap<Node, Node>();
const inner = (s: Node): Node => {
  let r = lazyInner.get(s);
  if (r === undefined) {
    r = s.def.getter!();
    lazyInner.set(s, r);
  }
  return r;
};

/** Every discriminator value an option of a discriminated union selects. */
const discValues = (o: Node, disc: string): readonly unknown[] =>
  o.def.type === "union" ? o.def.options!.flatMap((x) => discValues(x, disc)) : (o.def.shape![disc]!.def.values ?? []);

/** The members that every kind of an input has: its envelope, by the revision's own schema. */
const sharedMembers = (options: readonly Node[]): [string, Node][] => Object.entries(options[0]!.def.shape!).filter(([k, member]) => options.every((o) => o.def.shape![k] === member));

/** Does a plain-union branch fit the value's JSON type? */
const fits = (s: Node, v: unknown): boolean => {
  switch (s.def.type) {
    case "string": case "enum": return typeof v === "string";
    case "number": return typeof v === "number";
    case "array": return Array.isArray(v);
    case "object": return isObj(v);
    default: return s.safeParse(v).success;
  }
};

/**
 * Walk the schema beside the raw value in the reference's order. Records the
 * first unknown-value; throws STOP at the first malformed problem.
 */
function walk(s: Node, v: unknown, path: Path, st: State): void {
  const def = s.def;
  const malformed = (p: Path): never => {
    st.malformed = p;
    throw STOP;
  };
  switch (def.type) {
    case "optional":
      if (v === undefined) return;
      return walk(def.innerType!, v, path, st);
    case "lazy":
      return walk(inner(s), v, path, st);
    case "enum":
    case "literal": {
      const set = def.type === "enum" ? Object.values(def.entries!) : def.values!;
      if (set.includes(v)) return;
      if (typeof v !== "string") return malformed(path.slice());
      st.unknown ??= path.slice();
      st.unknownCount++;
      return;
    }
    case "array": {
      if (!Array.isArray(v)) return malformed(path.slice());
      for (let i = 0; i < v.length; i++) {
        path.push(i);
        walk(def.element!, v[i], path, st);
        path.pop();
      }
      // A rule on the list itself, such as "not empty".
      if (def.checks !== undefined && def.checks.length > 0 && !s.safeParse(v).success && st.unknown === undefined) return malformed(path.slice());
      return;
    }
    case "record": {
      if (!isObj(v)) return malformed(path.slice());
      // zod's record reads its own enumerable keys in Reflect.ownKeys order (the
      // string keys, then the symbols), skips an own `__proto__`, and rejects an
      // enumerable symbol key: the values come first, then the symbol.
      for (const k of Object.keys(v)) {
        if (k === "__proto__") continue;
        path.push(k);
        walk(def.valueType!, v[k], path, st);
        path.pop();
      }
      if (Object.getOwnPropertySymbols(v).some((k) => Object.prototype.propertyIsEnumerable.call(v, k))) return malformed(path.slice());
      return;
    }
    case "object": {
      if (!isObj(v)) return malformed(path.slice());
      const before = st.unknownCount;
      for (const [k, c] of Object.entries(def.shape!)) {
        path.push(k);
        walk(c, own(v, k), path, st);
        path.pop();
      }
      // An object's refinements run only when its members all pass, so this
      // parse holds a bounded issue list.
      if (def.checks !== undefined && def.checks.length > 0 && st.unknownCount === before) {
        const r = s.safeParse(v);
        if (!r.success) return malformed([...path, ...toPath(r.error.issues[0]?.path ?? [])]);
      }
      return;
    }
    case "union": {
      if (def.discriminator === undefined) {
        const b = def.options!.find((o) => fits(o, v));
        if (b === undefined) return malformed(path.slice());
        return walk(b, v, path, st);
      }
      const disc = def.discriminator;
      if (!isObj(v)) return malformed(path.slice());
      const dv = own(v, disc);
      const opt = def.options!.find((o) => discValues(o, disc).includes(dv));
      if (opt !== undefined) return walk(opt, v, path, st);
      // No option selected: the members only that option would check are not
      // checked, except the envelope under AgInput's kind (judged first).
      if (disc === "kind") {
        for (const [k, member] of sharedMembers(def.options!)) {
          path.push(k);
          walk(member, own(v, k), path, st);
          path.pop();
        }
      }
      if (typeof dv !== "string") return malformed([...path, disc]);
      st.unknown ??= [...path, disc];
      st.unknownCount++;
      return;
    }
    default:
      // A leaf (string, number, boolean, unknown, a JSON value): its own parse.
      if (!s.safeParse(v).success) return malformed(path.slice());
  }
}

/** The class and path of a rejected input, or undefined when the walk finds no problem. */
function classify(raw: unknown, schema: Node): AgInputCheck | undefined {
  const st: State = { unknown: undefined, unknownCount: 0, malformed: undefined };
  try {
    walk(schema, raw, [], st);
  } catch (e) {
    // A throw from the walk (a getter, a schema recursing past the call stack)
    // is a malformed input, never a throw out of the check.
    if (e !== STOP) return reject("malformed", []);
  }
  if (st.malformed !== undefined) return reject("malformed", st.malformed);
  if (st.unknown !== undefined) return reject("unknown-value", st.unknown);
  return undefined;
}

/** zod's `validate` on the schema (zod >= 4.6.0), read at each call. */
const validateOf = (schema: Node): ((v: unknown) => boolean) | undefined => {
  const f = (schema as unknown as { validate?: (v: unknown) => boolean }).validate;
  return typeof f === "function" ? (v) => f.call(schema, v) : undefined;
};

/**
 * Check a received AgInput (draft.4 §0.2). Returns the input, unknown fields
 * intact, or a typed rejection naming one path and one class. It never throws:
 * an input that throws when it is read is malformed.
 *
 * `serves`: earlier revisions whose inputs this receiver takes as well, each
 * exactly as its text has it, out of the names in {@link EARLIER_INPUTS}. An
 * input of any other revision is judged by this one's schema.
 */
export function checkAgInput(raw: unknown, options?: AgInputCheckOptions & { serves?: undefined }): AgInputCheck;
export function checkAgInput(raw: unknown, options: AgInputCheckOptions & { serves: readonly string[] }): AgInputCheck | AgServedInput;
export function checkAgInput(raw: unknown, options: AgInputCheckOptions & { serves?: readonly string[] } = {}): AgInputCheck | AgServedInput {
  try {
    return checkReadable(raw, options);
  } catch {
    return reject("malformed", []);
  }
}

function checkReadable(raw: unknown, { implements: known = [], serves = [] }: AgInputCheckOptions & { serves?: readonly string[] }): AgInputCheck | AgServedInput {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return reject("malformed", []);
  // protocol first: it names the protocol, so anything but "agjson" is not AgJSON at all.
  if (!Object.hasOwn(raw, "protocol") || (raw as { protocol?: unknown }).protocol !== "agjson") return reject("malformed", ["protocol"]);
  // then version: another major is major-mismatch; any other version problem is malformed.
  const version = Object.hasOwn(raw, "version") ? (raw as { version?: unknown }).version : undefined;
  if (typeof version !== "string" || !/^\d+\./.test(version)) return reject("malformed", ["version"]);
  if (version.split(".")[0] !== MAJOR) return reject("major-mismatch", ["version"]);
  if (version !== AGJSON_VERSION && serves.includes(version) && Object.hasOwn(EARLIER_INPUTS, version)) {
    const judged = judge(raw, EARLIER_INPUTS[version] as unknown as Node);
    return judged.ok ? { ok: true, input: judged.input as unknown as AgEarlierInput, revision: version } : judged;
  }
  // then what the sender requires (§3.3): the list itself, what is not implemented, and a member that is not there.
  const require = Object.hasOwn(raw, "require") ? (raw as { require?: unknown }).require : undefined;
  if (require !== undefined) {
    if (!Array.isArray(require) || require.length === 0 || new Set(require).size !== require.length || !require.every((entry) => typeof entry === "string" && entry !== "")) return reject("malformed", ["require"]);
    const entries = (require as string[]).filter((entry) => !known.includes(entry));
    if (entries.length > 0) return { ok: false, code: "not-implemented", path: ["require"], entries };
    // An empty list of these three carries nothing, so there is nothing to require of it.
    const isThere = (entry: string): boolean => Object.hasOwn(raw, entry) && !(LISTS.has(entry) && Array.isArray(own(raw as Record<string, unknown>, entry)) && (own(raw as Record<string, unknown>, entry) as unknown[]).length === 0);
    const absent = (require as string[]).findIndex((entry) => MEMBERS.has(entry) && !isThere(entry));
    if (absent >= 0) return reject("malformed", ["require", absent]);
  }
  return judge(raw, AgInput as unknown as Node);
}

/** The rest of an input, by one revision's schema. */
function judge(raw: object, schema: Node): AgInputCheck {
  if (!isJsonValue(raw)) return reject("malformed", []);
  const validate = validateOf(schema);
  if (validate !== undefined) {
    let valid: boolean;
    try {
      valid = validate(raw);
    } catch {
      return reject("malformed", []);
    }
    if (valid) return accept(raw);
    // Rejected: the walk names the class and path. A rejection the walk
    // cannot place is malformed at [], never an acceptance.
    return classify(raw, schema) ?? reject("malformed", []);
  }
  // zod below 4.6.0 (outside core's declared range) has no `validate`: the
  // walk runs first. A clean walk is almost always a valid input; the parse
  // then decides, and a failure the walk could not place is malformed at [].
  const placed = classify(raw, schema);
  if (placed !== undefined) return placed;
  let parsed: { success: boolean };
  try {
    parsed = schema.safeParse(raw);
  } catch {
    return reject("malformed", []);
  }
  return parsed.success ? accept(raw) : reject("malformed", []);
}
