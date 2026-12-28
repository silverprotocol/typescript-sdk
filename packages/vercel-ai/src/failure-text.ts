/** What this package adds to core's rules for the words of a failure (failureOf, publicErrorText) and for known forms of keys. */
import { failureOf, publicErrorCode, publicErrorText, publicNative, type JsonValue, type ReadLimit } from "@silverprotocol/core";

/** This package's own words for a file that could not be loaded. They name nothing, so they always go out. */
export const downloadFailed = (status: number | undefined): string => (status === undefined ? "Failed to download a file" : `Failed to download a file: HTTP ${status}`);
const DOWNLOAD_FAILED = /^Failed to download a file(?:: HTTP \d+)?$/;

/** Core's failureOf, except that the text above stays and that a code may be a number. */
export function failure(what: "request" | "tool", text: string, code: unknown, carryReason: boolean): { message: string; code?: string } {
  return failureOf(what, { text, code: typeof code === "number" && Number.isFinite(code) ? String(code) : code }, carryReason || DOWNLOAD_FAILED.test(text));
}

type Obj = { [k: string]: JsonValue };
const isObj = (v: JsonValue | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A call to a tool server that OpenAI runs comes as a result that counts as successful, also when the call failed: the words
 * of the failure stand in its `error`. Only those follow the rule for failures. The rest of the result is the tool's own.
 */
export function withoutFailureText(part: { [k: string]: unknown }, output: JsonValue, carryReason: boolean, limit: ReadLimit): JsonValue {
  if (part["providerExecuted"] !== true || !isObj(output)) return output;
  // Any other tool that the provider runs, such as a search: its result is content, but not the words of a failure in it.
  if (output["type"] !== "call" || typeof output["serverLabel"] !== "string") return output["error"] === undefined ? output : { ...output, error: withoutKnownKeys(output["error"], limit) };
  const { error } = output;
  if (typeof error === "string") return { ...output, error: failure("tool", error, undefined, carryReason).message };
  if (error === undefined || error === null || error === false) return output;
  if (!isObj(error)) return { ...output, error: failure("tool", "", undefined, carryReason).message };
  const { message, code } = failure("tool", typeof error["message"] === "string" ? error["message"] : "", error["code"], carryReason);
  const type = publicErrorCode(error["type"]);
  return { ...output, error: { ...(type !== undefined ? { type } : {}), message, ...(code !== undefined ? { code } : {}) } };
}

/** What a tool server returned as its failure is its own answer: it stays, with known forms of keys taken out of every text. */
export function cleanedResult(v: JsonValue): JsonValue {
  if (typeof v === "string") return publicErrorText(v);
  if (Array.isArray(v)) return v.map(cleanedResult);
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cleanedResult(x)]));
}

const REMOVED = "[removed]";

/**
 * The provider's own answer, which the app turned on (`includeRawChunks`), cleaned only where it can repeat the request: known
 * forms of keys in an error, and a tool server's address, authorization and headers. All else is the provider's content, the
 * model's own words among it, and stays byte for byte.
 */
export function cleanedRaw(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(cleanedRaw);
  if (!isObj(v)) return v;
  if (v["type"] === "error") return cleanedResult(v);
  const out = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, saysError(k) ? cleanedResult(x) : cleanedRaw(x)]));
  if (v["type"] !== "mcp") return out;
  // In any other form than the usual one they go whole.
  const { authorization, headers, server_url: address } = v;
  if (typeof address === "string") out["server_url"] = publicErrorText(address);
  if (authorization !== undefined && authorization !== null) out["authorization"] = REMOVED;
  if (headers !== undefined && headers !== null) out["headers"] = isObj(headers) ? Object.fromEntries(Object.keys(headers).map((k) => [k, REMOVED])) : REMOVED;
  return out;
}

/** A member whose name says that it holds an error: `error`, `lastError`, `errors`, `errorText`. */
export const saysError = (name: string): boolean => /error/i.test(name);

/** What a citation quotes and the page or document that it names: content, which a later request may have to give back as it
 *  was. Only in a citation: under the same name something else can stand elsewhere. */
const QUOTES = new Set(["cited_text", "citedText", "document_title", "title", "filename", "url"]);
const isCitation = (v: Obj): boolean => v["cited_text"] !== undefined || v["citedText"] !== undefined || (typeof v["type"] === "string" && /citation$|_location$|^source$/.test(v["type"]));
/** Where the providers of the AI SDK put what they signed or sealed and need back unchanged. The name alone decides: such a
 *  text is random or a record of its own, so nothing in it can be told from a key by its look. */
const SEALED = new Set(["signature", "thoughtsignature", "encryptedcontent", "reasoningencryptedcontent", "encryptedindex", "redacteddata"]);
const isSealed = (name: string, beside: Obj): boolean =>
  SEALED.has(name.toLowerCase().replace(/[-_]/g, "")) || (name === "data" && typeof beside["type"] === "string" && /encrypted|redacted/.test(beside["type"]));

