/**
 * not-all-shown.ts: a question for an approval says when the call has arguments that no event of this package holds. The tool
 * gets them all the same, so the person who is asked has to know. Never what they are, nor why.
 */
import { JSON_SAFE_MAX_DEPTH_MARK, type JsonValue, NOT_ALL_SHOWN, toJsonValueSafe } from "@silverprotocol/core";
import { isAdkOauthStateKey } from "./auth-objects.js";
import { isJsonObject } from "./json-guards.js";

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

/** Whether the copy of a value that events can hold lacks one of its members or values: a number without a form in JSON,
 *  a member that can't be read, or one that has no form as data. A member without a value is nothing to miss. */
function isMissingIn(copy: JsonValue, value: unknown): boolean {
  const rest: [unknown, unknown][] = [[value, copy]];
  for (let pair = rest.pop(); pair !== undefined; pair = rest.pop()) {
    const [one, shown] = pair;
    if (typeof one !== "object" || one === null) {
      if (one !== shown && String(one) !== shown) return true;
      continue;
    }
    if (typeof shown !== "object" || shown === null) {
      // A date, for example, is shown as its text.
      if (typeof shown === "string" && typeof Reflect.get(one, "toJSON") === "function") continue;
      return true;
    }
    // A map or an error, for example, holds more than its members say.
    if (!["[object Object]", "[object Array]"].includes(Object.prototype.toString.call(one))) return true;
    for (const name of Object.keys(one)) {
      const inner: unknown = Reflect.get(one, name);
      if (inner === undefined) continue;
      if (Array.isArray(one) && !/^\d+$/.test(name)) return true; // written as JSON, a list has its entries alone
      rest.push([inner, Object.hasOwn(shown, name) ? Reflect.get(shown, name) : undefined]);
    }
  }
  return false;
}
/** Whether a value is made of what JSON has and nothing else, each object once: then its copy holds all of it. */
function isPlainData(value: unknown): boolean {
  const seen = new Set<object>();
  const rest: unknown[] = [value];
  while (rest.length > 0) {
    const one = rest.pop();
    if (one === null || typeof one === "string" || typeof one === "boolean" || (typeof one === "number" && Number.isFinite(one))) continue;
    if (typeof one !== "object" || seen.has(one)) return false;
    const proto: unknown = Object.getPrototypeOf(one);
    if ((proto !== Object.prototype && proto !== Array.prototype) || "toJSON" in one) return false;
    // A gap, or a member with a name.
    if (Array.isArray(one) && Object.keys(one).length !== one.length) return false;
    seen.add(one);
    for (const inner of Object.values(one)) rest.push(inner);
  }
  return true;
}
/** Whether events can hold a call's arguments only in part. One that throws as it is read is missing: no event holds it. The
 *  copy costs as much as the event's own, so it is made only for what is not plain data. */
function isPartlyShown(args: unknown): boolean {
  if (args === undefined) return false;
  try {
    return !isPlainData(args) && isMissingIn(toJsonValueSafe(args), args);
  } catch {
    return true;
  }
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
/** Stands on a native that {@link withUnshownRequests} has read, and never leaves the package. */
export const UNSHOWN = "silverprotocol:unshown";
const member = (v: unknown, name: string): unknown => (typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined);

/** The native with the ids, in {@link UNSHOWN}, of the calls with an argument that events can't hold, and of the requests for an approval
 *  of such a call. It reads ADK's own event, before core copies it. Never throws. */
export function withUnshownRequests(native: unknown, request: string): unknown {
  try {
    const parts = member(member(native, "content"), "parts");
    if (!Array.isArray(parts)) return native;
    const ids = parts.flatMap((part: unknown) => {
      const call = member(part, "functionCall");
      const args = member(call, "args");
      if (member(call, "name") !== request) return isPartlyShown(args) ? [String(member(call, "id"))] : [];
      const waiting = member(args, "originalFunctionCall") ?? member(args, "original_function_call");
      const given = member(waiting, "args");
      return isPartlyShown(given) || (isOfRemoteAgent(native) && holdsRoundedNumber(given)) ? [String(member(call, "id"))] : [];
    });
    return ids.length === 0 ? native : { ...(native as object), [UNSHOWN]: ids };
  } catch {
    return native; // a live object can throw when it is read; core deals with it
  }
}

/** Whether the card of a call lacks a part of its arguments. `event`: a copy of a native that {@link withUnshownRequests} has read. Core
 *  cuts what lies too deep in a whole event, so the arguments are read at their place in one. */
export function isCardPartial(event: JsonValue, { id, args }: { id: string; args: JsonValue }): boolean {
  const marked = isJsonObject(event) ? event[UNSHOWN] : undefined;
  return (Array.isArray(marked) && marked.includes(id)) || holdsUnshown(toJsonValueSafe({ content: { parts: [{ functionCall: { args } }] } }));
}

/** What a question says: its own words, and the sentence after them. */
export const withNotice = (own: string | undefined): string => {
  const words = withoutNotice(own);
  return words === undefined || words === "" ? NOT_ALL_SHOWN : `${words}\n${NOT_ALL_SHOWN}`;
};
/** The own words of a question alone. */
export const withoutNotice = (message: string | undefined): string | undefined =>
  message === NOT_ALL_SHOWN ? undefined : message?.endsWith(`\n${NOT_ALL_SHOWN}`) === true ? message.slice(0, -NOT_ALL_SHOWN.length - 1) : message;
