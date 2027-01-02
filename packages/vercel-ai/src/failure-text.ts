/** What this package adds to core's rules for the words of a failure (failureOf, publicErrorText) and for known forms of keys. */
import { failureOf, isSealed as isSealedValue, publicData, publicErrorCode, publicErrorText, publicFile, publicLink, publicNames, publicNative, REQUEST_FAILED, TOOL_FAILED, type AgEvent, publicTitle, publicValues, type JsonValue, type ReadLimit } from "@silverprotocol/core";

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
export function withoutFailureText(part: { [k: string]: unknown }, output: JsonValue, carryReason: boolean): JsonValue {
  if (part["providerExecuted"] !== true) return output;
  // Any other tool that the provider runs, such as a search: its result, or each of its results, is content, but not a failure in it.
  if (Array.isArray(output)) return output.map((one) => ownFailure(one, carryReason));
  if (!isObj(output)) return output;
  if (output["type"] !== "call" || typeof output["serverLabel"] !== "string") return ownFailure(output, carryReason);
  const { error } = output;
  // What the server answered beside the failure belongs to it.
  const call = !isFailedServerCall(part, output) || output["output"] === undefined ? output : { ...output, output: asFailure(output["output"], carryReason) };
  if (typeof error === "string") return { ...call, error: failure("tool", error, undefined, carryReason).message };
  if (error === undefined || error === null) return output;
  if (!isObj(error)) return { ...call, error: failure("tool", "", undefined, carryReason).message };
  const { message, code } = failure("tool", typeof error["message"] === "string" ? error["message"] : "", error["code"], carryReason);
  const type = publicErrorCode(error["type"]);
  return { ...call, error: withSeals(error, { ...(type !== undefined ? { type } : {}), message, ...(code !== undefined ? { code } : {}) }) };
}

/** Whether a provider's record of a call that it ran on a tool server says that the call failed. The SDK gives it as a result
 *  like any other (`@ai-sdk/openai`: `type: "call"` with the server's label). A tool of the app's own can use the same words. */
export const isFailedServerCall = (part: { [k: string]: unknown }, output: JsonValue): output is Obj =>
  part["providerExecuted"] === true && isObj(output) && output["type"] === "call" && typeof output["serverLabel"] === "string" && output["error"] !== undefined && output["error"] !== null;
/** What the call's end says of such a failure: `output` is the record after {@link withoutFailureText}. */
export function serverCallFailure(output: Obj): { errorText: string; errorCode?: string } {
  const { error } = output;
  const { message, code } = isObj(error) ? error : { message: error, code: undefined };
  return { errorText: typeof message === "string" && message !== "" ? message : failure("tool", "", undefined, false).message, ...(typeof code === "string" ? { errorCode: code } : {}) };
}

/** Whether a failure's text has the form of a code, such as `failed` or `http_503`: an equal text elsewhere is an ordinary value
 *  and no copy of it. A key of a known form is none, however short. */
export const isLikeCode = (text: string): boolean => /^[A-Za-z0-9_-]{1,24}$/.test(text) && publicErrorText(text) === text;

/** The texts of `was` in whose place `now` has the fixed one. */
export function replacedTexts(was: JsonValue, now: JsonValue | undefined): string[] {
  if (typeof was === "string") return now === TOOL_FAILED && was !== TOOL_FAILED ? [was] : [];
  if (Array.isArray(was)) return Array.isArray(now) ? was.flatMap((x, i) => replacedTexts(x, now[i])) : [];
  if (!isObj(was)) return [];
  return Object.entries(was).flatMap(([k, x]) => replacedTexts(x, isObj(now) ? now[k] : k === "message" ? now : undefined));
}

/** What an event carries of the framework's or a provider's without reading it; `ext` events carry nothing else. */
const CARRIERS = new Set(["providerMetadata", "_meta", "metadata", "messageMetadata"]);
const EXT_CARRIERS = new Set(["frame", "warnings", "citations", "native"]);
/** An event in which nothing that is only passed on repeats the words of a failure: neither whole nor as a longer value's
 *  member. A sealed value stays, and so does a finish reason, which is no text of a failure. */
