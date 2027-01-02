/** What this package adds to core's rules for known forms of keys (publicErrorText). Clients get the reason of a failure without them. */
import { publicErrorCode, publicErrorObject, publicData, publicErrorText, publicFile, publicLink, publicNames, publicNative, publicTitle, publicValues, type JsonValue, type ReadLimit } from "@silverprotocol/core";

/** This package's own words for a file that could not be loaded. */
export const downloadFailed = (status: number | undefined): string => (status === undefined ? "Failed to download a file" : `Failed to download a file: HTTP ${status}`);
const DOWNLOAD_FAILED = /^Failed to download a file(?:: HTTP \d+)?$/;

/** An error's code, if it is one. It may be a number. */
export const codeOf = (code: unknown): string | undefined => publicErrorCode(typeof code === "number" && Number.isFinite(code) ? String(code) : code);

type Obj = { [k: string]: JsonValue };
const isObj = (v: JsonValue | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A call to a tool server that OpenAI runs comes as a result that counts as successful, also when the call failed: the words
 * of the failure stand in its `error`. Only those are cleaned. The rest of the result is the tool's own.
 */
export function withoutKeysInFailure(part: { [k: string]: unknown }, output: JsonValue): JsonValue {
  if (part["providerExecuted"] !== true) return output;
  // Any other tool that the provider runs, such as a search: its result, or each of its results, is content, but not a failure in it.
  if (Array.isArray(output)) return output.map(ownFailure);
  if (!isObj(output)) return output;
  if (output["type"] !== "call" || typeof output["serverLabel"] !== "string") return ownFailure(output);
  const { error } = output;
  if (error === undefined) return output;
  // What the server answered beside the failure belongs to it.
  const call: Obj = isNone(error) || output["output"] === undefined ? output : { ...output, output: withoutSecrets(output["output"]) };
  return { ...call, error: isObj(error) ? withSeals(error, publicErrorObject(error)) : cleanedResult(error) };
}

/** What a provider signed or sealed and needs back unchanged, by its name. The same list in every package. */
const goesBack = (name: string): boolean => /^(?:signature|thought_?[sS]ignature|encrypted(?:_|[A-Z]).*)$/.test(name);
/** One run of base64 letters that is no key by itself, as core reads it: any other text under such a name is not sealed. Nor is
 *  one whose name says a credential, such as `encrypted_password`: core takes that member out. */
const looksSealed = (name: string, v: JsonValue): v is string =>
  typeof v === "string" && goesBack(name) && /^[\w+/=-]+$/.test(v) && (v.length > 300 || publicErrorText(v.replace(/={1,2}$/, "")) !== "[removed]") && Object.hasOwn(publicNative({ [name]: "" }) as object, name);
/** `now`, with each such text of `was` in its place unchanged, also in a failure. */
function withSeals(was: JsonValue, now: JsonValue): JsonValue {
  if (Array.isArray(was) && Array.isArray(now)) return now.map((x, i) => (i < was.length ? withSeals(was[i]!, x) : x));
  if (!isObj(was) || !isObj(now)) return now;
  const out: Obj = { ...now };
  for (const [k, x] of Object.entries(was)) {
    if (looksSealed(k, x)) out[k] = x;
    else if (goesBack(k) && typeof now[k] === "string") out[k] = publicErrorText(now[k]); // core reads a key that is filled up like base64 as a sealed text
    else if (Object.hasOwn(now, k)) out[k] = withSeals(x, now[k]!);
  }
  return out;
}
/** A failure without known forms of keys, what opens a link, and what its name alone says to be a credential. */
const withoutSecrets = (v: JsonValue): JsonValue => failedProgram(withSeals(v, publicNative(v)));
const isNone = (v: JsonValue | undefined): boolean => v === undefined || v === null || v === false || v === "";
/** A program that the provider ran and that failed: by its exit code (Anthropic, OpenAI) or its outcome (OpenAI, Google). */
function programFailed({ return_code: code, outcome }: Obj): boolean {
  if (typeof code === "number") return code !== 0;
  if (isObj(outcome)) return outcome["type"] === "timeout" || (typeof outcome["exitCode"] === "number" && outcome["exitCode"] !== 0);
  return outcome === "OUTCOME_FAILED" || outcome === "OUTCOME_DEADLINE_EXCEEDED";
}
const REMOVED = "[removed]";
/** What a failed tool gave is the tool's: none of it goes for its size. */
const noLimit = (): ReadLimit => ({ left: Number.MAX_SAFE_INTEGER });
/** What the name of a member alone decides about its value. Core's `publicValues` is the rule for what a failed tool gave back. */
type ByName = (members: Obj) => (name: string, value: JsonValue) => JsonValue;
/** The name decides nothing. */
export const anyName: ByName = () => (_, value) => value;
/** For an error that is no tool's: core's rule for a provider's data, which leaves an ordinary word such as `token: "expired"`. */
const providerNames: ByName = () => (name, value) => {
  const tried = typeof value === "object" && value !== null ? "x" : value;
  const [read] = Object.values(publicNative({ [name]: tried }, { limit: noLimit() }) as Obj);
  return read === undefined || read === REMOVED ? REMOVED : value;
};
/** Each member of an object by `read`, its name by core's rule for names. `failure`: in what a failed call left. */
function members(v: Obj, read: (name: string, x: JsonValue) => JsonValue, failure = false, byName: ByName = failure ? publicValues : anyName): Obj {
  const nameOf = publicNames(v, { failure });
  const valueOf = byName(v);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [nameOf(k), read(k, valueOf(k, x))]));
}
/** A text in a failure, under `name`: without known forms of keys and without what opens a link. The bytes of a file stay. A `data:`
 *  address is core's to read, whole: it can hold a file or a text. */
