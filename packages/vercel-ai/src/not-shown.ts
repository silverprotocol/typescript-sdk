/** What a question says when the card of its call doesn't show all that the tool gets. */
import { toJsonValueSafe, type JsonValue } from "@silverprotocol/core";
import { withoutProtoKeys, withoutSignedRequests } from "./failure-text.js";

/** The same words as in every package. They never say what is missing. */
export const NOT_ALL_SHOWN = "Not all details of this call can be shown. If you say yes, it runs with those too.";

/** An object or a list as JSON has it, of any realm. Of anything else, its members don't say all that it holds. */
const isPlain = (v: object): boolean => {
  if (Array.isArray(v)) return true;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === null || (typeof proto === "object" && Object.getPrototypeOf(proto) === null && Object.hasOwn(proto, "hasOwnProperty"));
};

/** Whether a number can be another one than its text said: a whole one that isn't exact any more, or one with more digits than a
 *  number is sure to keep. One that was rounded to fewer digits can't be told. */
const mayBeRounded = (v: number): boolean => (Number.isInteger(v) ? !Number.isSafeInteger(v) : String(v).replace(/e.*|[^\d]/g, "").replace(/^0+/, "").length > 15);

/** Whether `shown`, the copy that clients get, lacks anything of `root`, of whatever kind. A member without a value is nothing
 *  to miss, and what is shown as a text of its own, such as a date, is not missing. `byProvider`:
 *  a number that the SDK may have rounded counts too, since the provider goes by the text that it has itself. */
const isMissing = (root: unknown, shown: JsonValue, byProvider: boolean): boolean => {
  const open: [unknown, unknown][] = [[root, shown]];
  for (let pair = open.pop(); pair !== undefined; pair = open.pop()) {
    const [one, copy] = pair;
    if (typeof one !== "object" || one === null) {
      if (one !== undefined && one !== copy && !(typeof one === "bigint" && String(one) === copy)) return true; // a large integer is shown as its text
      if (byProvider && typeof one === "number" && mayBeRounded(one)) return true;
      continue;
    }
    if (typeof Reflect.get(one, "toJSON") === "function") {
      if (typeof copy !== "string") return true;
      continue;
    }
    if (typeof copy !== "object" || copy === null || !isPlain(one)) return true;
    for (const name of Reflect.ownKeys(one)) {
      if (name === "length" && Array.isArray(one)) continue;
      open.push([Reflect.get(one, name), Object.hasOwn(copy, name) ? Reflect.get(copy, name) : undefined]);
    }
  }
  return false;
};

/** Whether clients get less of these arguments than the tool does. They are compared with what makes the card, so that the two
 *  can't disagree. In doubt, yes. `byProvider`: the provider runs the call. */
export function hidesArguments(input: unknown, byProvider: boolean): boolean {
  if (input === undefined || input === null) return false;
  try {
    return isMissing(input, withoutSignedRequests(withoutProtoKeys(toJsonValueSafe(input))), byProvider);
  } catch {
    return true;
  }
}
