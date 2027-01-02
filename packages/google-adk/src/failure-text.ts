/**
 * failure-text.ts: what the wire says about a failure. The words of ADK, of a
 * runtime or of a provider can repeat what a request held, so they go
 * out without known forms of keys, tokens and passwords.
 *
 * This module knows the places where ADK writes such words: an event's error
 * message, the result of a tool that failed, and the plugins and tools of ADK that
 * report a failure in a form of their own. What an app or a tool writes in words
 * and members of its own can't be recognised.
 */
import { addressWithoutLogin, withoutLogins } from "./address-login.js";
import { isLink, publicErrorCode, publicData, publicErrorText, publicFile, publicLink, publicNames, publicNative, publicValues, type JsonValue, type ReadLimit } from "@silverprotocol/core";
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
export function failureText(text: string): string {
  if (text === "" || isFixedSentence(text)) return text;
  return publicErrorText(text);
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

/** Members that hold a file's bytes, and members that hold an address. */
const BYTES: ReadonlySet<string> = new Set(["data", "blob"]);
const ADDRESSES: ReadonlySet<string> = new Set(["uri", "url", "fileUri", "resourceUri"]);

const LOGIN = /^([a-z][\w+.-]*:\/\/)[^\s/?#]*@/i;
const textWithoutLogins = (text: string): string => String(withoutLogins(text));
/** An address without a user name or a password. One at its beginning goes alone, and the rest of the address stays; for any
 *  other, the rule that reads the addresses of a sign-in request says what stays. */
function withoutLoginIn(address: string): string {
  const rest = address.replace(LOGIN, "$1");
  const read = addressWithoutLogin(rest);
  return read === rest ? address.replace(LOGIN, "$1[removed]@") : read;
}

/** An address that holds its content itself. */
const HOLDS_ITS_CONTENT = /^\s*data:/i;

/** One text of a failure. `key`: the name that it stands under. */
function cleanedText(value: string, key: string | undefined): JsonValue {
  const file = publicFile(value, key !== undefined && BYTES.has(key));
  if (file !== undefined) return file;
  // No limit for the event: a long harmless text stays whole.
  if (HOLDS_ITS_CONTENT.test(value)) return publicData(value, { limit: { left: Number.MAX_SAFE_INTEGER } });
  // Of a link, the login first.
  const text = isLink(value, key) ? publicLink(value) : value;
  if (key === undefined || !ADDRESSES.has(key)) return publicErrorText(text);
  // Then as a text: of a failure, what signs a link doesn't go out either.
  return publicErrorText(/^[a-z][\w+.-]*:\S+$/i.test(text) ? withoutLoginIn(text) : textWithoutLogins(text));
}

/** The members of a failure. Where a name says that the value is a secret, a sign stands for the value. */
function withoutSecrets(value: JsonValue): JsonValue {
  if (!isJsonObject(value)) return value;
  const valueOf = publicValues(value);
  return mapValues(value, (v, k) => (k === undefined ? v : valueOf(k, v)));
}

/** The members of a failure, with their names read by core: a tool can list its pages by their addresses. */
function withReadNames(value: JsonValue): JsonValue {
  if (!isJsonObject(value)) return value;
  const nameOf = publicNames(value, { failure: true });
  let changed = false;
  const out = Object.entries(value).map(([name, v]): [string, JsonValue] => {
    const read = nameOf(name);
    if (read !== name) changed = true;
    return [read, v];
  });
  return changed ? Object.fromEntries(out) : value;
}

/** Every text in what a tool itself says about its failure, without known forms of keys. */
function cleaned(value: JsonValue, key?: string): JsonValue {
  if (typeof value === "string") return cleanedText(value, key);
  return withReadNames(mapValues(withoutSecrets(value), (v, k) => cleaned(v, k ?? key)));
}

/** A member that ADK's report is not known to have. */
const unreadMember = (name: string | undefined, value: JsonValue): JsonValue | undefined => {
  const read = unreadNative({ [name ?? ""]: value });
  return isJsonObject(read) ? Object.values(read)[0] : undefined; // its name is read with the others
};
const RETRY_PLUGIN = "ERROR_HANDLED_BY_REFLECT_AND_RETRY_PLUGIN";
/** The tool ADK's retry plugin for the model calls itself: the model's failure is in the call's arguments. */
const MODEL_RETRY_TOOL = "adk_handle_model_error";

/** How one normalizer treats failures. */
export interface FailureRules {
  /** The texts replaced so far. */
  readonly known: Map<string, string>;
}

/** Exactly these members: the forms in which two of ADK's own tools report a failure of theirs. */
function isOwnToolFailure(response: Obj, status: string, text: string): boolean {
  return response["status"] === status && typeof response[text] === "string" && Object.keys(response).length === 2;
}

/** Whether a response has an `error`. As classifyFunctionResponse reads it: these values, and ADK's pending text, are no failure. */
const saysError = (response: Obj): boolean => ![undefined, null, false, 0, "", ADK_CONFIRMATION_PENDING_ERROR].some((none) => response["error"] === none);

/** A function response as it may go out. Whether it reads as failed or refused doesn't change. */
export function publicResponse(response: JsonValue, rules: FailureRules): JsonValue {
  if (!isJsonObject(response)) return response;
  // An MCP server's own answer.
  if (response["isError"] === true) return cleaned(response);
  const replaced = (text: JsonValue): JsonValue => {
    if (typeof text !== "string") return text;
    const by = failureText(text);
    rememberReplaced(rules.known, text, by);
    return by;
  };
  const failed = saysError(response);
  if (response["response_type"] === RETRY_PLUGIN)
    return withReadNames(mapValues(withoutSecrets(response), (v, k) => (k === "error_details" || k === "reflection_guidance" ? replaced(v) : k === "error_type" ? publicErrorCode(v) : k === "response_type" || k === "retry_count" ? v : unreadMember(k, v))));
  if (isOwnToolFailure(response, "ERROR", "error_details") || isOwnToolFailure(response, "error", "error_message"))
    return mapValues(response, (v, k) => (k === "status" ? v : replaced(v)));
  const out = mapValues(failed ? withoutSecrets(response) : response, (v, k) => {
    if (k !== "error") return failed ? cleaned(v, k) : v;
    // A policy's reason is the app's own text; ADK's opening sentence stays, and with it the outcome.
    if (typeof v === "string" && v.startsWith(ADK_POLICY_REJECTION_PREFIX))
      return `${ADK_POLICY_REJECTION_PREFIX}${publicErrorText(v.slice(ADK_POLICY_REJECTION_PREFIX.length))}`;
    if (typeof v !== "object" || v === null) return replaced(v);
    return cleaned(v);
  });
  return failed ? withReadNames(out) : out;
}

/** What a client reads in place of a result that this package can't read. The tool ran, so nobody should take it for a failure and run it again. */
export const UNREADABLE = "The call ran. Only its result can't be shown.";
const FAILURE_UNREADABLE = "The tool call failed. Details can't be shown.";

/** Members whose content belongs to the app or the model, whatever its names. */
const APP_DATA: ReadonlySet<string> = new Set(["args", "output", "stateDelta", "state_delta", "agentState", "agent_state", "customMetadata", "custom_metadata", "text"]);

/** A value with every function response in it, in either spelling, as publicResponse gives it, and the
 *  arguments of ADK's own model-retry call without the model's failure. */
export function withPublicResponses(value: JsonValue, rules: FailureRules): JsonValue {
  return mapValues(value, (v, k) => {
    if (k !== undefined && APP_DATA.has(k)) return v;
    if ((k === "functionResponse" || k === "function_response") && isJsonObject(v)) {
      // What stands beside a failure, in the response or in its parts, is read as a text of it.
      const response = v["response"];
      const failed = isJsonObject(response) && (response["isError"] === true || saysError(response));
      try {
        return mapValues(v, (r, m) => (r === undefined ? r : m === "response" ? publicResponse(r, rules) : m === "parts" && failed ? cleaned(r) : r));
      } catch {
        // One result that can't be read is lost alone: the others in the event go out.
        const { parts: _parts, ...rest } = v;
        return { ...rest, response: { error: FAILURE_UNREADABLE } };
      }
    }
    if ((k === "functionCall" || k === "function_call") && isJsonObject(v))
      return v["name"] === MODEL_RETRY_TOOL ? mapValues(v, (args, m) => (m === "args" && args !== undefined ? publicResponse(args, rules) : args)) : v;
    if ((k === "codeExecutionResult" || k === "code_execution_result") && isJsonObject(v) && typeof v["outcome"] === "string" && v["outcome"] !== "OUTCOME_OK")
      return mapValues(v, (text, m) => (m === "output" && typeof text === "string" ? publicErrorText(text) : text));
    return typeof v === "object" && v !== null ? withPublicResponses(v, rules) : v;
  });
}

/** A native event or part that the facet carries whole because it can't read it,
 *  after the facet's own reductions: core's publicNative, which goes by the names
 *  in it. What the facet has said already, and ADK's own sentences, stay.
 *  `limit` is the event's own: all pieces of one event share it, so that many cost no more than one. */
export function unreadNative(native: JsonValue, limit?: ReadLimit): JsonValue {
  return publicNative(native, {
    ...(limit !== undefined ? { limit } : {}),
    ownError: (error) => (typeof error === "string" && (error.trim() === "" || isFixedSentence(error) || error.startsWith(ADK_POLICY_REJECTION_PREFIX)) ? error : undefined),
  });
}
