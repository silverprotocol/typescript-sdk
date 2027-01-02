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
import { addressWithoutLogin, AgEvent, failureOf, isLink, isSealed, publicErrorCode, publicData, publicErrorText, publicFile, publicLink, publicNames, publicNative, publicValues, REQUEST_FAILED, RESULT_UNKNOWN, TOOL_FAILED, type JsonValue, type PublicNativeOptions, withoutLogins } from "@silverprotocol/core";
import { isJsonObject } from "./json-guards.js";

type Obj = { readonly [k: string]: JsonValue };

export const ADK_REJECTION_ERRORS: ReadonlySet<string> = new Set([
  "This tool call is rejected.",
  "Tool call rejected from confirmation flow.",
]);
/** ADK's code for a call that a person refused (SPEC §8.0 item 25 (b)). */
export const ADK_REJECTION_ERROR_CODE = "CONFIRMATION_REJECTED";
/** What this package says for a person's no, where that person's words don't go out. */
export const USER_DECLINED = "The user declined.";
/** How ADK's policy plugin begins a refusal: with a full stop and the policy's reason after it, or going on "due to an unrecognized
 *  policy outcome." (plugins/security_plugin.js, from 2.6.0 on). */
export const ADK_POLICY_REJECTION_PREFIX = "This tool call is rejected by policy engine";
export const ADK_CONFIRMATION_PENDING_ERROR = "This tool call requires confirmation, please approve or reject.";
/** What ADK answers itself, as the result, for a tool that waits for a sign-in; an app can set a text of its own instead
 *  (`DEFAULT_RESPONSE_FOR_AUTH_REQUIRED` in tools/authenticated_function_tool.js and tools/base_authenticated_tool.js). */
export const ADK_SIGN_IN_PENDING_RESULT = "Pending User Authorization.";

const POLICY_SAYS = `${ADK_POLICY_REJECTION_PREFIX}.`;
const NO_KNOWN_OUTCOME = `${ADK_POLICY_REJECTION_PREFIX} due to an unrecognized policy outcome.`;
/** A refusal of ADK's policy plugin: the policy's reason goes with it, and what ADK would say in words not known here doesn't. */
const policyRefusal = (text: string): string =>
  text === NO_KNOWN_OUTCOME ? text : text.startsWith(POLICY_SAYS) ? `${POLICY_SAYS}${publicErrorText(text.slice(POLICY_SAYS.length))}` : POLICY_SAYS;

/** The fixed statements of spec §8.0 items 35 and 36. */
export const UNCODED_ERROR_STATEMENT = "ADK reported an error message without an error code. The message is left out.";
export const RELAY_FAILURE_STATEMENT = "ADK reported that a call to a remote agent failed. The message is left out.";

/** Sentences of ADK and of this package that name nothing but a number: they stay as they are. */
const FIXED_SENTENCES: ReadonlySet<string> = new Set([
  ...ADK_REJECTION_ERRORS,
  ADK_CONFIRMATION_PENDING_ERROR,
  ADK_SIGN_IN_PENDING_RESULT,
  UNCODED_ERROR_STATEMENT,
  RELAY_FAILURE_STATEMENT,
  USER_DECLINED,
  "Invocation was aborted by client.",
  "Inline script execution was not confirmed and was rejected.",
]);
const CALL_LIMIT = /^Max number of llm calls limit of \d{1,16} exceeded$/;
const isFixedSentence = (text: string): boolean => FIXED_SENTENCES.has(text) || CALL_LIMIT.test(text);

/** The text that goes out for one ADK, a runtime or a provider worded. */
export function failureText(what: "request" | "tool", text: string, code: unknown, carry: boolean): string {
  if (text === "" || text === RESULT_UNKNOWN || isFixedSentence(text)) return text;
  return failureOf(what, { text, code }, carry).message;
}

/** Replaced texts by what stands in for them, so that an exact copy is found again: a
 *  text keeps its first one, and past the limit the oldest goes. */
const KNOWN_LIMIT = 64;
/** Whether a text has the form of a code, as `failed`, `http_503` or `ECONNREFUSED`, and not of a key. The same word elsewhere is a
 *  value of its own, so it is no copy. */
const isLikeACode = (text: string): boolean => /^[A-Za-z0-9_-]{1,24}$/.test(text) && publicErrorText(text) === text;
export function rememberReplaced(known: Map<string, string>, text: string, by: string): void {
  if (text === by || text === "" || known.has(text) || isLikeACode(text)) return;
  known.set(text, by);
  if (known.size > KNOWN_LIMIT) for (const oldest of known.keys()) { known.delete(oldest); break; }
}

