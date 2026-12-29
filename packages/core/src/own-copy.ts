/**
 * own-copy.ts: the copy that the guard takes of every native, in one pass. Not exported from the package.
 */
import type { JsonValue } from "./agjson.js";
import { isJsonValue, JSON_SAFE_MAX_DEPTH, type JsonSafeOptions, toJsonValue, toJsonValueSafe } from "./wire.js";

const NOT_PLAIN = Symbol("not plain");
const put = (out: object, name: string, value: JsonValue): void => void Object.defineProperty(out, name, { value, enumerable: true, writable: true, configurable: true });
/**
 * A deep copy of a value that is already plain JSON, by the rules of {@link isJsonValue} and in the same pass, or
 * {@link NOT_PLAIN}. It equals the JSON round-trip of the value: every container is new and ordinary, a member named
 * `__proto__` is a member, and each place is read once. `ordinaryOnly`: an object without a prototype isn't plain.
 */
function plainCopy(v: unknown, ordinaryOnly: boolean): JsonValue | typeof NOT_PLAIN {
  const ancestors: object[] = [];
  const copy = (x: unknown): JsonValue | typeof NOT_PLAIN => {
    if (typeof x === "string" || typeof x === "boolean" || x === null) return x;
    if (typeof x === "number") return Number.isFinite(x) && !Object.is(x, -0) ? x : NOT_PLAIN;
    if (typeof x !== "object") return NOT_PLAIN; // undefined, function, symbol, bigint
    if (ancestors.length >= JSON_SAFE_MAX_DEPTH || ancestors.includes(x)) return NOT_PLAIN;
    // An array can have one too, and JSON asks it.
    if (typeof (x as { toJSON?: unknown }).toJSON === "function") return NOT_PLAIN;
    const proto: unknown = Object.getPrototypeOf(x);
    ancestors.push(x);
    if (Array.isArray(x)) {
      if (ordinaryOnly && proto !== Array.prototype) return NOT_PLAIN;
      const out: JsonValue[] = [];
      for (let i = 0; i < x.length; i++) {
        if (!(i in x)) return NOT_PLAIN;
        const c = copy(x[i]);
        if (c === NOT_PLAIN) return NOT_PLAIN;
        if (out.length in out) put(out, String(out.length), c);
        else out.push(c);
      }
      ancestors.pop();
      return out;
    }
    if (proto !== Object.prototype && (ordinaryOnly || proto !== null)) return NOT_PLAIN;
    const out: { [k: string]: JsonValue } = {};
    for (const k of Object.keys(x)) {
      const c = copy((x as Record<string, unknown>)[k]);
      if (c === NOT_PLAIN) return NOT_PLAIN;
      // A name that a prototype has too, `__proto__` or one with a setter that somebody put there, is never written through it.
      if (k in out) put(out, k, c);
      else out[k] = c;
    }
    ancestors.pop();
    return out;
  };
  try {
    return copy(v);
  } catch {
    return NOT_PLAIN;
  }
}

/**
 * What {@link toJsonValueSafe} gives, as a copy that shares no container with `v`. For the guard, which takes one of every
 * native.
 */
export function ownJsonValue(v: unknown, options: JsonSafeOptions = {}): JsonValue {
  const plain = plainCopy(v, true);
  return plain === NOT_PLAIN ? toJsonValue(toJsonValueSafe(v, options)) : plain;
}
/** The same for a value that has to be plain JSON already: any other one comes back as it is, by reference. */
export function ownIfJsonValue(v: unknown): unknown {
  const plain = plainCopy(v, false);
  if (plain !== NOT_PLAIN) return plain;
  return isJsonValue(v) ? toJsonValue(v) : v; // a list with a `toJSON` of its own
}