export function withoutCopies(event: AgEvent, said: ReadonlySet<string>): AgEvent {
  if (said.size === 0) return event;
  const clean = (v: JsonValue, name = ""): JsonValue =>
    typeof v === "string" ? (said.has(v) && name !== "rawFinishReason" && !isSealedValue(name, v) ? REQUEST_FAILED : v)
    : Array.isArray(v) ? v.map((x) => clean(x, name))
    : isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x, k)])) : v;
  // A provider's sealed value, in the members that have it alone: plain words there are no such value.
  const seal = (v: JsonValue): JsonValue => clean(v, "signature");
  const block = (b: JsonValue): JsonValue => (isObj(b) ? Object.fromEntries(Object.entries(b).map(([k, x]) => [k, k === "opaque" && isObj(x) ? { ...x, value: seal(x["value"] ?? null) } : CARRIERS.has(k) || (k === "raw" && b["type"] === "provider-raw") ? clean(x) : x])) : b);
  const isExt = event.type.startsWith("ext.");
  // A message that the app adds during a run is the app's own, and goes out whole.
  const { kind, frame } = event as unknown as Obj;
  if (kind === "steering-message" && isObj(frame)) return { ...event, frame: { ...(clean(frame) as Obj), message: frame["message"] ?? null } } as unknown as AgEvent;
  const sealed = event.type === "reasoning.opaque" ? "value" : event.type === "tool.args.assembled" ? "signature" : undefined;
  return Object.fromEntries(Object.entries(event as unknown as Obj).map(([k, v]) => [k, k === sealed ? seal(v) : (isExt ? EXT_CARRIERS : CARRIERS).has(k) ? clean(v) : k === "content" && Array.isArray(v) ? v.map(block) : k === "block" ? block(v) : v])) as unknown as AgEvent;
}

/** What a provider signed or sealed and needs back unchanged, by its name. The same list in every package. */
const goesBack = (name: string): boolean => /^(?:signature|thought_?[sS]ignature|encrypted(?:_|[A-Z]).*)$/.test(name);
/** One run of base64 letters that is no key by itself, as core reads it: any other text under such a name is not sealed. Nor is
 *  one whose name says a credential, such as `encrypted_password`: core takes that member out. */