const failedText = (v: string, name: string): string =>
  /^\s*data:/i.test(v) ? publicData(v, { limit: noLimit() }) : (publicFile(v, name === "data" || name === "blob") ?? publicErrorText(v));
/** What a failed program gave is its own answer and stays, each text and each name read as in any failure. So does a sealed value. */
function failedProgram(v: JsonValue, name = ""): JsonValue {
  if (typeof v === "string") return looksSealed(name, v) ? v : failedText(v, name);
  if (Array.isArray(v)) return v.map((x) => failedProgram(x, name));
  return isObj(v) ? members(v, (k, x) => failedProgram(x, k), true) : v;
}

/** A result that says itself that it is a failure: as MCP and the providers mark one, or by its `error`. Not every provider's
 *  package makes a `tool-error` of it. A failure without such a mark looks like any other result. */
function ownFailure(v: JsonValue): JsonValue {
  if (!isObj(v)) return v;
  if (v["isError"] === true || v["is_error"] === true || (typeof v["type"] === "string" && /(?:^|_)error$/.test(v["type"]))) return withoutSecrets(v);
  if (!isNone(v["error"])) return { ...v, error: withoutSecrets(v["error"]!) };
  if (programFailed(v)) return failedProgram(v);
  return Array.isArray(v["output"]) ? { ...v, output: v["output"].map((one) => (isObj(one) && programFailed(one) ? failedProgram(one) : one)) } : v;
}

/** What a tool server returned as its failure is its own answer: it stays, with known forms of keys taken out of every text, and
 *  each value whose name says that it is a secret. `byName`: for what is no tool's. */
export function cleanedResult(v: JsonValue, byName: ByName = publicValues, name = ""): JsonValue {
  if (typeof v === "string") return failedText(v, name);
  if (Array.isArray(v)) return v.map((x) => cleanedResult(x, byName, name));
  return isObj(v) ? members(v, (k, x) => cleanedResult(x, byName, k), true, byName) : v;
}

/**
 * The provider's own answer, which the app turned on (`includeRawChunks`), cleaned only where it can repeat the request: known
 * forms of keys and named passwords in an error, and a tool server's address, authorization and headers. All else is the provider's content, the
 * model's own words among it, and stays byte for byte.
 */
export function cleanedRaw(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(cleanedRaw);
  if (!isObj(v)) return v;
  if (v["type"] === "error") return cleanedResult(v, providerNames);
  const out = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, saysError(k) ? cleanedResult(x, providerNames) : cleanedRaw(x)]));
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

/** What a citation quotes and what it calls the page or document: words, which stay as they came. Only in a citation: under the
 *  same name something else can stand elsewhere. */
const QUOTES = new Set(["cited_text", "citedText"]);
const NAMES = new Set(["document_title", "title", "filename"]);
/** What links to it: `source` is a search result's address, or the app's own name for it. */
const LINKS = new Set(["url", "source"]);
const isCitation = (v: Obj): boolean => v["cited_text"] !== undefined || v["citedText"] !== undefined || (typeof v["type"] === "string" && /citation$|_location$|^source$/.test(v["type"]));
/** Where the providers of the AI SDK put what they signed or sealed and need back unchanged. The name alone decides: such a
 *  text is random or a record of its own, so nothing in it can be told from a key by its look. */
const SEALED = new Set(["signature", "thoughtsignature", "encryptedcontent", "reasoningencryptedcontent", "encryptedindex", "redacteddata"]);
const isSealed = (name: string, beside: Obj): boolean =>
  SEALED.has(name.toLowerCase().replace(/[-_]/g, "")) || (name === "data" && typeof beside["type"] === "string" && /encrypted|redacted/.test(beside["type"]));

/** Google's own pointer to a page that its search found: a token that Google made and nothing else, so no login and nobody's key. By
 *  chance it can look as if it held one. */
const SEARCH_POINTER = /^https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\/[\w-]+(?:=|%3D)*$/;
/** The address of a source or a citation as a client may get it. */
const linkOf = (address: string, limit: ReadLimit): string => (SEARCH_POINTER.test(address) ? address : publicLink(address, { limit }));
/** A title, a file name or an id beside an address. One that is that address gets what the address gets. */
const publicName = (name: string, address: unknown, limit: ReadLimit): string => (name === address ? linkOf(name, limit) : publicTitle(name));

