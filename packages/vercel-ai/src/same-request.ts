/**
 * same-request.ts: whether two requests for approval ask for the same thing. A person says yes to an action, and its
 * arguments belong to it.
 */

/** The longest writing that is kept for an id. The ids are kept as long as the normalizer lives. */
export const REQUEST_CHARS = 16_384;
const DEPTH = 200;

/** What can't be compared: too large, too deep, or not writable as JSON. */
class Incomparable extends Error {}

/**
 * The call, its tool and its input, written in one way: the members of an object in a fixed order, so that another order is no
 * other request. The writing itself and no digest of it, because a model writes the input. `undefined` if it can't be
 * compared; such a request counts as another one than any other.
 */
export function writtenRequest(call: { readonly [k: string]: unknown } | undefined): string | undefined {
  let left = REQUEST_CHARS;
  const take = (text: string): string => {
    left -= text.length;
    if (left < 0) throw new Incomparable();
    return text;
  };
  const write = (v: unknown, depth: number): string => {
    if (depth > DEPTH) throw new Incomparable();
    if (v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return take(JSON.stringify(v));
    if (typeof v === "string") {
      if (v.length > left) throw new Incomparable(); // before it is written: that takes time
      return take(JSON.stringify(v));
    }
    if (typeof v !== "object" || v === null) throw new Incomparable();
    if (Array.isArray(v)) {
      if (v.length > left) throw new Incomparable();
      const items: string[] = [];
      for (let i = 0; i < v.length; i++) items.push(write(v[i], depth + 1) + take(","));
      return take("[") + items.join("") + take("]");
    }
    const proto: unknown = Object.getPrototypeOf(v);
    if ((proto !== Object.prototype && proto !== null) || typeof (v as { toJSON?: unknown }).toJSON === "function") throw new Incomparable();
    const names = Object.keys(v);
    if (names.length > left) throw new Incomparable();
    const members: string[] = [];
    for (const name of names.sort()) {
      const member = (v as { readonly [k: string]: unknown })[name];
      if (member !== undefined) members.push(write(name, depth) + take(":") + write(member, depth + 1) + take(",")); // JSON has no such member
    }
    return take("{") + members.join("") + take("}");
  };
  try {
    return write([call?.["toolCallId"], call?.["toolName"], call?.["input"]], 0);
  } catch {
    return undefined; // also a member that throws when it is read
  }
}