/**
 * What a provider or the SDK wrote beside the answer, with known forms of keys taken out of each text by core's rules. Nothing
 * else changes: every member stays, whatever its name, and so do signed and sealed values and quotes. `limit` is the one of the
 * whole event.
 */
export function withoutKnownKeys(v: JsonValue, limit: ReadLimit): JsonValue {
  if (Array.isArray(v)) return v.map((x) => withoutKnownKeys(x, limit));
  if (isObj(v)) {
    const quotes = isCitation(v);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, (quotes && QUOTES.has(k) && typeof x === "string") || isSealed(k, v) ? x : withoutKnownKeys(x, limit)]));
  }
  return typeof v !== "string" ? v : publicNative(v, { carryErrorText: true, limit });
}

/** `true`: content of the app, the model, a tool or a page. An object: some of its members are. */
type Content = { readonly [member: string]: true | Content };
const CALL: Content = { type: true, toolCallId: true, toolName: true, input: true, inputSchemaInput: true, title: true, error: true, toolMetadata: true };
const FILE: Content = { type: true, file: { mediaType: true, base64: true, base64Data: true, uint8Array: true, uint8ArrayData: true } };
/** Of each part that goes out as a frame although it is content: what of it is. */
const FRAMES: { readonly [type: string]: Content } = {
  source: { type: true, sourceType: true, id: true, url: true, title: true, filename: true, mediaType: true },
  file: FILE,
  "reasoning-file": FILE,
  "steering-message": { type: true, id: true, message: true },
  "tool-approval-request": { type: true, approvalId: true, toolCallId: true, toolCall: CALL, reason: true, error: true, inputSchemaInput: true },
  "tool-approval-response": { type: true, approvalId: true, toolCallId: true, toolCall: CALL, reason: true, error: true },
};

/** Such a frame without known forms of keys in what the provider or the SDK wrote: its metadata, and any member not named above. */
export function withoutKnownKeysInFrame(frame: JsonValue, limit: ReadLimit): JsonValue {
  const read = (v: JsonValue, content: Content): JsonValue =>
    !isObj(v) ? withoutKnownKeys(v, limit) : Object.fromEntries(Object.entries(v).map(([k, x]) => {
      const known = Object.hasOwn(content, k) ? content[k] : undefined;
      return [k, known === true ? x : known === undefined ? withoutKnownKeys(x, limit) : read(x, known)];
    }));
  const type = isObj(frame) ? frame["type"] : undefined;
  return typeof type === "string" && Object.hasOwn(FRAMES, type) ? read(frame, FRAMES[type]!) : frame;
}

/** What a tool got and gave is content, whatever its members are called. */
const TOOL_MEMBERS = new Set(["input", "output", "toolCall", "delta", "inputTextDelta"]);

/**
 * What this package can't read, by core's rules for such a native: errors, credentials by name, known forms of keys. Of a tool
 * part that is not complete, what the tool got and gave is content and stays. `limit`: for one of several pieces of an event.
 */
export function unreadable(native: JsonValue, carryErrorText: boolean, limit?: ReadLimit): JsonValue {
  const ownError = (e: JsonValue): JsonValue | undefined => {
    if (!isObj(e) || e["name"] !== "AI_DownloadError") return undefined;
    const said = e["message"];
    return { name: "AI_DownloadError", message: typeof said === "string" && DOWNLOAD_FAILED.test(said) ? said : downloadFailed(undefined) };
  };
  const clean = (v: JsonValue): JsonValue => publicNative(v, { carryErrorText, ownError, ...(limit !== undefined ? { limit } : {}) });
  if (!isObj(native) || typeof native["type"] !== "string" || !native["type"].startsWith("tool-")) return clean(native);
  const members = Object.entries(native);
  const cleaned = clean(Object.fromEntries(members.filter(([k]) => !TOOL_MEMBERS.has(k)))) as Obj;
  return { ...cleaned, ...Object.fromEntries(members.filter(([k]) => TOOL_MEMBERS.has(k))) };
}

/**
 * What a tool got or gave, less the signature of an approval request of the AI SDK, which is a credential: in a request itself
 * (`type: "tool-approval-request"`) and in the `approval` of a UI message's tool part. By that shape only: all else is content
 * and stays, also a `signature` of anything else.
 */
export function withoutSignedRequests(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(withoutSignedRequests);
  if (!isObj(v)) return v;
  const { type } = v;
  const toolPart = typeof type === "string" && (type.startsWith("tool-") || type === "dynamic-tool");
  return Object.fromEntries(Object.entries(v).flatMap(([k, x]) => {
    if (type === "tool-approval-request" && k === "signature") return [];
    if (toolPart && k === "approval" && isObj(x) && typeof x["id"] === "string") {
      const { signature: _signature, ...approval } = x;
      return [[k, withoutSignedRequests(approval)]];
    }
    return [[k, withoutSignedRequests(x)]];
  }));
}