const looksSealed = (name: string, v: JsonValue): v is string =>
  typeof v === "string" && goesBack(name) && /^[\w+/=-]+$/.test(v) && (v.length > 300 || publicErrorText(v.replace(/={1,2}$/, "")) !== "[removed]") && Object.hasOwn(publicNative({ [name]: "" }, { carryErrorText: true }) as object, name);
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
/** Known forms of keys, and what its name alone says to be a credential. */
const withoutSecrets = (v: JsonValue): JsonValue => publicNative(v, { carryErrorText: true });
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
  const [read] = Object.values(publicNative({ [name]: tried }, { carryErrorText: true, limit: noLimit() }) as Obj);
  return read === undefined || read === REMOVED ? REMOVED : value;
};
/** Each member of an object by `read`, its name by core's rule for names. `failure`: in what a failed call left. */
function members(v: Obj, read: (name: string, x: JsonValue) => JsonValue, failure = false, byName: ByName = failure ? publicValues : anyName): Obj {
  const nameOf = publicNames(v, { failure });
  const valueOf = byName(v);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [nameOf(k), read(k, valueOf(k, x))]));
}
/** What can be the bytes of a file: {@link failedText} reads it, and not as one plain text. */
const mayBeAFile = (v: string, name: string): boolean => /^\s*data:/i.test(v) || publicFile(v, name === "data" || name === "blob") !== undefined;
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
function ownFailure(v: JsonValue, carryReason: boolean): JsonValue {
  if (!isObj(v)) return v;
  if (v["isError"] === true || v["is_error"] === true || (typeof v["type"] === "string" && /(?:^|_)error$/.test(v["type"]))) return asFailure(v, carryReason);
  if (!isNone(v["error"])) return { ...v, error: asFailure(v["error"]!, carryReason) };
  if (programFailed(v)) return failedProgram(v);
  return Array.isArray(v["output"]) ? { ...v, output: v["output"].map((one) => (isObj(one) && programFailed(one) ? failedProgram(one) : one)) } : v;
}
const asFailure = (v: JsonValue, carryReason: boolean): JsonValue => withSeals(v, failedTexts(withoutSecrets(v), carryReason));
/** Each text of a failure by the rule for failures, in its place. What kind it is and its code stay, if they are plain words. */
function failedTexts(v: JsonValue, carryReason: boolean, name = ""): JsonValue {
  if (carryReason && typeof v === "string" && mayBeAFile(v, name)) return failedText(v, name);
  if (typeof v === "string") return failure("tool", v, undefined, carryReason).message;
  if (Array.isArray(v)) return v.map((x) => failedTexts(x, carryReason, name));
  if (!isObj(v)) return v;
  return members(v, (k, x) => (/^(?:type|status|(?:error_?)?code)$/i.test(k) && publicErrorCode(x) === x ? x : failedTexts(x, carryReason, k)), true);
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
const SEALED = new Set(["signature", "thoughtsignature", "encryptedcontent", "reasoningencryptedcontent", "encryptedindex", "redacteddata", "redactedcontent"]);
const isSealed = (name: string, beside: Obj): boolean =>
  SEALED.has(name.toLowerCase().replace(/[-_]/g, "")) || (name === "data" && typeof beside["type"] === "string" && /encrypted|redacted/.test(beside["type"]));

/** Google's own pointer to a page that its search found: a token that Google made and nothing else, so no login and nobody's key. By
 *  chance it can look as if it held one. */
const SEARCH_POINTER = /^https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\/[\w-]+(?:=|%3D)*$/;
/** The address of a source or a citation as a client may get it. */
export const linkOf = (address: string, limit: ReadLimit): string => (SEARCH_POINTER.test(address) ? address : publicLink(address, { limit }));
/** A title, a file name or an id beside an address. One that is that address gets what the address gets. */
export const publicName = (name: string, address: unknown, limit: ReadLimit): string => (name === address ? linkOf(name, limit) : publicTitle(name));

/**
 * What a provider or the SDK wrote beside the answer, with known forms of keys taken out of each text by core's rules. Nothing
 * else changes: every member stays, whatever its name, and so do signed and sealed values and quotes. `limit` is the one of the
 * whole event.
 */
export function withoutKnownKeys(v: JsonValue, limit: ReadLimit): JsonValue {
  if (Array.isArray(v)) return v.map((x) => withoutKnownKeys(x, limit));
  if (isObj(v)) {
    const quotes = isCitation(v);
    return members(v, (k, x) => (typeof x === "string" && quotes && LINKS.has(k) ? linkOf(x, limit) : typeof x === "string" && quotes && NAMES.has(k) ? publicName(x, v["url"] ?? v["source"], limit) : typeof x === "string" && ((quotes && QUOTES.has(k)) || isSealed(k, v)) ? x : withoutKnownKeys(x, limit)));
  }
  return typeof v !== "string" ? v : publicNative(v, { carryErrorText: true, limit });
}

/** Core's rule for a member that its name alone says to be a credential: `client_secret`, `password`. */
function isCredential(name: string, v: JsonValue): boolean {
  const tried = (name === "token" || name === "secret") && typeof v === "string" && v.length <= 300 ? v : "x"; // ordinary words: what stands there decides
  return typeof v !== "boolean" && v !== null && (publicNative({ [name]: tried }, { carryErrorText: true }) as Obj)[name] !== tried;
}
/** What goes back to a provider whole, less such members, at any depth. */
export function withoutCredentials(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(withoutCredentials);
  if (!isObj(v)) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, isCredential(k, x) ? "[removed]" : withoutCredentials(x)]));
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

