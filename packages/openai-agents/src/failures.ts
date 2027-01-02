/**
 * What a client reads about a failure: every place where this package carries what the SDK,
 * OpenAI or a provider said about one. It goes out without known forms of keys.
 */
import { type JsonValue, publicData, publicErrorCode, publicErrorObject, publicFile, publicNames, publicNative, publicValues, type ReadLimit } from "@silverprotocol/core";

import { failureText } from "./failure-copies.js";
import { isSealed } from "./new-members.js";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The SDK's sentence for a function tool that threw, with what it threw. */
const SDK_SENTENCE = /^An error occurred while (?:running the tool|parsing tool arguments)\. Please try again[^:]{0,40}\. Error: /;

/** The members of an object, each under a name that may go out. `read` gets the name that it came with. */
function members(value: Json, read: (name: string, v: JsonValue) => JsonValue): Json {
  const nameOf = publicNames(value, { failure: true });
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "__proto__").map(([k, v]) => [nameOf(k), read(k, v)]));
}

/** The members of an object that a failed call left: a value that its name calls a secret is replaced before `read` gets it. */
function failedMembers(value: Json, read: (name: string, v: JsonValue) => JsonValue): Json {
  const valueOf = publicValues(value);
  return members(value, (k, v) => read(k, valueOf(k, v)));
}

/** `value` with every text in it without known forms of keys. */
export function cleanTexts(value: JsonValue): JsonValue {
  if (typeof value === "string") return failureText(value);
  if (Array.isArray(value)) return value.map(cleanTexts);
  if (!isObject(value)) return value;
  return members(value, (k, v) => (isSealed(k, v) ? v : cleanTexts(v)));
}

/** A `data:` address, what stands before its bytes read, too. A text in it is as long as it is: nothing of a tool's result is cut. */
const failedData = (address: string): string => publicData(address, { limit: { left: Number.MAX_SAFE_INTEGER } });
/** A text of a failed result: a file in an address or by itself stays a file. */
const cleanOne = (text: string): string => (/^\s*data:/i.test(text) ? failedData(text) : (publicFile(text) ?? failureText(text)));
/** The data beside a failed result's text, each text in it read like that one, an address too. What a provider sealed stays as it was. */
export function cleanData(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(cleanData);
  if (typeof value === "string") return cleanOne(value);
  if (!isObject(value)) return value;
  return failedMembers(value, (k, v) => (isSealed(k, v) ? v : cleanData(v)));
}

/** What no text is: the kind of a part, and a provider's id of a file. */
const STAYS: ReadonlySet<string> = new Set(["type", "fileId", "file_id", "id"]);
/** A file's bytes stand beside their kind. Any other `data` is a text. Those of a text are read, in the form they came in. */
function bytesOf(part: Json): string | undefined {
  const { data, mediaType } = part;
  if (typeof data !== "string" || typeof mediaType !== "string" || !/^[\w+/=\s-]*$/.test(data)) return undefined;
  const read = failedData(`data:${mediaType.split(",")[0]};base64,${data}`);
  return /^data:/i.test(read) ? read.slice(read.indexOf(",") + 1) : "";
}
/** One part of a result that failed, or of a call that did not run: whatever a text in it is for, it is read like the result's own text. */
export function cleanPart(value: JsonValue, name = ""): JsonValue {
  if (Array.isArray(value)) return value.map((one) => cleanPart(one, name));
  if (typeof value === "string") return STAYS.has(name) ? value : cleanOne(value);
  if (!isObject(value)) return value;
  const bytes = bytesOf(value);
  return failedMembers(value, (k, v) => (isSealed(k, v) ? v : k === "data" && bytes !== undefined ? bytes : cleanPart(v, k)));
}

/** The code of a failure, when it is one: a short name without spaces and without a known form of a key. */
export function codeOf(code: unknown): { code?: string } {
  const own = publicErrorCode(code);
  return own === undefined ? {} : { code: own };
}

/** A text of a function tool: the SDK's words about a failure, any other text stays as it is. */
export function functionText(text: string): string {
  return SDK_SENTENCE.test(text) ? failureText(text) : text;
}

/** An entry of a shell result, where a command failed. */
const cleanEntry = (entry: JsonValue): JsonValue =>
  isObject(entry) ? failedMembers(entry, (k, v) => (isSealed(k, v) ? v : k === "stdout" || k === "stderr" ? cleanTexts(v) : cleanData(v))) : cleanTexts(entry);
/** A shell result: a command that failed, or a tool that threw, loses known forms of keys. `failed`: the whole
 *  result reads as a failure, so what its other commands printed loses them too. */
export function shellOutput(output: JsonValue, known: (entry: JsonValue) => JsonValue, failed: boolean): JsonValue {
  if (!Array.isArray(output)) return output;
  return output.map((entry) => {
    const outcome = isObject(entry) && isObject(entry["outcome"]) ? entry["outcome"] : undefined;
    return !failed && (outcome === undefined || (outcome["type"] === "exit" && outcome["exitCode"] === 0)) ? known(entry) : known(cleanEntry(entry));
  });
}

/** A patch result's text. */
export function patchText(status: unknown, output: string): string {
  return status === "failed" ? failureText(output) : output;
}

/** The text of a hosted call's error: its message, or the answer of the server's own tool, or
 *  the short facts it has. */
export function hostedErrorText(error: unknown): string | undefined {
  if (!isObject(error)) return isText(error) ? failureText(error) : undefined;
  if (isText(error["message"])) return failureText(error["message"]);
  const answer = Array.isArray(error["content"]) ? error["content"].flatMap((part) => (isObject(part) && isText(part["text"]) ? [failureText(part["text"])] : [])) : [];
  return answer.length > 0 ? answer.join("\n") : JSON.stringify(publicErrorObject(error));
}

/** A native event or item that this package can't read, as core carries one. A notice for the
 *  user stays with its error. `limit`: the one of the native, for all that is carried of it. */
export function carried(value: JsonValue, limit: ReadLimit): JsonValue {
  return publicNative(value, { limit, keepInErrors: ["misalignment"] });
}

/** What a result says about itself. Everything else in one that failed is read. */
const ABOUT_IT: ReadonlySet<string> = new Set(["type", "id", "name", "namespace", "callId", "status", "caller", "output"]);
/** A function's result that is carried whole because its call was given up. Without `hasRun`, it is the reason why the call did not run. */
export function lateResult(item: JsonValue, hasRun: boolean): JsonValue {
  if (!isObject(item)) return item;
  const clean = hasRun ? functionText : failureText;
  const hasFailed = !hasRun || item["status"] === "incomplete";
  const said = (part: JsonValue): JsonValue => {
    const read = typeof part === "string" ? clean(part) : isObject(part) && typeof part["text"] === "string" ? { ...part, text: clean(part["text"]) } : part;
    return hasFailed ? cleanPart(read) : read;
  };
  const { output } = item;
  const all = hasFailed ? failedMembers(item, (k, v) => (ABOUT_IT.has(k) ? v : cleanPart(v, k))) : item;
  return output === undefined ? all : { ...all, output: Array.isArray(output) ? output.map(said) : said(output) };
}