const ERROR_MEMBERS: ReadonlySet<string> = new Set(["error", "errorMessage", "error_message"]);

/** In the app's shared state, a copy outside a member named for an error counts from this length on: a shorter text can be
 *  an ordinary value that a failure and the app both use ("No results"), and clients compute with the state. */
const COPY_LENGTH = 40;

/** A value without exact copies of the replaced texts. `where` it goes: in what the package carries as it is, every copy is
 *  replaced; in shared state a short one loses only known forms of keys; and in a tool's result only the members named for an
 *  error are read. What Gemini sealed and needs back stays. The value itself when it holds none. */
export function withoutCopies(value: JsonValue, known: ReadonlyMap<string, string>, where: "carried" | "state" | "result", key?: string): JsonValue {
  if (known.size === 0) return value;
  if (typeof value === "string") {
    const by = known.get(value);
    if (by === undefined || isFixedSentence(value)) return value;
    if (key === undefined || !ERROR_MEMBERS.has(key)) {
      if (where === "result" || (key !== undefined && isSealed(key, value))) return value;
      if (where === "state" && value.length < COPY_LENGTH) return publicErrorText(value);
    }
    return value.startsWith(ADK_POLICY_REJECTION_PREFIX) ? POLICY_SAYS : by;
  }
  return mapValues(value, (v, k) => withoutCopies(v, known, where, k ?? key));
}

/** What a server wrote, read: the value itself when nothing in it goes. */
function sameOrRead(value: JsonValue): JsonValue {
  const read = fromServer(value);
  return JSON.stringify(read) === JSON.stringify(value) ? value : read;
}

const METADATA: ReadonlySet<string> = new Set(["_meta", "messageMetadata", "providerMetadata"]);
const OF_EVERY_EVENT: ReadonlySet<string> = new Set(["type", "seq", "id", "turnId", "messageId", "parentId", "threadId"]);
/** An event on its way out, without copies in what it carries as it came: the original in a `provider-raw` block, an event of
 *  this package's own, the metadata, and the token counts by kind that a message's metadata holds. One place for all of them, so that no carried member is forgotten. */
export function withoutCarriedCopies(event: AgEvent, known: ReadonlyMap<string, string>): AgEvent {
  const whole: unknown = event;
  const isMetadata = event.type === "message.metadata";
  if ((known.size === 0 && !isMetadata) || !isJsonObject(whole)) return event;
  const read = (value: JsonValue, key?: string): JsonValue => withoutCopies(value, known, "carried", key);
  const isOwn = event.type.startsWith("ext.");
  const out = mapValues(whole, (value, key) => {
    if (value === undefined || key === undefined) return value;
    if (METADATA.has(key) || (isOwn && !OF_EVERY_EVENT.has(key))) return read(value, key);
    // The kinds of the counts are read like texts, after the copies.
    if (key === "metadata" && isMetadata) return mapValues(value, (v, k) => (v !== undefined && k === "usageDetails" ? sameOrRead(read(v, k)) : v));
    if (key !== "block" || event.type !== "content.block") return value;
    const isRaw = isJsonObject(value) && value["type"] === "provider-raw";
    return mapValues(value, (v, k) => (v !== undefined && k !== undefined && (METADATA.has(k) || (isRaw && k === "raw")) ? read(v, k) : v));
  });
  return out === whole ? event : AgEvent.parse(out);
}

/** What a tool server wrote in a form that this version does not know, as a part of a new kind in its result: whole, less the
 *  members named like a credential and known forms of keys. Its words about a failure are the server's own. */
export const fromServer = (part: JsonValue): JsonValue => publicNative(part, { carryErrorText: true });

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

const RETRY_PLUGIN = "ERROR_HANDLED_BY_REFLECT_AND_RETRY_PLUGIN";
/** The tool ADK's retry plugin for the model calls itself: the model's failure is in the call's arguments. */
const MODEL_RETRY_TOOL = "adk_handle_model_error";

export const isRetryReport = (response: Obj): boolean => response["response_type"] === RETRY_PLUGIN;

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