/**
 * What a provider or the SDK wrote beside the answer, with known forms of keys taken out of each text by core's rules. Nothing
 * else changes: every member stays, whatever its name, and so do signed and sealed values and quotes. `limit` is the one of the
 * whole event.
 */
export function withoutKnownKeys(v: JsonValue, limit: ReadLimit): JsonValue {
  if (Array.isArray(v)) return v.map((x) => withoutKnownKeys(x, limit));
  if (isObj(v)) {
    const quotes = isCitation(v);
    return members(v, (k, x) => (quotes && LINKS.has(k) && typeof x === "string" ? linkOf(x, limit) : quotes && NAMES.has(k) && typeof x === "string" ? publicName(x, v["url"] ?? v["source"], limit) : (quotes && QUOTES.has(k) && typeof x === "string") || isSealed(k, v) ? x : withoutKnownKeys(x, limit)));
  }
  return typeof v !== "string" ? v : publicNative(v, { limit });
}

/** `true`: content of the app, the model, a tool or a page. An object: some of its members are. `"link"`: an address, cleaned by {@link linkOf}, `"name"`: by {@link publicName}. */
type Content = { readonly [member: string]: true | "link" | "name" | Content };
const CALL: Content = { type: true, toolCallId: true, toolName: true, input: true, inputSchemaInput: true, title: true, error: true, toolMetadata: true };
const FILE: Content = { type: true, file: { mediaType: true, base64: true, base64Data: true, uint8Array: true, uint8ArrayData: true } };
/** Of each part that goes out as a frame although it is content: what of it is. */
const FRAMES: { readonly [type: string]: Content } = {
  source: { type: true, sourceType: true, id: "name", url: "link", title: "name", filename: "name", mediaType: true },
  file: FILE,
  "reasoning-file": FILE,
  "steering-message": { type: true, id: true, message: true },
  "tool-approval-request": { type: true, approvalId: true, toolCallId: true, toolCall: CALL, reason: true, error: true, inputSchemaInput: true },
  "tool-approval-response": { type: true, approvalId: true, toolCallId: true, toolCall: CALL, reason: true, error: true },
};

/** Such a frame without known forms of keys in what the provider or the SDK wrote: its metadata, and any member not named above. */
export function withoutKnownKeysInFrame(frame: JsonValue, limit: ReadLimit): JsonValue {
  const read = (v: JsonValue, content: Content): JsonValue =>
    !isObj(v) ? withoutKnownKeys(v, limit) : members(v, (k, x) => {
      const known = Object.hasOwn(content, k) ? content[k] : undefined;
      return known === "link" || known === "name" ? (typeof x === "string" ? known === "link" ? linkOf(x, limit) : publicName(x, v["url"], limit) : withoutKnownKeys(x, limit)) : known === true ? x : known === undefined ? withoutKnownKeys(x, limit) : read(x, known);
    });
  const type = isObj(frame) ? frame["type"] : undefined;
  return typeof type === "string" && Object.hasOwn(FRAMES, type) ? read(frame, FRAMES[type]!) : frame;
}

/** What a tool got and gave is content, whatever its members are called. */
const TOOL_MEMBERS = new Set(["input", "output", "toolCall", "delta", "inputTextDelta"]);

/**
 * What this package can't read, by core's rules for such a native: errors, credentials by name, known forms of keys. Of a tool
 * part that is not complete, what the tool got and gave is content and stays.
 */
export function unreadable(native: JsonValue): JsonValue {
  const ownError = (e: JsonValue): JsonValue | undefined => {
    if (!isObj(e) || e["name"] !== "AI_DownloadError") return undefined;
    const said = e["message"];
    return { name: "AI_DownloadError", message: typeof said === "string" && DOWNLOAD_FAILED.test(said) ? said : downloadFailed(undefined) };
  };
  const clean = (v: JsonValue): JsonValue => publicNative(v, { ownError });
  if (!isObj(native) || typeof native["type"] !== "string" || !native["type"].startsWith("tool-")) return clean(native);
  const members = Object.entries(native);
  const cleaned = clean(Object.fromEntries(members.filter(([k]) => !TOOL_MEMBERS.has(k)))) as Obj;
  return { ...cleaned, ...Object.fromEntries(members.filter(([k]) => TOOL_MEMBERS.has(k))) };
}

/** `v` with every member named `__proto__` dropped at any depth, its siblings
 *  kept, as a new value: a JSON object can hold such a member as data, and the
 *  facet emits none, as core's ingest copy keeps none. */
export function withoutProtoKeys(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(withoutProtoKeys);
  if (typeof v === "object" && v !== null) {
    const out: { [k: string]: JsonValue } = {};
    for (const [k, x] of Object.entries(v)) if (k !== "__proto__") out[k] = withoutProtoKeys(x);
    return out;
  }
  return v;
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