function readBeside(v: JsonValue, content: Content, limit: ReadLimit): JsonValue {
  if (Array.isArray(v)) return v.map((x) => readBeside(x, content, limit));
  if (!isObj(v)) return withoutKnownKeys(v, limit);
  return members(v, (k, x) => {
    const known = Object.hasOwn(content, k) ? content[k] : undefined;
    return known === "link" || known === "name" ? (typeof x === "string" ? known === "link" ? linkOf(x, limit) : publicName(x, v["url"], limit) : withoutKnownKeys(x, limit)) : known === true ? x : known === undefined ? withoutKnownKeys(x, limit) : readBeside(x, known, limit);
  });
}

/** Such a frame without known forms of keys in what the provider or the SDK wrote: its metadata, and any member not named above. */
export function withoutKnownKeysInFrame(frame: JsonValue, limit: ReadLimit): JsonValue {
  const type = isObj(frame) ? frame["type"] : undefined;
  return typeof type === "string" && Object.hasOwn(FRAMES, type) ? readBeside(frame, FRAMES[type]!, limit) : frame;
}

/** The same for what Google says of the sources of an answer. What the model searched for and the piece of its answer are content. */
const GROUNDING: Content = { webSearchQueries: true, imageSearchQueries: true, retrievalQueries: true, groundingSupports: { segment: { text: true } } };
export const withoutKnownKeysInGrounding = (v: JsonValue, limit: ReadLimit): JsonValue => readBeside(v, GROUNDING, limit);

/** What a tool got and gave is content, whatever its members are called. */
const TOOL_MEMBERS = new Set(["input", "output", "toolCall", "delta", "inputTextDelta"]);

/** A download error in this package's own words, for core's rules. */
export const ownError = (e: JsonValue): JsonValue | undefined => {
  if (!isObj(e) || e["name"] !== "AI_DownloadError") return undefined;
  const said = e["message"];
  return { name: "AI_DownloadError", message: typeof said === "string" && DOWNLOAD_FAILED.test(said) ? said : downloadFailed(undefined) };
};

/**
 * What this package can't read, by core's rules for such a native: errors, credentials by name, known forms of keys. Of a tool
 * part that is not complete, what the tool got and gave is content and stays. `limit`: for one of several pieces of an event.
 */
export function unreadable(native: JsonValue, carryErrorText: boolean, limit?: ReadLimit): JsonValue {
  const clean = (v: JsonValue): JsonValue => publicNative(v, { carryErrorText, ownError, ...(limit !== undefined ? { limit } : {}) });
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
  // What holds none, and that is nearly everything, comes back as it is: large data is not copied for it.
  if (Array.isArray(v)) {
    let out: JsonValue[] | undefined;
    for (let i = 0; i < v.length; i++) {
      const one = withoutSignedRequests(v[i]!);
      if (one !== v[i]) (out ??= [...v])[i] = one;
    }
    return out ?? v;
  }
  if (!isObj(v)) return v;
  const { type } = v;
  const isRequest = type === "tool-approval-request";
  const toolPart = typeof type === "string" && (type.startsWith("tool-") || type === "dynamic-tool");
  let now: Map<string, JsonValue | undefined> | undefined; // what is another now; `undefined` is gone
  for (const k of Object.keys(v)) {
    const x = v[k]!;
    let rest = x;
    if (isRequest && k === "signature") {
      (now ??= new Map()).set(k, undefined);
      continue;
    }
    if (toolPart && k === "approval" && isObj(x) && typeof x["id"] === "string" && Object.hasOwn(x, "signature")) {
      const { signature: _signature, ...approval } = x;
      rest = approval;
    }
    const one = withoutSignedRequests(rest);
    if (one !== x) (now ??= new Map()).set(k, one);
  }
  if (now === undefined) return v;
  const others = now;
  return Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (!others.has(k) ? [[k, x]] : others.get(k) === undefined ? [] : [[k, others.get(k)!]])));
}
