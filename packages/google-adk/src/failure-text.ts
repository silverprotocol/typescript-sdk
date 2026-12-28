/**
 * failure-text.ts: what the wire says about a failure. The words of ADK, of a
 * runtime or of a provider can repeat what a request held, so they stay on
 * the server unless the app asks for them (`carryErrorText`). A fixed text and the
 * code go out in their place.
 *
 * This module knows the places where ADK writes such words: an event's error
 * message, the result of a tool that failed, and the plugins and tools of ADK that
 * report a failure in a form of their own. What an app or a tool writes in words
 * and members of its own can't be recognised.
 */
import { failureOf, publicErrorCode, publicErrorText, publicNative, REQUEST_FAILED, TOOL_FAILED, type JsonValue, type ReadLimit } from "@silverprotocol/core";
import { isJsonObject } from "./json-guards.js";

type Obj = { readonly [k: string]: JsonValue };

export const ADK_REJECTION_ERRORS: ReadonlySet<string> = new Set([
  "This tool call is rejected.",
  "Tool call rejected from confirmation flow.",
]);
export const ADK_POLICY_REJECTION_PREFIX = "This tool call is rejected by policy engine.";
export const ADK_CONFIRMATION_PENDING_ERROR = "This tool call requires confirmation, please approve or reject.";

/** The fixed statements of spec §8.0 items 35 and 36. */
export const UNCODED_ERROR_STATEMENT = "ADK reported an error message without an error code. The message is left out.";
export const RELAY_FAILURE_STATEMENT = "ADK reported that a call to a remote agent failed. The message is left out.";

/** ADK's own sentences that name nothing but a number: they stay as they are. */
const FIXED_SENTENCES: ReadonlySet<string> = new Set([
  ...ADK_REJECTION_ERRORS,
  ADK_CONFIRMATION_PENDING_ERROR,
  UNCODED_ERROR_STATEMENT,
  RELAY_FAILURE_STATEMENT,
  "Invocation was aborted by client.",
  "Inline script execution was not confirmed and was rejected.",
]);
const CALL_LIMIT = /^Max number of llm calls limit of \d{1,16} exceeded$/;
const isFixedSentence = (text: string): boolean => FIXED_SENTENCES.has(text) || CALL_LIMIT.test(text);

/** The text that goes out for one ADK, a runtime or a provider worded. */
export function failureText(what: "request" | "tool", text: string, code: unknown, carry: boolean): string {
  if (text === "" || isFixedSentence(text)) return text;
  return failureOf(what, { text, code }, carry).message;
}

/** Replaced texts by what stands in for them, so that an exact copy is found again: a
 *  text keeps its first one, and past the limit the oldest goes. */
const KNOWN_LIMIT = 64;
export function rememberReplaced(known: Map<string, string>, text: string, by: string): void {
  if (text === by || text === "" || known.has(text)) return;
  known.set(text, by);
  if (known.size > KNOWN_LIMIT) for (const oldest of known.keys()) { known.delete(oldest); break; }
}

const ERROR_MEMBERS: ReadonlySet<string> = new Set(["error", "errorMessage", "error_message"]);

/** A copy outside a member named for an error counts from this length on: a shorter text can be an ordinary value
 *  that a failure and the app both use ("No results"). */
const COPY_LENGTH = 40;

/** A value without exact copies of the replaced texts. A short one loses only known forms of keys, and in a tool's
 *  result only the members named for an error are read. The value itself when it holds none. */
export function withoutCopies(value: JsonValue, known: ReadonlyMap<string, string>, inResult: boolean, key?: string): JsonValue {
  if (known.size === 0) return value;
  if (typeof value === "string") {
    const by = known.get(value);
    if (by === undefined || isFixedSentence(value)) return value;
    if (key === undefined || !ERROR_MEMBERS.has(key)) {
      if (inResult) return value;
      if (value.length < COPY_LENGTH) return publicErrorText(value);
    }
    return value.startsWith(ADK_POLICY_REJECTION_PREFIX) ? ADK_POLICY_REJECTION_PREFIX : by;
  }
  return mapValues(value, (v, k) => withoutCopies(v, known, inResult, k ?? key));
}

/** The members or entries of a value, each mapped; the value itself when nothing changed. */
function mapValues(value: JsonValue, f: (v: JsonValue, key: string | undefined) => JsonValue | undefined): JsonValue {
  if (Array.isArray(value)) {
    const out = value.map((v) => f(v, undefined) ?? null);
    return out.some((v, i) => v !== value[i]) ? out : value;
  }
  if (!isJsonObject(value)) return value;
  let changed = false;
  const out: Array<[string, JsonValue]> = [];
  for (const [k, v] of Object.entries(value)) {
    const next = f(v, k);
    if (next !== v) changed = true;
    if (next !== undefined) out.push([k, next]);
  }
  return changed ? Object.fromEntries(out) : value;
}

/** Members that hold a file's bytes, and members that hold an address: a link keeps what signs it. */
const BYTES: ReadonlySet<string> = new Set(["data", "blob"]);
const ADDRESSES: ReadonlySet<string> = new Set(["uri", "url", "fileUri", "resourceUri"]);

