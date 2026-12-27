/**
 * What a client reads about a failure: every place where this package carries what the SDK,
 * OpenAI or a provider said about one. It goes out without known forms of keys.
 */
import { type JsonValue, publicErrorCode, publicErrorObject, publicErrorText } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The SDK's sentence for a function tool that threw, with what it threw. */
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

/** The code of a failure, when it is one: a short name without spaces and without a known form of a key. */
export function codeOf(code: unknown): { code?: string } {
  const own = publicErrorCode(code);
  return own === undefined ? {} : { code: own };
}

/** A text of a function tool: the SDK's words about a failure, any other text stays as it is. */
export function functionText(text: string): string {
  return SDK_SENTENCE.test(text) ? publicErrorText(text) : text;
}

/** A shell result: a command that failed, or a tool that threw, loses known forms of keys. */
export function shellOutput(output: JsonValue): JsonValue {
  if (!Array.isArray(output)) return output;
  return output.map((entry) => {
    const outcome = isObject(entry) && isObject(entry["outcome"]) ? entry["outcome"] : undefined;
    return outcome === undefined || (outcome["type"] === "exit" && outcome["exitCode"] === 0) ? entry : cleanTexts(entry);
  });
}

/** A patch result's text. */
export function patchText(status: unknown, output: string): string {
  return status === "failed" ? publicErrorText(output) : output;
}

/** The text of a hosted call's error: its message, or the answer of the server's own tool, or
 *  the short facts it has. */
export function hostedErrorText(error: unknown): string | undefined {
  if (!isObject(error)) return isText(error) ? publicErrorText(error) : undefined;
  if (isText(error["message"])) return publicErrorText(error["message"]);
  const answer = Array.isArray(error["content"]) ? error["content"].flatMap((part) => (isObject(part) && isText(part["text"]) ? [publicErrorText(part["text"])] : [])) : [];
  return answer.length > 0 ? answer.join("\n") : JSON.stringify(publicErrorObject(error));
}

/** An error in a carried value: core's list. A notice for the user stays with it. */
function carriedError(error: JsonValue): JsonValue {
  if (Array.isArray(error)) return error.map(carriedError);
  if (typeof error === "string") return publicErrorText(error);
  if (!isObject(error)) return error;
  const { misalignment } = error;
  return { ...publicErrorObject(error), ...(isObject(misalignment) ? { misalignment: cleanTexts(misalignment) } : {}) };
}

/** A native event or item that is carried whole: only the errors in it are replaced. */
export function carried(value: JsonValue): JsonValue {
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
