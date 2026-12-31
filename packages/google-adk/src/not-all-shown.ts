/**
 * not-all-shown.ts: a question for an approval says when the call has arguments that no event of this package holds. The tool
 * gets them all the same, so the person who is asked has to know. Never what they are, nor why.
 */
import { JSON_SAFE_MAX_DEPTH_MARK, type JsonValue } from "@silverprotocol/core";
import { isAdkOauthStateKey } from "./auth-objects.js";
import { isJsonObject } from "./json-guards.js";

export const NOT_ALL_SHOWN = "Not all details of this call can be shown. If you say yes, it runs with those too.";
/** Core cuts a native at 1,000 levels and leaves its mark there. Higher up, the same word is an argument like any other. */
const LEVELS = 900;

/** Whether arguments, as ADK gave them, hold what push() leaves out of every event: a member it never passes on, or what lies
 *  too deep. */
export function holdsUnshown(args: JsonValue, level = 0): boolean {
  if (typeof args === "string") return level > LEVELS && args === JSON_SAFE_MAX_DEPTH_MARK;
  if (Array.isArray(args)) return args.some((one) => holdsUnshown(one, level + 1));
  if (!isJsonObject(args)) return false;
  for (const name in args) if (Object.hasOwn(args, name) && (name === "__proto__" || isAdkOauthStateKey(name) || holdsUnshown(args[name] ?? null, level + 1))) return true;
  return false;
}

/** Whether an argument has no form in JSON, so that no event can hold it as it is. */
function holdsNoJsonNumber(args: unknown): boolean {
  const seen = new Set<object>();
  const rest: unknown[] = [args];
  while (rest.length > 0) {
    const one = rest.pop();
    if (typeof one === "number" && !Number.isFinite(one)) return true;
    if (typeof one !== "object" || one === null || seen.has(one)) continue;
    seen.add(one);
    for (const inner of Object.values(one)) rest.push(inner);
  }
  return false;
}
/** Whether arguments hold a number that can have had more digits: JavaScript rounds a longer one as it reads it, and nothing
 *  tells afterwards. */
function holdsRoundedNumber(args: unknown): boolean {
  const seen = new Set<object>();
  const rest: unknown[] = [args];
  while (rest.length > 0) {
    const one = rest.pop();
    if (typeof one === "number" && (Number.isInteger(one) ? !Number.isSafeInteger(one) : digitsOf(one) > 15)) return true;
    if (typeof one !== "object" || one === null || seen.has(one)) continue;
    seen.add(one);
    for (const inner of Object.values(one)) rest.push(inner);
  }
  return false;
}
const digitsOf = (n: number): number => String(Math.abs(n)).replace(/e.*$/, "").replace(".", "").replace(/^0+/, "").length;
/** Whether ADK's `RemoteA2AAgent` gives an event of a remote agent on. That agent keeps its own call, and runs that one. */
function isOfRemoteAgent(native: unknown): boolean {
  const metadata = member(native, "customMetadata") ?? member(native, "custom_metadata");
  return typeof metadata === "object" && metadata !== null && Object.keys(metadata).some((key) => key.startsWith("a2a:"));
}
/** Stands on a native that {@link withUnshownNumbers} has read, and never leaves the package. */
export const UNSHOWN = "silverprotocol:unshown";
const member = (v: unknown, name: string): unknown => (typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined);

/** The native with the ids of the requests for an approval, in {@link UNSHOWN}, whose call has such an argument. It reads
 *  ADK's own event, before core copies it. Never throws. */
export function withUnshownNumbers(native: unknown, request: string): unknown {
  try {
    const parts = member(member(native, "content"), "parts");
    if (!Array.isArray(parts)) return native;
    const ids = parts.flatMap((part: unknown) => {
      const call = member(part, "functionCall");
      if (member(call, "name") !== request) return [];
      const args = member(call, "args");
      const waiting = member(args, "originalFunctionCall") ?? member(args, "original_function_call");
      const given = member(waiting, "args");
      return holdsNoJsonNumber(given) || (isOfRemoteAgent(native) && holdsRoundedNumber(given)) ? [String(member(call, "id"))] : [];
    });
    return ids.length === 0 ? native : { ...(native as object), [UNSHOWN]: ids };
  } catch {
    return native; // a live object can throw when it is read; core deals with it
  }
}

/** What a question says: its own words, and the sentence after them. */
export const withNotice = (own: string | undefined): string => {
  const words = withoutNotice(own);
  return words === undefined || words === "" ? NOT_ALL_SHOWN : `${words}\n${NOT_ALL_SHOWN}`;
};
/** The own words of a question alone. */
export const withoutNotice = (message: string | undefined): string | undefined =>
  message === NOT_ALL_SHOWN ? undefined : message?.endsWith(`\n${NOT_ALL_SHOWN}`) === true ? message.slice(0, -NOT_ALL_SHOWN.length - 1) : message;