/** Every text in what a tool itself says about its failure, without known forms of keys. */
function cleaned(value: JsonValue, key?: string): JsonValue {
  if (typeof value === "string") {
    if (key !== undefined && BYTES.has(key) && /^[A-Za-z0-9+/=\r\n]{64,}$/.test(value)) return value;
    if (key !== undefined && ADDRESSES.has(key) && /^[a-z][\w+.-]*:\S+$/i.test(value)) return value.replace(/^([a-z][\w+.-]*:\/\/)[^\s/?#]*@/i, "$1[removed]@");
    return publicErrorText(value);
  }
  return mapValues(value, (v, k) => cleaned(v, k ?? key));
}

const RETRY_PLUGIN = "ERROR_HANDLED_BY_REFLECT_AND_RETRY_PLUGIN";
/** The tool ADK's retry plugin for the model calls itself: the model's failure is in the call's arguments. */
const MODEL_RETRY_TOOL = "adk_handle_model_error";

/** How one normalizer treats failures. */
export interface FailureRules {
  /** The option `carryErrorText`. */
  readonly carry: boolean;
  /** The texts replaced so far. */
  readonly known: Map<string, string>;
}

/** Exactly these members: the forms in which two of ADK's own tools report a failure of theirs. */
function isOwnToolFailure(response: Obj, status: string, text: string): boolean {
  return response["status"] === status && typeof response[text] === "string" && Object.keys(response).length === 2;
}

/** A function response as it may go out. Whether it reads as failed or refused doesn't change. */
export function publicResponse(response: JsonValue, rules: FailureRules, what: "request" | "tool" = "tool"): JsonValue {
  if (!isJsonObject(response)) return response;
  // An MCP server's own answer.
  if (response["isError"] === true) return cleaned(response);
  const code = response["error_code"] ?? response["errorCode"];
  const replaced = (text: JsonValue): JsonValue => {
    if (typeof text !== "string") return text;
    const by = failureText(what, text, code, rules.carry);
    rememberReplaced(rules.known, text, by);
    return by;
  };
  // As classifyFunctionResponse reads it: these values, and ADK's pending text, are no failure.
  const failed = ![undefined, null, false, 0, "", ADK_CONFIRMATION_PENDING_ERROR].some((none) => response["error"] === none);
  if (response["response_type"] === RETRY_PLUGIN)
    return mapValues(response, (v, k) => (k === "error_details" || k === "reflection_guidance" ? replaced(v) : k === "error_type" ? publicErrorCode(v) : v));
  if (isOwnToolFailure(response, "ERROR", "error_details") || isOwnToolFailure(response, "error", "error_message"))
    return mapValues(response, (v, k) => (k === "status" ? v : replaced(v)));
  return mapValues(response, (v, k) => {
    if (k !== "error") return failed ? cleaned(v, k) : v;
    // A policy's reason is the app's own text; ADK's opening sentence stays, and with it the outcome.
    if (typeof v === "string" && v.startsWith(ADK_POLICY_REJECTION_PREFIX))
      return `${ADK_POLICY_REJECTION_PREFIX}${publicErrorText(v.slice(ADK_POLICY_REJECTION_PREFIX.length))}`;
    if (typeof v !== "object" || v === null) return replaced(v);
    if (rules.carry) return cleaned(v);
    const text = isJsonObject(v) ? (v["message"] ?? "") : "";
    if (typeof text === "string") rememberReplaced(rules.known, text, TOOL_FAILED);
    const own = isJsonObject(v) ? publicErrorCode(v["code"]) : undefined;
    return { message: what === "tool" ? TOOL_FAILED : REQUEST_FAILED, ...(own !== undefined ? { code: own } : {}) };
  });
}

/** Members whose content belongs to the app or the model, whatever its names. */
const APP_DATA: ReadonlySet<string> = new Set(["args", "output", "stateDelta", "state_delta", "agentState", "agent_state", "customMetadata", "custom_metadata", "text"]);

/** A value with every function response in it, in either spelling, as publicResponse gives it, and the
 *  arguments of ADK's own model-retry call without the model's failure. */
export function withPublicResponses(value: JsonValue, rules: FailureRules): JsonValue {
  return mapValues(value, (v, k) => {
    if (k !== undefined && APP_DATA.has(k)) return v;
    if ((k === "functionResponse" || k === "function_response") && isJsonObject(v)) {
      const what = v["name"] === MODEL_RETRY_TOOL ? "request" : "tool";
      return mapValues(v, (r, m) => (m === "response" && r !== undefined ? publicResponse(r, rules, what) : r));
    }
    if ((k === "functionCall" || k === "function_call") && isJsonObject(v))
      return v["name"] === MODEL_RETRY_TOOL ? mapValues(v, (args, m) => (m === "args" && args !== undefined ? publicResponse(args, rules, "request") : args)) : v;
    if ((k === "codeExecutionResult" || k === "code_execution_result") && isJsonObject(v) && typeof v["outcome"] === "string" && v["outcome"] !== "OUTCOME_OK")
      return mapValues(v, (text, m) => (m === "output" && typeof text === "string" ? publicErrorText(text) : text));
    return typeof v === "object" && v !== null ? withPublicResponses(v, rules) : v;
  });
}

/** A native event or part that the facet carries whole because it can't read it,
 *  after the facet's own reductions: core's publicNative, which goes by the names
 *  in it. What the facet has said already, and ADK's own sentences, stay.
 *  `limit` is the event's own: all pieces of one event share it, so that many cost no more than one. */
export function unreadNative(native: JsonValue, carry: boolean, limit?: ReadLimit): JsonValue {
  return publicNative(native, {
    ...(limit !== undefined ? { limit } : {}),
    carryErrorText: carry,
    ownError: (error) => (typeof error === "string" && (error.trim() === "" || isFixedSentence(error) || error.startsWith(ADK_POLICY_REJECTION_PREFIX)) ? error : undefined),
  });
}
