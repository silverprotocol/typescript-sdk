/**
 * served-results.ts: a tool's result that stands in the assistant's own message. A failed one is read like every other
 * failed result.
 */
import type { JsonValue } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
type Change = (v: JsonValue) => JsonValue;

/** The names of sealed values: a later request returns them, byte for byte. */
const SEALED = /^(?:encrypted[_A-Z].*|signature|thought_?[Ss]ignature)$/s;
/** Every text at any depth, less the sealed values. */
const texts = (v: JsonValue, change: Change): JsonValue =>
  typeof v === "string" ? change(v) : Array.isArray(v) ? v.map((x) => texts(x, change)) : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SEALED.test(k) ? x : texts(x, change)])) : v;
/** The same for an object, whose kind and code stay. */
const allBut = (o: Json, change: Change): Json => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === "type" || k === "error_code" || SEALED.test(k) ? v : texts(v, change)]));

/**
 * The block with a failure's words changed: `clean` for a text whose words stay, and for what a command wrote before it
 * ended with an error; `instead`, where it is given, for the content of a result that is marked as failed, as a whole, and
 * for each text of an error object. Any other block comes back as it is.
 */
export function readServedResult(block: JsonValue, { instead, clean, code }: { readonly instead?: Change | undefined; readonly clean: Change; readonly code: Change }): JsonValue {
  if (!isObject(block) || typeof block["type"] !== "string" || !block["type"].endsWith("tool_result")) return block;
  const content = block["content"];
  if (content === undefined) return block;
  if (isObject(content)) {
    const { type, error_code: error, return_code: end } = content;
    if (error !== undefined || (typeof type === "string" && type.endsWith("_error"))) {
      const read = allBut(content, instead ?? clean);
      return { ...block, content: error === undefined ? read : { ...read, error_code: code(error) } };
    }
    if (typeof end === "number" && end !== 0) return { ...block, content: allBut(content, clean) };
  }
  if (!block["is_error"]) return block;
  return { ...block, content: instead !== undefined ? instead(content) : texts(content, clean) };
}
