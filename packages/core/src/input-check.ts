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
import { AGJSON_VERSION, AgInput, AgInputEnvelope, type JsonValue } from "./agjson.js";
import { copyJson } from "./copy-json.js";
import { isJsonValue } from "./wire.js";

export type AgInputCheckCode = "unknown-value" | "malformed" | "major-mismatch";

export type AgInputCheck =
  | { ok: true; input: AgInput }
  | { ok: false; code: AgInputCheckCode; path: (string | number)[] };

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
      if (s === (AgInput as unknown as Node)) walk(AgInputEnvelope as unknown as Node, v, path, st);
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
function classify(raw: unknown): AgInputCheck | undefined {
  const st: State = { unknown: undefined, unknownCount: 0, malformed: undefined };
  try {
    walk(AgInput as unknown as Node, raw, [], st);
  } catch (e) {
    // A throw from the walk (a getter, a schema recursing past the call stack)
    // is a malformed input, never a throw out of the check.
    if (e !== STOP) return reject("malformed", []);
  }
  if (st.malformed !== undefined) return reject("malformed", st.malformed);
  if (st.unknown !== undefined) return reject("unknown-value", st.unknown);
  return undefined;
}

/** zod's `validate` on AgInput (zod >= 4.6.0), read at each call. */
const validateOf = (): ((v: unknown) => boolean) | undefined => {
  const f = (AgInput as unknown as { validate?: (v: unknown) => boolean }).validate;
  return typeof f === "function" ? (v) => f.call(AgInput, v) : undefined;
};

/**
 * Check a received AgInput (draft.4 §0.2). Returns the input, unknown fields
 * intact, or a typed rejection naming one path and one class. It never throws:
 * an input that throws when it is read is malformed.
 */
export function checkAgInput(raw: unknown): AgInputCheck {
  try {
    return checkReadable(raw);
  } catch {
    return reject("malformed", []);
  }
}

function checkReadable(raw: unknown): AgInputCheck {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return reject("malformed", []);
  // protocol first: it names the protocol, so anything but "agjson" is not AgJSON at all.
  if (!Object.hasOwn(raw, "protocol") || (raw as { protocol?: unknown }).protocol !== "agjson") return reject("malformed", ["protocol"]);
  // then version: another major is major-mismatch; any other version problem is malformed.
  const version = Object.hasOwn(raw, "version") ? (raw as { version?: unknown }).version : undefined;
  if (typeof version !== "string" || !/^\d+\./.test(version)) return reject("malformed", ["version"]);
  if (version.split(".")[0] !== MAJOR) return reject("major-mismatch", ["version"]);
  // then the rest.
  if (!isJsonValue(raw)) return reject("malformed", []);
  const validate = validateOf();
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
    return classify(raw) ?? reject("malformed", []);
  }
  // zod below 4.6.0 (outside core's declared range) has no `validate`: the
  // walk runs first. A clean walk is almost always a valid input; the parse
  // then decides, and a failure the walk could not place is malformed at [].
  const placed = classify(raw);
  if (placed !== undefined) return placed;
  let parsed: { success: boolean };
  try {
    parsed = AgInput.safeParse(raw);
  } catch {
    return reject("malformed", []);
  }
  return parsed.success ? accept(raw) : reject("malformed", []);
}
