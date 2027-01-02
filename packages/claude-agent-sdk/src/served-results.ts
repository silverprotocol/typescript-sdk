/**
 * served-results.ts: a tool's result that stands in the assistant's own message. A failed one is read like every other
 * failed result.
 */
import { type JsonValue, publicNames, publicValues } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
type Change = (v: JsonValue) => JsonValue;

/** The names of sealed values: a later request returns them, byte for byte. A name that ends like a login's is none. */
const SEALED = /^(?:encrypted[_A-Z].*|signature|thought_?[Ss]ignature)$/s;
const OF_A_LOGIN = /(?:password|passwd|passphrase|secret|token|credentials?|cookie|authorization|api_?key|(?:private|secret|access)_?key)$/i;
/** A name alone proves nothing: the value has to look sealed too, and to be no key. A longer one can hold the form of a key by chance. */
const isSealed = (name: string, v: JsonValue, clean: Change): boolean =>
  SEALED.test(name) && !OF_A_LOGIN.test(name) && typeof v === "string" && /^[\w+/=-]+$/.test(v) && !(v.length <= 300 && clean(v.replace(/={1,2}$/, "")) === "[removed]");
/** The members of a failed result, each name read like a value, and each value by `read`, unless its name says that it is a secret. */
const members = (o: Json, read: (name: string, v: JsonValue) => JsonValue): Json => {
  const named = publicNames(o, { failure: true });
  const valueOf = publicValues(o);
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [named(k), read(k, valueOf(k, v))]));
};
/** Every text at any depth, less the sealed values. */
const texts = (v: JsonValue, change: Change, clean: Change): JsonValue =>
  typeof v === "string" ? change(v) : Array.isArray(v) ? v.map((x) => texts(x, change, clean)) : isObject(v) ? members(v, (k, x) => (isSealed(k, x, clean) ? x : texts(x, change, clean))) : v;
/** The same for an object, whose kind and code stay. */
const allBut = (o: Json, change: Change, clean: Change): Json => members(o, (k, v) => (k === "type" || k === "error_code" || isSealed(k, v, clean) ? v : texts(v, change, clean)));

/** What the API itself puts beside the content: kinds and ids, which go out as they came. */
const OF_THE_BLOCK: ReadonlySet<string> = new Set(["type", "tool_use_id", "is_error", "caller", "cache_control"]);

/**
 * The block with a failure's words changed: `clean` for a text whose words stay, and for what a command wrote before it
 * ended with an error; `instead`, where it is given, for the content of a result that is marked as failed, as a whole, and
 * for each text of an error object. Any other block comes back as it is.
 */
export function readServedResult(block: JsonValue, { instead, clean, code }: { readonly instead?: Change | undefined; readonly clean: Change; readonly code: Change }): JsonValue {
  if (!isObject(block) || typeof block["type"] !== "string" || !block["type"].endsWith("tool_result")) return block;
  const content = block["content"];
  if (content === undefined) return block;
  const failed = (read: JsonValue): Json => members(block, (k, v) => (k === "content" ? read : OF_THE_BLOCK.has(k) ? v : texts(v, clean, clean)));
  if (isObject(content)) {
    const { type, error_code: error, return_code: end } = content;
    if (error !== undefined || (typeof type === "string" && type.endsWith("_error"))) {
      const read = allBut(content, instead ?? clean, clean);
      return failed(error === undefined ? read : { ...read, error_code: code(error) });
    }
    if (typeof end === "number" && end !== 0) return failed(allBut(content, clean, clean));
  }
  if (!block["is_error"]) return block;
  return failed(instead !== undefined ? instead(content) : texts(content, clean, clean));
}