/** Whether a response's `error` tells of a failure. As classifyFunctionResponse reads it: these values, and ADK's pending text, don't. */
const saysError = (response: Obj): boolean => ![undefined, null, false, 0, "", ADK_CONFIRMATION_PENDING_ERROR].some((none) => response["error"] === none);
/** Whether a response tells of a failure in any form that publicResponse knows. */
const isFailed = (response: JsonValue | undefined): boolean =>
  isJsonObject(response) && (response["isError"] === true || saysError(response) || isRetryReport(response) || isOwnToolFailure(response, "ERROR", "error_details") || isOwnToolFailure(response, "error", "error_message"));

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
  const failed = saysError(response);
  if (isRetryReport(response))
    return withReadNames(mapValues(withoutSecrets(response), (v, k) => (k === "error_details" || k === "reflection_guidance" ? replaced(v) : k === "error_type" ? publicErrorCode(v) : cleaned(v, k))));
  if (isOwnToolFailure(response, "ERROR", "error_details") || isOwnToolFailure(response, "error", "error_message"))
    return mapValues(response, (v, k) => (k === "status" ? v : replaced(v)));
  const out = mapValues(failed ? withoutSecrets(response) : response, (v, k) => {
    if (k !== "error") return failed ? cleaned(v, k) : v;
    // A policy's reason is the app's own text; ADK's opening sentence stays, and with it the outcome.
    if (typeof v === "string" && v.startsWith(ADK_POLICY_REJECTION_PREFIX)) return policyRefusal(v);
    if (typeof v !== "object" || v === null) return replaced(v);
    if (rules.carry) return cleaned(v);
    const text = isJsonObject(v) ? (v["message"] ?? "") : "";
    if (typeof text === "string") rememberReplaced(rules.known, text, TOOL_FAILED);
    const own = isJsonObject(v) ? publicErrorCode(v["code"]) : undefined;
    return { message: what === "tool" ? TOOL_FAILED : REQUEST_FAILED, ...(own !== undefined ? { code: own } : {}) };
  });
  return failed ? withReadNames(out) : out;
}

/** What a client reads in place of a result that this package can't read. The tool ran, so nobody should take it for a failure and run it again. */
export const UNREADABLE = "The call ran. Only its result can't be shown.";

/** Members whose content belongs to the app or the model, whatever its names. */
const APP_DATA: ReadonlySet<string> = new Set(["args", "output", "stateDelta", "state_delta", "agentState", "agent_state", "customMetadata", "custom_metadata", "text"]);

/** A value with every function response in it, in either spelling, as publicResponse gives it, and the
 *  arguments of ADK's own model-retry call without the model's failure. */
export function withPublicResponses(value: JsonValue, rules: FailureRules): JsonValue {
  return mapValues(value, (v, k) => {
    if (k !== undefined && APP_DATA.has(k)) return v;
    if ((k === "functionResponse" || k === "function_response") && isJsonObject(v)) {
      const what = v["name"] === MODEL_RETRY_TOOL ? "request" : "tool";
      // What stands beside a failure, in the response or in its parts, loses known forms of keys.
      const failed = isFailed(v["response"]);
      try {
        return mapValues(v, (r, m) => (r === undefined ? r : m === "response" ? publicResponse(r, rules, what) : m === "parts" && failed ? cleaned(r) : r));
      } catch {
        // One result that can't be read is lost alone: the others in the event go out.
        const { parts: _parts, ...rest } = v;
        return { ...rest, response: { error: failed ? TOOL_FAILED : UNREADABLE } };
      }
    }
    if ((k === "functionCall" || k === "function_call") && isJsonObject(v))
      return v["name"] === MODEL_RETRY_TOOL ? mapValues(v, (args, m) => (m === "args" && args !== undefined ? publicResponse(args, rules, "request") : args)) : v;
    if ((k === "codeExecutionResult" || k === "code_execution_result") && isJsonObject(v) && typeof v["outcome"] === "string" && v["outcome"] !== "OUTCOME_OK")
      return mapValues(v, (text, m) => (m === "output" && typeof text === "string" ? publicErrorText(text) : text));
    return typeof v === "object" && v !== null ? withPublicResponses(v, rules) : v;
  });
}

/** How an error reads in something that the facet can't read: core's publicNative goes by the names in it. What the facet
 *  has said already, and ADK's own sentences, stay. */
export function rulesForUnread(carry: boolean): PublicNativeOptions {
  return {
    carryErrorText: carry,
    ownError: (error) => (typeof error !== "string" ? undefined : error.startsWith(ADK_POLICY_REJECTION_PREFIX) ? policyRefusal(error) : error.trim() === "" || isFixedSentence(error) ? error : undefined),
  };
}
