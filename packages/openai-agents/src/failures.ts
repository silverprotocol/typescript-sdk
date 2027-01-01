/**
 * What a client reads about a failure: every place where this package carries what the SDK,
 * OpenAI or a provider said about one. It goes out without known forms of keys.
 */
import { type JsonValue, publicErrorCode, publicErrorObject, publicNative, type ReadLimit } from "@silverprotocol/core";

import { failureText } from "./failure-copies.js";
import { isSealed } from "./new-members.js";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The SDK's sentence for a function tool that threw, with what it threw. */
const SDK_SENTENCE = /^An error occurred while (?:running the tool|parsing tool arguments)\. Please try again[^:]{0,40}\. Error: /;

/** An entry of a failed command: what it printed, without known forms of keys. */
const cleanStreams = (entry: JsonValue): JsonValue =>
  isObject(entry) ? Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, k === "stdout" || k === "stderr" ? cleanTexts(v) : v])) : cleanTexts(entry);

/** `value` with every text in it without known forms of keys. */
export function cleanTexts(value: JsonValue): JsonValue {
  if (typeof value === "string") return failureText(value);
  if (Array.isArray(value)) return value.map(cleanTexts);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "__proto__").map(([k, v]) => [k, isSealed(k, v) ? v : cleanTexts(v)]));
}

/** What no text is: the kind of a part, a provider's id of a file, and a file's bytes. */
const STAYS: ReadonlySet<string> = new Set(["type", "mediaType", "fileId", "file_id", "id"]);
/** A file's bytes stand beside their kind. Any other `data` is a text. */
const isBytes = (name: string, v: JsonValue, beside: Json): boolean => name === "data" && typeof beside["mediaType"] === "string" && typeof v === "string" && /^[\w+/=\s-]*$/.test(v);
/** One part of a result that failed, or of a call that did not run: whatever a text in it is for, it is read like the result's own text. */
export function cleanPart(value: JsonValue, name = ""): JsonValue {
  if (Array.isArray(value)) return value.map((one) => cleanPart(one, name));
  if (typeof value === "string") return STAYS.has(name) || /^data:/i.test(value) ? value : failureText(value);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "__proto__").map(([k, v]) => [k, isSealed(k, v) || isBytes(k, v, value) ? v : cleanPart(v, k)]));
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

/** A shell result: a command that failed, or a tool that threw, loses known forms of keys. `failed`: the whole
 *  result reads as a failure, so what its other commands printed loses them too. */
export function shellOutput(output: JsonValue, known: (entry: JsonValue) => JsonValue, failed: boolean): JsonValue {
  if (!Array.isArray(output)) return output;
  return output.map((entry) => {
    const outcome = isObject(entry) && isObject(entry["outcome"]) ? entry["outcome"] : undefined;
    return !failed && (outcome === undefined || (outcome["type"] === "exit" && outcome["exitCode"] === 0)) ? known(entry) : cleanStreams(known(entry));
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
  return output === undefined ? item : { ...item, output: Array.isArray(output) ? output.map(said) : said(output) };
}
