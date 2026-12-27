/**
 * What a client reads about a failure: every place where this package carries what the SDK,
 * OpenAI or a provider said about one. By default the client gets core's fixed text and the
 * code; with `carryErrorText` the words themselves, without known forms of keys.
 *
 * Not for what the app wrote, nor for what a tool answered: those go out, only without known
 * forms of keys.
 */
import { failureOf, type JsonValue, publicErrorCode, publicErrorObject, publicErrorText } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The SDK's sentence for a function tool that threw, with what it threw. An app's own error
 *  function or tool can write the same sentence: it can't be told apart. */
const SDK_SENTENCE = /^An error occurred while (?:running the tool|parsing tool arguments)\. Please try again[^:]{0,40}\. Error: /;

/** The members of a tool's definition whose names are the tool's own, an `error` too. */
const SCHEMAS: ReadonlySet<string> = new Set(["parameters", "input_schema", "inputSchema", "output_schema", "outputSchema"]);
const ERROR_MEMBERS: ReadonlySet<string> = new Set(["error", "errors", "cause"]);

/** `value` with every text in it without known forms of keys. */
export function cleanTexts(value: JsonValue): JsonValue {
  if (typeof value === "string") return publicErrorText(value);
  if (Array.isArray(value)) return value.map(cleanTexts);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "__proto__").map(([k, v]) => [k, cleanTexts(v)]));
}

/** What the SDK wrote when the app's shell tool threw: one entry with the reason and no exit
 *  code. An app's own tool can return the same form: it can't be told apart. */
function isSdkShellFailure(output: JsonValue): boolean {
  if (!Array.isArray(output) || output.length !== 1) return false;
  const [entry] = output;
  return isObject(entry) && entry["stdout"] === "" && isObject(entry["outcome"]) && entry["outcome"]["type"] === "exit" && entry["outcome"]["exitCode"] === null;
}

export function failureTexts(carry: boolean) {
  /** A text of a function tool: the SDK's words about a failure are replaced, any other text stays. */
  function functionText(text: string): string {
    return SDK_SENTENCE.test(text) ? failureOf("tool", { text }, carry).message : text;
  }

  /** A shell result: what the SDK wrote for a tool that threw, else the tool's own output, of
   *  which a failed command loses known forms of keys. */
  function shellOutput(output: JsonValue): JsonValue {
    if (!Array.isArray(output)) return output;
    if (isSdkShellFailure(output)) return output.map((entry) => (isObject(entry) ? { ...entry, stderr: failureOf("tool", { text: entry["stderr"] }, carry).message } : entry));
    return output.map((entry) => {
      const outcome = isObject(entry) && isObject(entry["outcome"]) ? entry["outcome"] : undefined;
      return outcome === undefined || (outcome["type"] === "exit" && outcome["exitCode"] === 0) ? entry : cleanTexts(entry);
    });
  }

  /** A patch result's text. A failed one is what the app's editor threw or returned: it can't be told apart. */
  function patchText(status: unknown, output: string): string {
    return status === "failed" ? failureOf("tool", { text: output }, carry).message : output;
  }

  /** The error of a hosted call: the text, the code, and the object as it may go out. */
  function hostedError(error: unknown): { text?: string; code?: string; object?: JsonValue } {
    if (!isObject(error)) return isText(error) ? { text: failureOf("tool", { text: error }, carry).message } : {};
    const code = publicErrorCode(error["type"]);
    // Core's list leaves out what is no short fact; the type and the code are checked as codes too.
    const { type: _type, code: _code, ...facts } = publicErrorObject(error, { message: carry });
    const nativeCode = typeof error["code"] === "number" ? error["code"] : publicErrorCode(error["code"]);
    const object = { ...facts, ...(code !== undefined ? { type: code } : {}), ...(nativeCode !== undefined ? { code: nativeCode } : {}) };
    // The answer of the server's own tool, not somebody's words about it: the one failure text that goes out by default.
    const answer = error["type"] === "mcp_tool_execution_error" && Array.isArray(error["content"]) ? error["content"].flatMap((part) => (isObject(part) && isText(part["text"]) ? [publicErrorText(part["text"])] : [])) : [];
    const text = answer.length > 0 ? answer.join("\n") : failureOf("tool", { text: error["message"], code: error["type"] }, carry).message;
    return { text, ...(code !== undefined ? { code } : {}), ...(Object.keys(object).length > 0 ? { object } : {}) };
  }

  /** An error in a carried value: core's list. A notice for the user stays with it. */
  function carriedError(error: JsonValue): JsonValue {
    if (Array.isArray(error)) return error.map(carriedError);
    if (typeof error === "string") return error === "" ? error : failureOf("request", { text: error, code: error }, carry).message;
    if (!isObject(error)) return error;
    const { misalignment } = error;
    return { ...publicErrorObject(error, { message: carry }), ...(isObject(misalignment) ? { misalignment: cleanTexts(misalignment) } : {}) };
  }

  /** A native event or item that is carried whole: only the errors in it are replaced. */
  function carried(value: JsonValue): JsonValue {
    if (typeof value === "string") return functionText(value);
    if (Array.isArray(value)) return value.map(carried);
    if (!isObject(value)) return value;
    const { type, name } = value;
    // An event that is itself an error, and an exception that was handed over as an event.
    if (typeof value["message"] === "string" && (type === "error" || (typeof name === "string" && /(?:Error|Exception)$/.test(name)))) return carriedError(value);
    if (type === "shell_call_output" && value["output"] !== undefined) return { ...value, output: shellOutput(value["output"]) };
    if (type === "apply_patch_call_output" && typeof value["output"] === "string") return { ...value, output: patchText(value["status"], value["output"]) };
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => k !== "__proto__")
        .map(([k, v]) => [k, SCHEMAS.has(k) ? v : ERROR_MEMBERS.has(k) ? carriedError(v) : carried(v)]),
    );
  }

  return { functionText, shellOutput, patchText, hostedError, carried, request: (text: unknown, code: unknown) => failureOf("request", { text, code }, carry) };
}

