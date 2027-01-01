/**
 * What a client reads about a failure: every place where this package carries what the SDK,
 * OpenAI or a provider said about one. By default the client gets core's fixed text and the
 * code; with `carryErrorText` the words themselves, without known forms of keys.
 *
 * Not for what the app wrote, nor for what a tool answered: those go out, only without known
 * forms of keys.
 */
import { failureOf, type JsonValue, publicErrorCode, publicErrorObject, publicErrorText, REQUEST_FAILED, TOOL_FAILED } from "@silverprotocol/core";
import { type ReplacedTexts } from "./failure-copies.js";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The SDK's sentence for a function tool that threw, with what it threw. An app's own error
 *  function or tool can write the same sentence: it can't be told apart. */
const SDK_SENTENCE = /^An error occurred while (?:running the tool|parsing tool arguments)\. Please try again[^:]{0,40}\. Error: /;

/** An entry of a failed command: what it printed, without known forms of keys. */
const cleanStreams = (entry: JsonValue): JsonValue =>
  isObject(entry) ? Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, k === "stdout" || k === "stderr" ? cleanTexts(v) : v])) : cleanTexts(entry);

/** `value` with every text in it without known forms of keys. */
export function cleanTexts(value: JsonValue): JsonValue {
  if (typeof value === "string") return publicErrorText(value);
  if (Array.isArray(value)) return value.map(cleanTexts);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "__proto__").map(([k, v]) => [k, cleanTexts(v)]));
}

/** What a provider sealed is read by the provider only, and a changed one is worth nothing. */
const SEALED = /^(?:encrypted[_A-Z].*|signature|thought_?[sS]ignature)$/;
/** One run of base64 letters that isn't a key by itself, as core reads it: any other text under such a name is no sealed one. */
const looksSealed = (v: JsonValue): boolean => typeof v === "string" && /^[\w+/=-]+$/.test(v) && (v.length > 300 || publicErrorText(v.replace(/={1,2}$/, "")) !== "[removed]");

/** The data beside a failed result's text, each text in it read like that one, an address too. What a provider sealed stays as it was. */
export function cleanData(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(cleanData);
  if (!isObject(value)) return cleanTexts(value);
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "__proto__").map(([k, v]) => [k, SEALED.test(k) && looksSealed(v) ? v : cleanData(v)]));
}

/** What no text is: the kind of a part, a provider's id of a file, and a file's bytes. */
const STAYS: ReadonlySet<string> = new Set(["type", "mediaType", "fileId", "file_id", "id"]);
/** A file's bytes stand beside their kind. Any other `data` is a text. */
const isBytes = (name: string, v: JsonValue, beside: Json): boolean => name === "data" && typeof beside["mediaType"] === "string" && typeof v === "string" && /^[\w+/=\s-]*$/.test(v);
/** One part of a result that failed, or of a call that did not run: whatever a text in it is for, it is read like the result's own text. */
export function cleanPart(value: JsonValue, name = ""): JsonValue {
  if (Array.isArray(value)) return value.map((one) => cleanPart(one, name));
  if (typeof value === "string") return STAYS.has(name) || /^data:/i.test(value) ? value : publicErrorText(value);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "__proto__").map(([k, v]) => [k, (SEALED.test(k) && looksSealed(v)) || isBytes(k, v, value) ? v : cleanPart(v, k)]));
}

/** What the SDK wrote when the app's shell tool threw: one entry with the reason and no exit
 *  code. An app's own tool can return the same form: it can't be told apart. */
function isSdkShellFailure(output: JsonValue): boolean {
  if (!Array.isArray(output) || output.length !== 1) return false;
  const [entry] = output;
  return isObject(entry) && entry["stdout"] === "" && isObject(entry["outcome"]) && entry["outcome"]["type"] === "exit" && entry["outcome"]["exitCode"] === null;
}

/** `said`: the texts in whose place a fixed one goes out. */
export function failureTexts(carry: boolean, said: ReplacedTexts) {
  const { clean } = said;
  function told(what: "request" | "tool", failure: { readonly text?: unknown; readonly code?: unknown }): { message: string; code?: string } {
    const { text } = failure;
    if (carry && isText(text)) return { ...failureOf(what, { code: failure.code }, false), message: clean(text) };
    const out = failureOf(what, failure, carry);
    if (!carry && isText(text) && (out.message === REQUEST_FAILED || out.message === TOOL_FAILED)) SDK_SENTENCE.test(text) ? said.addSentence(text) : said.add(text);
    return out;
  }

  /** A text of a function tool: the SDK's words about a failure are replaced, any other text stays. */
  function functionText(text: string): string {
    return SDK_SENTENCE.test(text) ? told("tool", { text }).message : text;
  }

  /** A shell result: what the SDK wrote for a tool that threw, else the tool's own output, of
   *  which a failed command loses known forms of keys. `ran` is whether the SDK marks the call as
   *  executed: a refused call has the same form without the mark, and says that it was refused.
   *  `failed`: the whole result reads as a failure, so what its other commands printed loses them too. */
  function shellOutput(output: JsonValue, known: (entry: JsonValue) => JsonValue, ran = true, failed = false): JsonValue {
    if (!Array.isArray(output)) return output;
    if (ran && isSdkShellFailure(output)) return output.map((entry) => (isObject(entry) ? { ...(known(entry) as Json), stderr: told("tool", { text: entry["stderr"] }).message } : entry));
    return output.map((entry) => {
      const outcome = isObject(entry) && isObject(entry["outcome"]) ? entry["outcome"] : undefined;
      return !failed && (outcome === undefined || (outcome["type"] === "exit" && outcome["exitCode"] === 0)) ? known(entry) : cleanStreams(known(entry));
    });
  }

  /** A patch result's text. A failed one is what the app's editor threw or returned: it can't be told apart.
   *  Without `ran`, as above, the call was refused. */
  function patchText(status: unknown, output: string, ran = true): string {
    if (status !== "failed") return output;
    return ran ? told("tool", { text: output }).message : clean(output);
  }

  /** The error of a hosted call: the text, the code, and the object as it may go out. */
  function hostedError(error: unknown): { text?: string; code?: string; object?: JsonValue } {
    if (!isObject(error)) return isText(error) ? { text: told("tool", { text: error }).message } : {};
    const code = publicErrorCode(error["type"]);
    // Core's list leaves out what is no short fact; the type and the code are checked as codes too.
    const { type: _type, code: _code, ...facts } = publicErrorObject(isText(error["message"]) ? { ...error, message: "" } : error, { message: carry }); // its words: below
    const nativeCode = typeof error["code"] === "number" ? error["code"] : publicErrorCode(error["code"]);
    // Each copy of the words is replaced and none is left out, so a client finds the same members either way.
    const said = error["message"] === "" ? "" : isText(error["message"]) ? told("tool", { text: error["message"], code: error["type"] }).message : undefined;
    const object = { ...facts, ...(said !== undefined ? { message: said } : {}), ...(code !== undefined ? { type: code } : {}), ...(nativeCode !== undefined ? { code: nativeCode } : {}) };
    // The answer of the server's own tool, not somebody's words about it: the one failure text that goes out by default.
    const answer = error["type"] === "mcp_tool_execution_error" && Array.isArray(error["content"]) ? error["content"].flatMap((part) => (isObject(part) && isText(part["text"]) ? [clean(part["text"])] : [])) : [];
    const text = answer.length > 0 ? answer.join("\n") : told("tool", { text: error["message"], code: error["type"] }).message;
    return { text, ...(code !== undefined ? { code } : {}), ...(Object.keys(object).length > 0 ? { object } : {}) };
  }

  /** What a hosted call that failed or was cut short gave back: nobody can tell the server's words from OpenAI's. */
  const failedOutput = (output: string): string => (output.length > 0 ? told("tool", { text: output }).message : output);

  /** What the SDK wrote for a tool of the app that threw, wherever it stands in a value. Core
   *  can't know these forms: nothing in them is named for an error. */
  function toolFailures(value: JsonValue): JsonValue {
    if (typeof value === "string") return functionText(value);
    if (Array.isArray(value)) return value.map(toolFailures);
    if (!isObject(value)) return value;
    const { type, status, output } = value;
    if (type === "shell_call_output" && output !== undefined) return { ...value, output: shellOutput(output, (entry) => entry) }; // all of it is cleaned afterwards
    if (type === "apply_patch_call_output" && typeof output === "string") return { ...value, output: patchText(status, output) };
    return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "__proto__").map(([k, v]) => [k, toolFailures(v)]));
  }

  /** A function's result that is carried whole because its call was given up. Without `hasRun`, it is the reason why the call did not run. */
  function lateResult(item: JsonValue, hasRun: boolean): JsonValue {
    if (!isObject(item)) return item;
    const own = (text: string): string => (hasRun ? functionText(text) : clean(functionText(text)));
    const hasFailed = !hasRun || item["status"] === "incomplete";
    const said = (part: JsonValue): JsonValue => {
      const read = typeof part === "string" ? own(part) : isObject(part) && typeof part["text"] === "string" ? { ...part, text: own(part["text"]) } : part;
      return hasFailed ? cleanPart(read) : read;
    };
    const { output } = item;
    return output === undefined ? item : { ...item, output: Array.isArray(output) ? output.map(said) : said(output) };
  }

  return { functionText, shellOutput, patchText, hostedError, failedOutput, toolFailures, lateResult, request: (text: unknown, code: unknown) => told("request", { text, code }) };
}

