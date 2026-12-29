/**
 * `@silverprotocol/pi`: AgJSON normalizer for the Pi agent framework
 * (`@earendil-works/pi-agent-core`, the `Agent` class).
 *
 * Input: each `AgentEvent` an `Agent.subscribe` listener receives, with the
 * run's abort signal as the second argument. Observed at Pi 1.1.0 to 1.11.0;
 * before 1.1.0 Pi did not say whether a blocked call ran. Pi is an OPTIONAL peer and is never imported: events are read structurally.
 *
 * Frame. A Pi run (`agent_start` to `agent_end`) is one AgJSON turn, and a Pi
 * turn (`turn_start` to `turn_end`) is one step. The assistant message is
 * sealed before its tools run, so a tool result lands in its own message
 * through `tool.done.messageId`.
 *
 * Facts of the Pi stream this file is built on:
 *  - No event carries a run, thread or message id. All ids are minted here.
 *  - `message_update.message` and `.partial` are live objects that hold the
 *    whole message so far. {@link project} copies the few members needed, so a
 *    long reply never costs a copy of itself per delta.
 *  - Pi puts `structuredContent` on `tool_execution_end` only. The toolResult
 *    message that follows repeats the rest, so the result lands at the end
 *    event and the message emits nothing. A call the host ran after an approval
 *    has no end event: its message lands the result, with the
 *    `structuredContent` the host put there. Calls that share an id and run at
 *    once wait for the messages too: their end events do not say which call
 *    ended, and the messages come in the order of the calls.
 *  - A listener that throws before this one can hide any event from it, so the
 *    turn opens on the first run event seen, whatever it is.
 *  - A tool event can arrive after `agent_end`. A result cannot land on a
 *    closed turn, so it rides the frame carry.
 *  - Nothing on the stream says that a run waits for a person or that a person
 *    refused a call. The host says so with {@link PI_HOST_ASK} and
 *    {@link PI_HOST_DENIED}.
 *
 * `push()` never throws: `Agent` awaits its listeners, and a listener that
 * throws fails the user's run.
 */
import type {
  AgBlock,
  AgEvent,
  AgFinishReason,
  JsonValue,
  Normalizer,
  ReadLimit,
} from "@silverprotocol/core";
import {
  AgMeta,
  AgPausedAsk,
  AgProviderMeta,
  AgUsage,
  REQUEST_FAILED,
  StreamAssembler,
  TOOL_FAILED,
  checkCarryErrorText,
  copyJson,
  failureOf,
  publicErrorCode,
  publicErrorObject,
  publicErrorText,
  publicNative,
  readLimit,
  toJsonValueSafe,
  withAtomicPush,
  AGJSON_VERSION,
  checkTargetRevision,
} from "@silverprotocol/core";

// ─── public surface ──────────────────────────────────────────────────────────

/** `type` of the event a host pushes when the run itself threw and Pi emitted
 *  no terminal (the low-level `agentLoop()`): `{type, message, code?, usage?}`.
 *  `usage` is an AgJSON usage for work no Pi event reported. Write `message` for
 *  your users: it always goes out, so never pass on the text of a caught error. */
export const PI_HOST_ERROR = "__host_error__";

/**
 * `type` of the event a host pushes when a call waits for a person:
 * `{type, ask}`, where `ask` is an AgJSON paused ask and `ask.toolCallId` is
 * Pi's own tool call id. Push it from the hook, before it waits or blocks.
 *
 * A call blocked with `terminate: true` after its ask is parked: the turn closes
 * `paused` and the call has no result yet. If Pi carries on in the same run
 * (a queued message makes it), the block becomes the call's error result and the
 * ask is over. An ask also ends when its call finishes in any other way.
 *
 * @beta
 */
export const PI_HOST_ASK = "__host_ask__";

/**
 * `type` of the event a host pushes when a person refused a call:
 * `{type, toolCallId}`. Push it before the hook returns its block. The call's
 * result is then recorded as `denied`; without it a blocked call is an `error`.
 * For a call an earlier run parked, push it to the new run's normalizer before
 * the `prompt()` that brings the result.
 *
 * @beta
 */
export const PI_HOST_DENIED = "__host_denied__";

/**
 * The schema revisions this package can emit for: what the option `target` accepts. Today that
 * is its own only. It can be read without creating a normalizer.
 *
 * @beta
 */
export const ACCEPTED_REVISIONS: readonly string[] = Object.freeze([AGJSON_VERSION]);

/** Options for {@link createPiNormalizer}. */
export interface PiNormalizerOptions {
  /** The stem of this run's turn and message ids. It must be unique per run
   *  within a thread. Default: 64 random bits. Pass one for repeatable output. */
  invokeId?: string;
  /** The thread the host persists this run under. Pi reports none, so without
   *  it the placeholder `"pi"` is stamped, which is not a thread identity. */
  threadId?: string;
  /** Whether clients get the reason of a failure that Pi or the provider worded:
   *  a failed run, a refusal, a tool that threw, arguments Pi could not read.
   *  Default `false`: a fixed text stands in its place. With `true` the reason is
   *  carried with known credential forms removed. That is no guarantee: a secret
   *  in another form passes. */
  carryErrorText?: boolean;
  /**
   * The schema revision to emit for, when a client reads an older one: a value of
   * {@link ACCEPTED_REVISIONS}. Leave it out for this package's own schema. A value that is not
   * on the list throws an `UnsupportedRevisionError` here, not later in the stream.
   *
   * @beta
   */
  target?: string;
}

/** A {@link Normalizer} whose `push` also takes the listener's abort signal. */
export interface PiNormalizer extends Normalizer {
  /** `signal` is the second argument `Agent.subscribe` passes to a listener.
   *  Without it, a cancel that no Pi event reports closes as a success. */
  push(native: unknown, signal?: { readonly aborted: boolean }): AgEvent[];
}

// ─── small readers ───────────────────────────────────────────────────────────

/** The `ext.<vendor>.*` segment this facet emits under. */
const EXT_VENDOR = "silverprotocol";
/** The host record on a tool result. It folds, so it is stored and its name is
 *  permanent: keep it a literal of its own, apart from the ext segment. */
const TOOL_RUN_META = "silverprotocol/piToolRun";
/** Says that a tool result (in {@link TOOL_RUN_META}) or a diagnostic had `details`
 *  and they were left out. It never says what was in them. */
const DETAILS_OMITTED = "detailsOmitted";
/** The same for the record of the calls a tool made to other tools. The `Agent`
 *  class never sets one, so this mark says that something else produced the event. */
const NESTED_CALLS_OMITTED = "nestedCallsOmitted";
/** The ext event that stands in for a system message. */
const SYSTEM_OMITTED = "system-message-omitted";
const THREAD_ID = "pi";

type Rec = { [k: string]: JsonValue };
const isObj = (v: unknown): v is { [k: string]: unknown } => typeof v === "object" && v !== null && !Array.isArray(v);
const rec = (v: JsonValue | undefined): Rec | undefined => (isObj(v) ? (v as Rec) : undefined);
const arr = (v: JsonValue | undefined): JsonValue[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
/** A JSON copy that shares nothing with the host's object and holds no `__proto__` member.
 *  An `Error` object in it keeps its message only when the app asked for the reasons. */
const json = (v: unknown, errorMessages = false): JsonValue => copyJson(toJsonValueSafe(v, { errorMessages }));
/** `from`'s named members that are present, as JSON. */
function pick(from: { [k: string]: unknown }, keys: readonly string[]): Rec {
  const out: Rec = {};
  for (const k of keys) if (from[k] !== undefined) out[k] = json(from[k]);
  return out;
}

// ─── projection: the live Pi event → the few members this facet reads ────────

const ASSISTANT_KEYS = [
  "role", "content", "api", "provider", "model", "responseModel", "responseId", "providerThinkingLevel",
  "thinkingLevel", "usage", "stopReason", "rawStopReason", "errorMessage", "endTurn", "timestamp", "durationMs",
] as const;

/** The kinds of parts in a reply, and of streamed updates, that this package reads. */
const PARTS: ReadonlySet<unknown> = new Set(["text", "thinking", "toolCall"]);
const UPDATES: ReadonlySet<unknown> = new Set(["text_start", "text_delta", "text_end", "thinking_start", "thinking_delta", "thinking_end", "toolcall_start", "toolcall_delta", "toolcall_end"]);
/** What stays as it came in something that nobody knows: its kind and id, and what a provider signed and needs back. */
const AS_IT_CAME = ["type", "id", "signature", "textSignature", "thinkingSignature", "thoughtSignature"];
const PICTURE = ["type", "data", "mimeType"];
const COST = ["input", "output", "cacheRead", "cacheWrite", "total", "totalFromProvider"];

/** Something that goes out whole although this package can't read it, with known forms of keys removed. The members in
 *  `keep` stay as they came. `limit` is that of the event, for all its pieces together. */
function cleaned(v: JsonValue, keep: readonly string[], carry: boolean, limit: ReadLimit): JsonValue {
  const o = rec(v);
  const signed = o === undefined ? [] : keep.filter((k) => o[k] !== undefined);
  if (o !== undefined && signed.length === Object.keys(o).length) return v;
  // The kind is there while the rest is read: it can say that this is an error.
  const out = publicNative(o === undefined ? v : Object.fromEntries(Object.entries(o).filter(([k]) => k === "type" || !signed.includes(k))), { carryErrorText: carry, limit });
  const read = rec(out);
  if (o === undefined || read === undefined) return out;
  // In the order that it came in.
  const kept = Object.keys(o).filter((k) => signed.includes(k) || Object.hasOwn(read, k));
  return { ...Object.fromEntries(kept.map((k) => [k, (signed.includes(k) ? o : read)[k]!])), ...pick(read, Object.keys(read).filter((k) => !kept.includes(k))) };
}

/** A reply's usage. What Pi declares of a cost are numbers; any other member can be anything. */
function withKnownCost(usage: JsonValue | undefined, carry: boolean, limit: ReadLimit): Rec {
  const u = rec(usage);
  const cost = rec(u?.["cost"]);
  return usage === undefined ? {} : { usage: cost === undefined ? usage : { ...u, cost: cleaned(cost, COST, carry, limit) } };
}

/** All that is kept of a system message: the prompt and the tool schemas stay
 *  out of the copy, so no path can emit them. */
function systemCounts(m: { [k: string]: unknown }): Rec {
  const count = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
  return { role: "system", toolsAdded: count(m["toolsAdded"]), toolsRemoved: count(m["toolsRemoved"]) };
}

function projectMessage(m: unknown, carry: boolean, limit: ReadLimit): Rec {
  if (!isObj(m)) return {};
  if (m["role"] === "system") return systemCounts(m);
  if (m["role"] === "toolResult") return withoutRecords(m["isError"] === true ? failedResult(rec(json(m, carry)) ?? {}, false, carry) : (rec(json(m, carry)) ?? {}));
  if (m["role"] !== "assistant") return rec(json(m, carry)) ?? {};
  const out = pick(m, ASSISTANT_KEYS);
  const why = str(out["errorMessage"]) ?? "";
  if (out["errorMessage"] !== undefined) out["errorMessage"] = why === "" ? "" : failureOf("request", { text: why }, carry).message;
  // The provider's word for why it stopped: a reason, not an error text, so it stays.
  if (typeof out["rawStopReason"] === "string") out["rawStopReason"] = publicErrorText(out["rawStopReason"]);
  if (Array.isArray(out["content"])) {
    out["content"] = out["content"].map((c) => {
      const type = rec(c)?.["type"];
      return PARTS.has(type) ? withArgumentsError(c, carry) : cleaned(c, type === "image" ? PICTURE : AS_IT_CAME, carry, limit);
    });
  }
  Object.assign(out, withKnownCost(out["usage"], carry, limit));
  if (Array.isArray(m["diagnostics"])) {
    // Type and code only: the rest can hold a URL, a response body or a stack.
    out["diagnostics"] = m["diagnostics"].filter(isObj).map((d) => {
      const own = isObj(d["error"]) ? d["error"]["code"] : undefined;
      const code = typeof own === "number" ? own : publicErrorCode(own);
      return { ...pick(d, ["type"]), ...(code !== undefined ? { code } : {}), ...(hasDetails(d["details"]) ? { [DETAILS_OMITTED]: true } : {}) };
    });
  }
  // `data` is provider conversion state with no declared content.
  if (isObj(m["deferred"])) out["deferred"] = pick(m["deferred"], ["provider", "modelId", "api", "id", "expiresAt", "pollAfterMs"]);
  return out;
}

/** The members of one streamed update. Never the message, never `partial`. */
function projectUpdate(e: { [k: string]: unknown }, carry: boolean, limit: ReadLimit): Rec {
  const a = isObj(e["assistantMessageEvent"]) ? e["assistantMessageEvent"] : {};
  const m = isObj(e["message"]) ? e["message"] : {};
  const out: Rec = {
    type: "message_update",
    ...pick(a, ["contentIndex", "delta", "content", "toolCall"]),
    kind: str(a["type"]) ?? "",
    message: { ...pick(m, ["role", "model", "api", "provider", "usage"]), ...withKnownCost(pick(m, ["usage"])["usage"], carry, limit) },
  };
  if (out["toolCall"] !== undefined) out["toolCall"] = withArgumentsError(out["toolCall"], carry);
  const i = num(a["contentIndex"]);
  if (i === undefined || !UPDATES.has(out["kind"])) {
    // It goes out whole. Read together, for its kind can say that this is an error.
    const { type: _, ...rest } = rec(cleaned({ type: out["kind"] ?? "", ...pick(out, ["contentIndex", "delta", "content"]) }, ["type"], carry, limit)) ?? {};
    Object.assign(out, rest, out["toolCall"] === undefined ? {} : { toolCall: cleaned(out["toolCall"], AS_IT_CAME, carry, limit) });
  }
  const block: unknown = i !== undefined && Array.isArray(m["content"]) ? m["content"][i] : undefined;
  // What the update itself does not carry: a call's identity, a block's signature.
  if (isObj(block)) out["block"] = pick(block, ["id", "name", "textSignature", "thinkingSignature", "redacted"]);
  return out;
}

const KNOWN = new Set([
  "agent_start", "agent_end", "turn_start", "turn_end", "message_start", "message_update", "message_end",
  "tool_execution_start", "tool_execution_update", "tool_execution_end", PI_HOST_ERROR, PI_HOST_ASK, PI_HOST_DENIED,
]);

function project(e: unknown, signal: { readonly aborted: boolean } | undefined, carry: boolean): Rec {
  if (!isObj(e) || typeof e["type"] !== "string") return { type: "", native: withPublicErrors(withoutPrivate(json(e, carry)), carry) };
  const type = e["type"];
  const limit = readLimit();
  switch (type) {
    case "agent_start":
    case "turn_start":
      return { type };
    case "agent_end": // its `messages` repeat the run
      return { type, aborted: isAborted(signal) };
    case "turn_end": // its `toolResults` repeat the run
    case "message_start":
    case "message_end":
      return { type, message: projectMessage(e["message"], carry, limit) };
    case "message_update":
      return projectUpdate(e, carry, limit);
    case "tool_execution_start":
      return { type, ...pick(e, ["toolCallId", "toolName"]) };
    case "tool_execution_update":
    case "tool_execution_end": {
      const result = rec(json(type === "tool_execution_end" ? e["result"] : e["partialResult"], carry)) ?? {};
      return { type, ...pick(e, ["toolCallId", "isError", "durationMs"]), toolName: str(e["toolName"]) ?? "", result: withoutRecords(e["isError"] === true ? failedResult(result, ownFailure(e, result), carry) : result) };
    }
    default: {
      const native = rec(withoutPrivate(json(KNOWN.has(type) && isError(e) ? hostMembers(e, carry) : e, carry))) ?? {};
      if (type === PI_HOST_ERROR && typeof native["message"] === "string") native["message"] = publicErrorText(native["message"]);
      return KNOWN.has(type) ? native : { type: "", kind: type, native: withPublicErrors(native, carry) };
    }
  }
}

function isError(e: object): boolean {
  return e instanceof Error || Object.prototype.toString.call(e) === "[object Error]";
}

/** A host event that the app made of an error it caught. The conversion to JSON
 *  keeps only a few facts of an error object, so take what a host event can hold
 *  first. Its message is the error's, not one the app wrote for its users. */
function hostMembers(e: { [k: string]: unknown }, carry: boolean): { [k: string]: unknown } {
  const { type, code, usage, ask, toolCallId } = e;
  return { type, code, usage, ask, toolCallId, ...(type === PI_HOST_ERROR ? { message: failureOf("request", { text: e["message"] }, carry).message } : {}) };
}

function isAborted(signal: { readonly aborted: boolean } | undefined): boolean {
  try {
    return signal?.aborted === true;
  } catch {
    return false; // never lose the run's end to an unreadable signal
  }
}

// ─── error texts ─────────────────────────────────────────────────────────────
// Decided here, in the projection, so no path can emit the original. A text that
// Pi or the provider wrote becomes a fixed one unless the app asked for it; a
// text of the app or of its tool stays. Whatever stays has known credential
// forms removed.

/** The member of a projected failure that keeps a text whose author Pi does not
 *  name. The normalizer uses it only when the app says that it refused the call.
 *  INVARIANT: it holds the original text, so nothing may emit a projected record
 *  before {@link withoutUnsure} has run over it. */
const UNSURE_CONTENT = "__unsure_content__";

/** A call's `argumentsError` is Pi's text about arguments it could not read. */
function withArgumentsError(c: JsonValue, carry: boolean): JsonValue {
  const call = rec(c);
  return call?.["type"] === "toolCall" && call["argumentsError"] !== undefined
    ? { ...call, argumentsError: failureOf("tool", { text: call["argumentsError"] }, carry).message }
    : c;
}

/** The names of what a provider signed or sealed and needs back unchanged. The same list in every package, and Pi's own two
 *  names for a signature. A name that ends like a login's is none. */
const SEALED = /^(?:signature|thought_?[sS]ignature|textSignature|thinkingSignature|encrypted[_A-Z].*)$/s;
const OF_A_LOGIN = /(?:password|passwd|passphrase|secret|token|credentials?|cookie|authorization|api_?key|(?:private|secret|access)_?key)$/i;
/** A name alone proves nothing: the value has to look sealed too, and to be no key. A longer one can hold the form of a key by chance. */
const goesBack = (name: string, v: string): boolean =>
  SEALED.test(name) && !OF_A_LOGIN.test(name) && /^[\w+/=-]+$/.test(v) && (v.length > 300 || publicErrorText(v.replace(/={1,2}$/, "")) !== "[removed]");
/** The bytes of a file. */
const isBytes = (name: string, v: string): boolean => /^(?:data|blob|bytes)$/.test(name) && /^[A-Za-z0-9+/=\r\n]{64,}$/.test(v);

/** `now`, the cleaned copy of `was`, with each such text in its place unchanged. */
function withSeals(was: JsonValue, now: JsonValue): JsonValue {
  if (Array.isArray(was) && Array.isArray(now)) return now.map((x, i) => (i < was.length ? withSeals(was[i]!, x) : x));
  const [before, after] = [rec(was), rec(now)];
  if (before === undefined || after === undefined) return now;
  const out: Rec = { ...after };
  for (const [k, x] of Object.entries(before)) {
    const y = Object.hasOwn(after, k) ? after[k] : undefined;
    if (typeof x === "string" && goesBack(k, x)) out[k] = x;
    else if (SEALED.test(k) && typeof y === "string") out[k] = publicErrorText(y); // no sealed one
    else if (y !== undefined) out[k] = withSeals(x, y);
  }
  return out;
}

/** The content of a failed result. Every part of it: one that goes out whole can repeat the failure too. */
function cleanContent(content: JsonValue | undefined): JsonValue {
  if (typeof content === "string") return publicErrorText(content);
  const limit = readLimit(); // one for all parts
  return arr(content).map((c): JsonValue => {
    const b = rec(c);
    if (b?.["type"] === "text" && typeof b["text"] === "string") return { ...b, text: publicErrorText(b["text"]), ...(typeof b["textSignature"] === "string" ? { textSignature: cleanMember("textSignature", b["textSignature"]) } : {}) };
    if (b?.["type"] === "image" && typeof b["data"] === "string" && typeof b["mimeType"] === "string") return c; // only its bytes go out
    return withSeals(c, publicNative(c, { carryErrorText: true, limit })); // the caller decides whether the words go out
  });
}

const cleanMember = (name: string, v: string): string => (goesBack(name, v) || isBytes(name, v) ? v : publicErrorText(v));

/** Every text in `v`, at any depth, but for what goes back and for bytes. */
function cleanTexts(v: JsonValue): JsonValue {
  if (typeof v === "string") return publicErrorText(v);
  if (Array.isArray(v)) return v.map(cleanTexts);
  return isObj(v) ? Object.fromEntries(Object.entries(v as Rec).map(([k, x]) => [k, typeof x === "string" ? cleanMember(k, x) : cleanTexts(x)])) : v;
}

/** What Pi says in the same words each time, so it names nothing. */
const SAME_WORDS: ReadonlySet<unknown> = new Set(["Operation aborted", "Tool execution was blocked"]);

/** Whether an end event's failure text is surely the tool's or the app's. Pi leaves
 *  the tool's own `isError` in the result and writes none when it threw. On a call
 *  that did not run, only the app's block sets `terminate`. Any other text can be
 *  what a tool or a hook threw. */
function ownFailure(e: { [k: string]: unknown }, result: Rec): boolean {
  const said = arr(result["content"]).map((c) => rec(c)?.["text"]);
  if (said.length === 1 && SAME_WORDS.has(said[0])) return true;
  return result["isError"] === true || (e["durationMs"] === undefined && result["terminate"] === true);
}

/** The result of a failed call. `known`: the text is the tool's or the app's own. */
function failedResult({ ...result }: Rec, known: boolean, carry: boolean): Rec {
  const content = cleanContent(result["content"]);
  // Only the tool or the app writes this one, and it can repeat the text.
  if (result["structuredContent"] !== undefined) result["structuredContent"] = cleanTexts(result["structuredContent"]);
  return known || carry ? { ...result, content } : { ...result, content: [{ type: "text", text: TOOL_FAILED }], [UNSURE_CONTENT]: content };
}

/** A member that names an error: `error`, `errors`, `lastError`, `errorMessage`, `err`. */
const NAMES_AN_ERROR = /(?:^err|error)s?(?:[_-]?(?:message|text))?$/i;

/** What stands under such a name: a text, an object, or a list of them. */
function publicError(v: JsonValue, carry: boolean): JsonValue {
  if (Array.isArray(v)) return v.map((x) => publicError(x, carry));
  if (typeof v === "string") return failureOf("request", { text: v }, carry).message;
  if (!isObj(v)) return v;
  return carry ? publicErrorObject(v) : failureOf("request", { code: v["code"] }, false);
}

/** An event this package does not know. An error in it is treated as any other where
 *  its name shows it, and so is a failed result. Every other text stays, with known
 *  credential forms removed, because nothing says what it is. */
function withPublicErrors(v: JsonValue, carry: boolean): JsonValue {
  if (typeof v === "string") return publicErrorText(v);
  if (Array.isArray(v)) return v.map((x) => withPublicErrors(x, carry));
  if (!isObj(v)) return v;
  const o: Rec = {};
  for (const [k, x] of Object.entries(v as Rec)) {
    o[k] = NAMES_AN_ERROR.test(k) ? publicError(x, carry) : withPublicErrors(x, carry);
  }
  if (v["isError"] !== true) return o;
  const failed = (r: Rec): Rec => rec(withoutUnsure(failedResult(r, false, carry))) ?? {};
  const result = rec(o["result"]);
  return { ...(o["content"] !== undefined ? failed(o) : o), ...(result !== undefined ? { result: failed(result) } : {}) };
}

/** `v` without any {@link UNSURE_CONTENT}, at any depth. */
function withoutUnsure(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(withoutUnsure);
  if (!isObj(v)) return v;
  return Object.fromEntries(Object.entries(v as Rec).filter(([k]) => k !== UNSURE_CONTENT).map(([k, x]) => [k, withoutUnsure(x)]));
}

/** Whether a `details` member holds anything worth a mark. */
const hasDetails = (v: unknown): boolean => v !== undefined && v !== null && !(isObj(v) && Object.keys(v).length === 0);

/** `o` without its `details` and `nestedCalls`, marked when there was something in
 *  them. Both are host-side records of the tool: they can hold local paths, file
 *  patches or another call's arguments, and the model never reads them. Dropped in
 *  the projection, so no path can emit them. A mark the native brings itself is
 *  dropped too: only this package says what it left out. */
function withoutRecords({ details, nestedCalls, [DETAILS_OMITTED]: _d, [NESTED_CALLS_OMITTED]: _n, ...rest }: Rec): Rec {
  return {
    ...rest,
    ...(hasDetails(details) ? { [DETAILS_OMITTED]: true } : {}),
    ...(hasDetails(nestedCalls) ? { [NESTED_CALLS_OMITTED]: true } : {}),
  };
}

/** The same for an event this facet does not know, and for system messages: a
 *  later Pi may deliver either in a new shape. A tool's `details` are looked for
 *  wherever a call is named. Host events go through it too: a malformed one is
 *  carried as it came. */
function withoutPrivate(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(withoutPrivate);
  if (!isObj(v)) return v;
  if (v["role"] === "system") return { role: "system" }; // the counts belong to the marker only
  let o: Rec = Object.fromEntries(Object.entries(v as Rec).map(([k, x]) => [k, withoutPrivate(x)]));
  if ("toolCallId" in o || o["role"] === "toolResult") {
    o = withoutRecords(o);
    for (const k of ["result", "partialResult"]) {
      const r = rec(o[k]);
      if (r !== undefined) o[k] = withoutRecords(r);
    }
  }
  return o;
}

// ─── values ──────────────────────────────────────────────────────────────────

/**
 * Pi `Usage` → AgUsage. Pi's `input` excludes cache tokens and AgJSON's
 * includes them, so they are added back (SPEC §4). Pi's `output` already
 * includes reasoning. `totalTokens` is carried only where it agrees with the
 * other counters: some providers' totals include a count Pi does not expose.
 * An all-zero usage means "not reported", and maps to nothing.
 */
function mapUsage(v: JsonValue | undefined): AgUsage | undefined {
  const u = rec(v);
  if (u === undefined) return undefined;
  const [input, output, read, write, total] = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"].map((k) => num(u[k]) ?? 0) as [number, number, number, number, number];
  const reasoning = num(u["reasoning"]);
  const cost = num(rec(u["cost"])?.["total"]);
  // A provider can charge for a call and report no tokens. Reasoning needs no
  // test of its own: Pi counts it inside `output`.
  if ([input, output, read, write, total, cost ?? 0].every((n) => n === 0)) return undefined;
  const inputTokens = input + read + write;
  return {
    inputTokens,
    outputTokens: output,
    cacheReadTokens: read,
    cacheWriteTokens: write,
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(total === inputTokens + output ? { totalTokens: total } : {}),
    ...(cost !== undefined ? { costUsd: cost } : {}),
  };
}

/** The turn's usage: the per-call reports added field by field (SPEC §8.0 item
 *  4). A total or a cost missing from one call would make the sum wrong, so it
 *  is then left out. */
function sumUsage(calls: readonly AgUsage[]): AgUsage | undefined {
  if (calls.length === 0) return undefined;
  const add = (k: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens" | "totalTokens" | "costUsd"): number =>
    calls.reduce((n, c) => n + (c[k] ?? 0), 0);
  const all = (k: "totalTokens" | "costUsd"): boolean => calls.every((c) => c[k] !== undefined);
  return {
    inputTokens: add("inputTokens"),
    outputTokens: add("outputTokens"),
    cacheReadTokens: add("cacheReadTokens"),
    cacheWriteTokens: add("cacheWriteTokens"),
    ...(calls.some((c) => c.reasoningTokens !== undefined) ? { reasoningTokens: add("reasoningTokens") } : {}),
    ...(all("totalTokens") ? { totalTokens: add("totalTokens") } : {}),
    ...(all("costUsd") ? { costUsd: add("costUsd") } : {}),
  };
}

const isGoogle = (api: string): boolean => api.startsWith("google-");

/** Provider stop reasons that Pi folds into a coarser `stopReason`. An api or a
 *  value not listed uses Pi's own `stopReason`. */
function rawFinish(api: string, raw: string): AgFinishReason | undefined {
  if (api === "anthropic-messages") {
    return raw === "pause_turn" ? "pause_turn" : raw === "refusal" ? "refusal" : raw === "sensitive" ? "safety_blocked" : undefined;
  }
  if (api === "bedrock-converse-stream") {
    switch (raw) {
      case "model_context_window_exceeded": return "context_window_exceeded";
      case "guardrail_intervened":
      case "content_filtered": return "safety_blocked";
      case "malformed_tool_use": return "malformed_tool_call";
      default: return undefined;
    }
  }
  if (isGoogle(api)) {
    switch (raw) {
      case "MALFORMED_FUNCTION_CALL": return "malformed_tool_call";
      case "UNEXPECTED_TOOL_CALL": return "unexpected_tool_call";
      case "SAFETY":
      case "RECITATION":
      case "BLOCKLIST":
      case "PROHIBITED_CONTENT":
      case "SPII":
      case "IMAGE_SAFETY":
      case "IMAGE_PROHIBITED_CONTENT":
      case "IMAGE_RECITATION": return "safety_blocked";
      default: return undefined;
    }
  }
  // OpenRouter appends its upstream's own reason: "content_filter.<reason>".
  if (api === "openai-completions") return raw.split(".")[0] === "content_filter" ? "safety_blocked" : undefined;
  if (api.includes("responses")) return raw === "incomplete.content_filter" ? "safety_blocked" : undefined;
  return undefined;
}

/** Tool result content → blocks. An untyped Pi tool can omit `content`. */
function mapContent(v: JsonValue | undefined): AgBlock[] {
  if (typeof v === "string") return [{ type: "text", text: v }];
  return arr(v).map((c): AgBlock => {
    const b = rec(c);
    const signature = str(b?.["textSignature"]);
    if (b?.["type"] === "text" && typeof b["text"] === "string") {
      return { type: "text", text: b["text"], ...(signature !== undefined ? { providerMetadata: AgProviderMeta.parse({ textSignature: signature }) } : {}) };
    }
    if (b?.["type"] === "image" && typeof b["data"] === "string" && typeof b["mimeType"] === "string") {
      return { type: "image", source: { type: "base64", mediaType: b["mimeType"], data: b["data"] } };
    }
    return { type: "provider-raw", vendor: EXT_VENDOR, raw: c };
  });
}

function parseObject(text: string): JsonValue {
  try {
    const v: unknown = JSON.parse(text);
    return isObj(v) ? json(v) : {};
  } catch {
    return {};
  }
}

// ─── the normalizer ──────────────────────────────────────────────────────────

/** `text` is what was emitted; `held` is a blank line that waits for what follows it. */
interface TextBlock { kind: "text" | "reasoning"; id: string; text: string; held: string; ended: boolean; meta?: string }
interface ToolBlock { kind: "tool"; native?: string; wire?: string; name?: string; held: string[]; args: string; assembled?: string }
type Block = TextBlock | ToolBlock;
/** A tool call's end event that has not landed: `wire` is its AgJSON call id. */
interface Held { native: string; wire: string; event: Rec }
interface OpenMessage { id: string; api: string; blocks: Map<number, Block>; usage?: AgUsage; streamed: boolean }

function createInner(options: PiNormalizerOptions, stem: string): Normalizer {
  const a = new StreamAssembler();
  const threadId = options.threadId || THREAD_ID;
  let turns = 0;
  let messages = 0;
  let steps = 0;
  let turnId: string | undefined; // the open turn
  let stepId: string | undefined;
  let cur: OpenMessage | undefined; // the open assistant message
  const usedCallIds = new Set<string>(); // every wire tool call id of this invoke
  /** A message that never streamed: a real reply, or one the host injected.
   *  The next event tells, so its message.end waits for that event. */
  let sealing: { id: string; m: Rec; usage?: AgUsage } | undefined;
  // Reset with each turn:
  let calls: AgUsage[] = []; // usage per model call
  let stepCalls = 0; // model calls seen in the open step
  let firstError: Rec | undefined; // the first model call that failed
  let last: Rec | undefined; // the last model call, or the message of the last turn_end
  const waiting = new Map<string, string[]>(); // Pi call id → wire ids not started
  const active = new Map<string, string[]>(); // Pi call id → wire ids running
  const ended = new Map<string, Rec[]>(); // Pi call id → end events that match more than one call
  const landed = new Map<string, number>(); // Pi call id → results landed, their message still to come
  const asks = new Map<string, AgPausedAsk>();
  const denied = new Set<string>();
  const deniedEarlier = new Map<string, Rec>(); // refusals of calls an earlier run parked, by Pi's call id
  let parked: Held[] = [];
  let goesOn = false; // a call of this step did not ask Pi to stop, so Pi will go on
  let flushed = false;

  function ensureTurn(): string {
    if (turnId === undefined) {
      turnId = `turn_${stem}_${++turns}`;
      a.openTurn(turnId, threadId);
    }
    return turnId;
  }

  function endStep(usage?: AgUsage): void {
    if (stepId !== undefined && turnId !== undefined) a.emit({ type: "step.done", id: stepId, turnId, ...(usage !== undefined ? { usage } : {}) });
    stepId = undefined;
    stepCalls = 0;
  }

  /** Forget the turn. Its terminal has been emitted. */
  function endTurn(): void {
    turnId = undefined;
    stepId = undefined;
    stepCalls = 0;
    calls = [];
    firstError = undefined;
    last = undefined;
    waiting.clear();
    active.clear();
    ended.clear();
    landed.clear();
    asks.clear();
    denied.clear();
    parked = [];
    goesOn = false;
  }

  /** Emit the waiting message.end. Only a model call's usage counts. */
  function seal(modelCall: boolean): void {
    if (sealing === undefined) return;
    const { id, m, usage } = sealing;
    sealing = undefined;
    a.closeMessage(id, modelCall ? usage : undefined);
    if (!modelCall) return;
    stepCalls++;
    if (usage !== undefined) calls.push(usage);
    last = m;
    if (m["stopReason"] === "error") firstError ??= m;
  }

  /** Decide a waiting message from the event that follows it. */
  function settle(e: Rec): void {
    if (sealing === undefined || e["type"] === PI_HOST_ASK || e["type"] === PI_HOST_DENIED) return;
    switch (e["type"]) {
      case "message_start":
      case "message_end":
        // Injected messages come before the model call, so another message follows
        // them. Only one message can follow a real reply this closely: Pi's own
        // report that a hook threw. Pi stamps a thinking level on every reply and
        // none on that report.
        return seal(isFailureReport(rec(e["message"])) && sealing.m["thinkingLevel"] !== undefined);
      default:
        return seal(true);
    }
  }

  const frame = (kind: string, native: JsonValue): void => a.emitExt(EXT_VENDOR, "frame", { kind, frame: withoutUnsure(native) });

  // ── assistant message ──

  function openAssistant(m: Rec): OpenMessage {
    const turn = ensureTurn();
    const id = `msg_${turn}_${++messages}`;
    const model = str(m["model"]);
    a.openMessage({ id, role: "assistant", turnId: turn, threadId, ...(stepId !== undefined ? { stepId } : {}), ...(model !== undefined ? { model } : {}) });
    return { id, api: str(m["api"]) ?? "", blocks: new Map(), streamed: false };
  }

  function openText(msg: OpenMessage, i: number, kind: "text" | "reasoning"): TextBlock {
    const b: TextBlock = { kind, id: `${msg.id}_b${i}`, text: "", held: "", ended: false };
    msg.blocks.set(i, b);
    if (kind === "text") a.textStart(b.id, msg.id);
    else a.reasoningStart(b.id, msg.id);
    return b;
  }

  function addText(msg: OpenMessage, b: TextBlock, delta: string): void {
    if (delta === "") return;
    b.text += delta;
    if (b.kind === "text") a.textDelta(b.id, msg.id, delta, { cumulative: false });
    else a.reasoningDelta(b.id, msg.id, delta, { cumulative: false });
  }

  /** The replay string a block carries in `providerMetadata`, verbatim. */
  function replayMeta(msg: OpenMessage, b: TextBlock, c: Rec): Rec | undefined {
    if (b.kind === "text") {
      const s = str(c["textSignature"]);
      return s === undefined ? undefined : { textSignature: s };
    }
    const s = str(c["thinkingSignature"]);
    return s === undefined || hasOpaqueSignature(msg.api) ? undefined : { thinkingSignature: s };
  }

  function endText(msg: OpenMessage, b: TextBlock, c: Rec): void {
    const meta = replayMeta(msg, b, c);
    const key = meta === undefined ? undefined : JSON.stringify(meta);
    const changed = key !== undefined && key !== b.meta;
    if (b.ended) {
      // Pi can complete the replay string after the block ended. An empty delta
      // merges it into the block; a second end event is not allowed.
      if (changed) a.emit({ type: b.kind === "text" ? "text.delta" : "reasoning.delta", id: b.id, messageId: msg.id, delta: "", providerMetadata: AgProviderMeta.parse(meta) });
    } else {
      const fields = changed ? { providerMetadata: AgProviderMeta.parse(meta) } : {};
      if (b.kind === "text") a.textEnd(b.id, msg.id, fields);
      else a.emit({ type: "reasoning.end", id: b.id, messageId: msg.id, ...fields });
      b.ended = true;
    }
    if (key !== undefined) b.meta = key;
  }

  /** Reasoning that must go back to the provider unchanged. */
  function emitOpaque(msg: OpenMessage, b: TextBlock, c: Rec): void {
    const value = str(c["thinkingSignature"]);
    if (value === undefined || value === "") return;
    if (hasOpaqueSignature(msg.api)) {
      a.reasoningOpaque(b.id, msg.id, { kind: c["redacted"] === true ? "redacted" : "signature", value, provider: isGoogle(msg.api) ? "google" : "anthropic" });
    } else if (msg.api.includes("responses")) {
      const encrypted = str(rec(parseObject(value))?.["encrypted_content"]);
      if (encrypted !== undefined) a.reasoningOpaque(b.id, msg.id, { kind: "encrypted", value: encrypted, provider: "openai" });
    }
  }

  function toolBlock(msg: OpenMessage, i: number): ToolBlock {
    const have = msg.blocks.get(i);
    if (have?.kind === "tool") return have;
    const b: ToolBlock = { kind: "tool", held: [], args: "" };
    msg.blocks.set(i, b);
    return b;
  }

  /** Emit tool.start once Pi has given the call an id and a name. Some
   *  OpenAI-compatible servers send them after the first arguments. */
  function startTool(msg: OpenMessage, b: ToolBlock, c: Rec, final: boolean): void {
    if (b.wire !== undefined) return;
    const native = str(c["id"]) ?? "";
    const name = str(c["name"]) ?? "";
    if (!final && (native === "" || name === "")) return;
    let wire = native === "" ? `call_${msg.id}` : native;
    // Pi does not check that ids are unique within a run, and AgJSON requires it.
    for (let n = 2; usedCallIds.has(wire); n++) wire = `${native === "" ? `call_${msg.id}` : native}~${n}`;
    usedCallIds.add(wire);
    b.native = native;
    b.name = name;
    b.wire = wire;
    a.toolStart({ toolCallId: wire, name, messageId: msg.id, ...(wire !== native ? { toolMetadata: AgMeta.parse({ piToolCallId: native }) } : {}) });
    for (const d of b.held) a.toolArgsDelta(wire, d, { cumulative: false });
    b.held = [];
  }

  function assembleTool(b: ToolBlock, input: JsonValue, c: Rec): void {
    if (b.wire === undefined) return;
    const signature = str(c["thoughtSignature"]);
    const namespace = str(c["namespace"]);
    const argumentsError = str(c["argumentsError"]);
    const fields = {
      input,
      ...(signature !== undefined ? { signature } : {}),
      ...(namespace !== undefined ? { providerMetadata: AgProviderMeta.parse({ namespace }) } : {}),
      // The arguments were not valid JSON and Pi replaced them with {}.
      ...(argumentsError !== undefined ? { toolMetadata: AgMeta.parse({ argumentsError, ...(b.wire !== b.native ? { piToolCallId: b.native ?? "" } : {}) }) } : {}),
    };
    const key = JSON.stringify(fields);
    if (key === b.assembled) return;
    // Only a finished call can run, so only a finished call can have a result.
    const native = b.native ?? "";
    if (b.assembled === undefined) waiting.set(native, [...(waiting.get(native) ?? []), b.wire]);
    b.assembled = key;
    a.emit({ type: "tool.args.assembled", toolCallId: b.wire, ...fields });
  }

  function update(e: Rec): void {
    const m = rec(e["message"]) ?? {};
    const msg = (cur ??= openAssistant(m));
    msg.streamed = true;
    msg.usage = mapUsage(m["usage"]) ?? msg.usage;
    const i = num(e["contentIndex"]);
    const c = rec(e["block"]) ?? {};
    const delta = str(e["delta"]) ?? "";
    if (i === undefined) return frame(str(e["kind"]) ?? "", e);
    switch (e["kind"]) {
      case "text_start":
      case "thinking_start":
        openText(msg, i, e["kind"] === "text_start" ? "text" : "reasoning");
        return;
      case "text_delta":
      case "thinking_delta": {
        const kind = e["kind"] === "text_delta" ? "text" : "reasoning";
        const have = msg.blocks.get(i);
        const b = have?.kind === kind ? have : openText(msg, i, kind);
        // Pi streams a blank line after every part of an OpenAI reasoning summary,
        // the last one too, and leaves the last one out of the finished text. It is
        // sent only once more text follows or the finished text has it, so it is
        // never on the wire to be taken back.
        if (kind === "reasoning" && /^\n+$/.test(delta)) b.held += delta;
        else {
          addText(msg, b, b.held + delta);
          b.held = "";
        }
        return;
      }
      case "text_end":
      case "thinking_end": {
        const b = msg.blocks.get(i);
        if (b === undefined || b.kind === "tool") return;
        const text = str(e["content"]) ?? "";
        // A redacted block's text is Pi's own placeholder, not reasoning.
        if (c["redacted"] !== true && text.startsWith(b.text)) addText(msg, b, text.slice(b.text.length));
        endText(msg, b, c);
        return;
      }
      case "toolcall_start":
      case "toolcall_delta": {
        const b = toolBlock(msg, i);
        startTool(msg, b, c, false);
        if (delta === "") return;
        b.args += delta;
        if (b.wire === undefined) b.held.push(delta);
        else a.toolArgsDelta(b.wire, delta, { cumulative: false });
        return;
      }
      case "toolcall_end": {
        const call = rec(e["toolCall"]) ?? c;
        const b = toolBlock(msg, i);
        startTool(msg, b, call, false);
        assembleTool(b, call["arguments"] ?? {}, call);
        return;
      }
      default:
        frame(str(e["kind"]) ?? "", e);
    }
  }

  /** True when the finished content contradicts text already sent. */
  function contradicts(msg: OpenMessage, content: Rec[], failed: boolean): boolean {
    for (const [i, b] of msg.blocks) {
      const c = content[i];
      if (c === undefined) {
        // A failed call can report no content at all. What streamed stays.
        if (failed) continue;
        return true;
      }
      if (b.kind === "tool") {
        if (c["type"] !== "toolCall") return true;
        if (b.wire !== undefined && ((b.native !== "" && c["id"] !== b.native) || c["name"] !== b.name)) return true;
        continue;
      }
      if (c["type"] !== (b.kind === "text" ? "text" : "thinking")) return true;
      if (c["redacted"] === true) continue;
      const text = str(b.kind === "text" ? c["text"] : c["thinking"]) ?? "";
      if (!text.startsWith(b.text) && !(failed && b.text.startsWith(text))) return true;
    }
    return false;
  }

  /** End the text of a message that stopped early. A call that was still
   *  streaming stays unfinished: completing it would invent its arguments. */
  function endOpenText(msg: OpenMessage): void {
    // A held blank line is not sent here: this also runs in `flush()`, which may
    // close what is open but never add to it.
    for (const b of msg.blocks.values()) if (b.kind !== "tool" && !b.ended) endText(msg, b, {});
  }

  /** Pi never ended this message: its provider stream or a listener threw. */
  function abandon(): void {
    if (cur === undefined) return;
    const { id, usage } = cur;
    endOpenText(cur);
    cur = undefined;
    sealing = { id, m: {}, ...(usage !== undefined ? { usage } : {}) };
    seal(true);
  }

  function endAssistant(m: Rec): void {
    const content = arr(m["content"]).map((c) => rec(c) ?? {});
    const stop = str(m["stopReason"]);
    const failed = stop === "error" || stop === "aborted";
    let msg = (cur ??= openAssistant(m));
    const streamed = msg.streamed;
    if (contradicts(msg, content, failed)) {
      // AgJSON cannot replace streamed text in place: withdraw the message and send the final one.
      for (const b of msg.blocks.values()) {
        if (b.kind !== "tool" || b.wire === undefined) continue;
        // The ids stay used: AgJSON has no exception for a removed message, so
        // the calls that are sent again get fresh ids.
        waiting.set(b.native ?? "", (waiting.get(b.native ?? "") ?? []).filter((w) => w !== b.wire));
      }
      a.closeMessage(msg.id);
      a.emit({ type: "message.remove", id: msg.id, turnId: ensureTurn() });
      msg = cur = openAssistant(m);
    }
    content.forEach((c, i) => {
      const have = msg.blocks.get(i);
      if (c["type"] === "toolCall") {
        const b = toolBlock(msg, i);
        startTool(msg, b, c, true);
        if (b.args === "" && b.assembled === undefined && b.wire !== undefined) a.toolArgsDelta(b.wire, JSON.stringify(c["arguments"] ?? {}), { cumulative: false });
        assembleTool(b, c["arguments"] ?? {}, c);
      } else if (c["type"] === "text" || c["type"] === "thinking") {
        const kind = c["type"] === "text" ? "text" : "reasoning";
        const text = c["redacted"] === true ? "" : (str(kind === "text" ? c["text"] : c["thinking"]) ?? "");
        const signed = c["textSignature"] !== undefined || c["thinkingSignature"] !== undefined;
        if (have === undefined && text === "" && !signed) return; // Pi's placeholder on a failed run
        const b = have !== undefined && have.kind !== "tool" ? have : openText(msg, i, kind);
        if (text.startsWith(b.text)) addText(msg, b, text.slice(b.text.length));
        endText(msg, b, c);
        if (kind === "reasoning") emitOpaque(msg, b, c);
      } else {
        a.providerRaw(msg.id, EXT_VENDOR, c);
      }
    });
    endOpenText(msg);
    const usage = mapUsage(m["usage"]) ?? msg.usage;
    a.emit({ type: "message.metadata", messageId: msg.id, metadata: AgMeta.parse(messageMetadata(m)) });
    cur = undefined;
    sealing = { id: msg.id, m, ...(usage !== undefined ? { usage } : {}) };
    if (streamed) seal(true);
  }

  // ── other messages ──

  function endMessage(m: Rec): void {
    const role = str(m["role"]);
    if (role === "assistant") return endAssistant(m);
    abandon();
    const turn = ensureTurn();
    if (role === "toolResult") return toolResultMessage(m, turn);
    // Pi repeats the host's own user messages: nothing to add.
    if (role !== "user") frame(role ?? "", m);
  }

  // ── tools ──

  function toolResult(wire: string, turn: string, result: Rec, isError: boolean, extra: { more?: boolean; denied?: boolean; run?: Rec }): void {
    const structured = result["structuredContent"];
    const outcome = extra.denied === true ? "denied" : isError ? "error" : "ok";
    const run: Rec = { ...pick(result, ["usage", "terminate", DETAILS_OMITTED, NESTED_CALLS_OMITTED]), ...extra.run };
    a.toolDone({
      toolCallId: wire,
      turnId: turn,
      messageId: `${turn}:${wire}:result`,
      content: mapContent(result["content"]),
      outcome,
      ...(outcome === "error" ? { isError: true } : {}),
      ...(structured !== undefined ? { structuredContent: structured } : {}),
      ...(Object.keys(run).length > 0 ? { _meta: AgMeta.parse({ [TOOL_RUN_META]: run }) } : {}),
      ...(extra.more === true ? { more: true, preliminary: true } : {}),
    });
  }

  function land(turn: string, { native, wire, event }: Held): void {
    const refused = denied.has(native) && event["durationMs"] === undefined;
    const result: Rec = { ...rec(event["result"]) };
    if (refused && result[UNSURE_CONTENT] !== undefined) result["content"] = result[UNSURE_CONTENT]; // the app refused it: its own words
    toolResult(wire, turn, result, event["isError"] === true, { denied: refused, run: { ...pick(event, ["durationMs"]), ...(event["hostToolName"] !== undefined ? { toolName: event["hostToolName"] } : {}) } });
    denied.delete(native); // one refusal, one call
    for (const [id, ask] of asks) if (ask.toolCallId === wire) asks.delete(id);
  }

  /** Land an end event, or hold it when it parks the run for an answer: Pi
   *  gives such a call a placeholder, and its real result comes in a later run. */
  function finish(turn: string, call: Held): void {
    const { native, wire, event } = call;
    const blocked = event["durationMs"] === undefined && rec(event["result"])?.["terminate"] === true;
    const asked = [...asks.values()].some((ask) => ask.toolCallId === wire);
    if (!blocked || !asked || denied.has(native)) return land(turn, call);
    parked.push(call);
    // The placeholder is not a result, but its text is the host's own: keep it on
    // the ask. Never as the message, which a person reads: it was written for the model.
    const why = mapContent(rec(event["result"])?.["content"]).flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
    for (const [id, ask] of asks) {
      if (ask.toolCallId !== wire || why === "" || why === ask.message) continue;
      if (ask.reason === undefined) asks.set(id, { ...ask, reason: why });
      else if (ask.reason !== why) asks.set(id, { ...ask, metadata: AgMeta.parse({ ...ask.metadata, blockReason: why }) });
    }
  }

  /** The run went on, or was cancelled: the placeholders were the results. */
  function unpark(turn: string): void {
    const calls = parked;
    parked = [];
    for (const call of calls) land(turn, call);
  }

  function beginTool(e: Rec): void {
    const native = str(e["toolCallId"]) ?? "";
    const [wire, ...rest] = waiting.get(native) ?? [];
    if (wire === undefined) return;
    waiting.set(native, rest);
    active.set(native, [...(active.get(native) ?? []), wire]);
  }

  function toolEvent(e: Rec, final: boolean): void {
    const native = str(e["toolCallId"]) ?? "";
    if ((active.get(native) ?? []).length === 0) beginTool(e); // its start event was hidden
    const running = active.get(native) ?? [];
    const wire = running[0];
    // No open call: the event is late, or belongs to an earlier run.
    if (turnId === undefined || wire === undefined) return frame(str(e["type"]) ?? "", e);
    if (final && rec(e["result"])?.["terminate"] !== true) goesOn = true;
    if (running.length > 1) {
      if (final) ended.set(native, [...(ended.get(native) ?? []), e]);
      else frame(str(e["type"]) ?? "", e); // progress of one of several calls: which one is not known
      return;
    }
    if (!final) return toolResult(wire, turnId, rec(e["result"]) ?? {}, false, { more: true });
    active.delete(native);
    landed.set(native, (landed.get(native) ?? 0) + 1);
    finish(turnId, { native, wire, event: e });
  }

  function toolResultMessage(m: Rec, turn: string): void {
    const native = str(m["toolCallId"]) ?? "";
    const n = landed.get(native) ?? 0;
    if (n > 0) {
      landed.set(native, n - 1); // repeats the result already landed
      // Only this message says it, and the result is gone: mark it on its own.
      if (m[NESTED_CALLS_OMITTED] === true) frame("toolResult", pick(m, ["role", "toolCallId", NESTED_CALLS_OMITTED]));
      return;
    }
    const running = active.get(native) ?? [];
    const own: Rec = { ...pick(m, ["isError", "durationMs"]), result: pick(m, ["content", UNSURE_CONTENT, "structuredContent", "usage", DETAILS_OMITTED, NESTED_CALLS_OMITTED]) };
    const events = ended.get(native) ?? [];
    if (events.length > 0 && running[0] !== undefined) {
      // Messages come in call order. Take the end event with this message's
      // content, for the parts only the end event has.
      const said = (r: Rec | undefined): JsonValue => r?.[UNSURE_CONTENT] ?? r?.["content"] ?? [];
      const same = (e: Rec): boolean =>
        e["durationMs"] === own["durationMs"] &&
        JSON.stringify(said(rec(e["result"]))) === JSON.stringify(said(m));
      const matches = events.filter(same);
      const structured = new Set(matches.map((e) => JSON.stringify(rec(e["result"])?.["structuredContent"])));
      active.set(native, running.slice(1));
      // Several end events fit and they differ: which call each belongs to is not
      // known. They stay in `ended`, which carries them at the close.
      if (matches.length === 0 || structured.size > 1) return land(turn, { native, wire: running[0], event: own });
      ended.set(native, events.filter((e) => e !== matches[0]));
      return finish(turn, { native, wire: running[0], event: matches[0]! });
    }
    // A result the host supplied, or one whose end event this listener never got.
    const open = running.length > 0 ? active : waiting;
    const [wire = native, ...rest] = open.get(native) ?? [];
    if (wire === "" || ((open.get(native) ?? []).length === 0 && usedCallIds.has(native))) return frame("toolResult", m);
    open.set(native, rest);
    usedCallIds.add(wire);
    if (deniedEarlier.delete(native)) denied.add(native);
    land(turn, { native, wire, event: { ...own, hostToolName: m["toolName"] ?? "" } });
  }

  // ── closes ──

  /** Whether Pi stopped for an answer. A parked call alone does not say so: Pi
   *  stops only when every call of the step has ended and asked it to. */
  function pauseSignalled(): boolean {
    const open = [...waiting.values(), ...active.values()].some((wires) => wires.length > 0);
    return parked.length > 0 && asks.size > 0 && !goesOn && !open;
  }

  /** The run failed or was cut: keep a signalled pause, else the blocks were the results. */
  function settleParked(turn: string): void {
    if (pauseSignalled()) closePaused(turn);
    else unpark(turn);
  }

  /** Results that could not be matched to one of several calls with the same id. */
  function carryEnded(): void {
    for (const events of ended.values()) for (const e of events) frame("tool_execution_end", e);
    ended.clear();
    for (const e of deniedEarlier.values()) frame(PI_HOST_DENIED, e); // no result came for it
    deniedEarlier.clear();
  }

  function closePaused(turn: string): void {
    const usage = sumUsage(calls);
    endStep();
    a.closeTurnDone(turn, { outcome: { type: "paused", asks: [...asks.values()] }, finishReason: "paused", ...(usage !== undefined ? { usage } : {}) });
    endTurn();
  }

  function closeRun(aborted: boolean): void {
    if (turnId === undefined && turns > 0) return; // a repeated agent_end
    let turn = ensureTurn();
    carryEnded();
    // A hook that throws after a failed call makes Pi report the hook. The first
    // failure is the cause, so it is the one shown.
    const end = last?.["stopReason"] === "error" ? (firstError ?? last) : last;
    const stop = str(end?.["stopReason"]);
    const finished = stop === "stop" || stop === "length";
    if (stop === "aborted" || (aborted && !finished)) {
      unpark(turn);
      endStep();
      a.emit({ type: "turn.abort", turnId: turn, reason: "cancelled" });
      return endTurn();
    }
    if (stop !== "error" && asks.size > 0) return closePaused(turn);
    if (stop === "error" && parked.length > 0) {
      settleParked(turn);
      turn = ensureTurn();
    }
    const usage = sumUsage(calls);
    const withUsage = usage !== undefined ? { usage } : {};
    const raw = str(end?.["rawStopReason"]);
    const typed = raw !== undefined ? rawFinish(str(end?.["api"]) ?? "", raw) : undefined;
    endStep();
    if (stop === "error") {
      const message = str(end?.["errorMessage"]) || RUN_FAILED;
      if (typed === undefined) a.closeTurnError(turn, { message, ...withUsage });
      else a.closeTurnDone(turn, { outcome: { type: "error", message }, finishReason: typed, ...(typed === "safety_blocked" && raw !== undefined ? { safety: [{ category: raw }] } : {}), ...withUsage });
      return endTurn();
    }
    const known: { [k: string]: AgFinishReason } = { stop: "stop", length: "token_limit", toolUse: "tool_call", deferred: "other" };
    const finishReason = typed ?? (stop !== undefined && Object.hasOwn(known, stop) ? known[stop]! : "unknown");
    const fallback = finishReason === "other" || finishReason === "unknown";
    a.closeTurnDone(turn, { outcome: { type: "success" }, finishReason, ...(fallback && stop !== undefined ? { finishReasonRaw: stop } : {}), ...withUsage });
    endTurn();
  }

  function hostError(e: Rec): void {
    abandon();
    carryEnded();
    // An error after a park: the paused turn keeps its asks, and the error gets a turn of its own.
    if (turnId !== undefined) settleParked(turnId);
    const turn = ensureTurn();
    const code = publicErrorCode(e["code"]);
    const reported = AgUsage.safeParse(e["usage"]);
    const usage = sumUsage(reported.success ? [...calls, reported.data] : calls);
    endStep();
    // An error object is not a text the app wrote for its users.
    const message = isObj(e["message"]) ? REQUEST_FAILED : str(e["message"]) || RUN_FAILED;
    a.closeTurnError(turn, { message, ...(code !== undefined ? { code } : {}), ...(usage !== undefined ? { usage } : {}) });
    endTurn();
  }

  /** The prompt and the tool schemas are the host's: leave the message out and
   *  mark its place once, at its start. Nothing else on the stream may depend on
   *  it, so this runs before anything reads the event. */
  function systemMessage(e: Rec): void {
    if (e["type"] !== "message_start") return;
    if (!flushed) ensureTurn();
    a.emitExt(EXT_VENDOR, SYSTEM_OMITTED, pick(rec(e["message"]) ?? {}, ["toolsAdded", "toolsRemoved"]));
  }

  function drive(e: Rec): void {
    if (rec(e["message"])?.["role"] === "system" && e["type"] !== "turn_end") return systemMessage(e);
    if (flushed) return frame(str(e["type"]) || str(e["kind"]) || "", e);
    settle(e);
    const m = rec(e["message"]) ?? {};
    switch (e["type"]) {
      case "agent_start":
        ensureTurn();
        return;
      case "turn_start": {
        const turn = ensureTurn();
        unpark(turn); // a queued message made Pi go on
        goesOn = false;
        endStep();
        stepId = `step_${turn}_${++steps}`;
        a.emit({ type: "step.start", id: stepId, turnId: turn });
        return;
      }
      case "message_start":
        ensureTurn();
        if (m["role"] !== "assistant") return; // message_end repeats it
        abandon();
        // A failure in the step that parked the run.
        if (turnId !== undefined && parked.length > 0) {
          if (m["stopReason"] === "aborted") unpark(turnId);
          else settleParked(turnId);
        }
        cur = openAssistant(m);
        cur.streamed = m["stopReason"] === "pending";
        return;
      case "message_update":
        return update(e);
      case "message_end":
        return endMessage(m);
      case "turn_end": {
        ensureTurn();
        abandon();
        last = m;
        const usage = mapUsage(m["usage"]);
        // Its message events were hidden from this listener.
        if (stepCalls === 0 && usage !== undefined) calls.push(usage);
        endStep(usage);
        return;
      }
      case "agent_end":
        abandon();
        return closeRun(e["aborted"] === true);
      case "tool_execution_start":
        return beginTool(e);
      case "tool_execution_update":
        return toolEvent(e, false);
      case "tool_execution_end":
        return toolEvent(e, true);
      case PI_HOST_ERROR:
        return hostError(e);
      case PI_HOST_ASK: {
        const parsed = AgPausedAsk.safeParse(e["ask"]);
        if (!parsed.success || turnId === undefined) return frame(PI_HOST_ASK, e);
        const wire = parsed.data.toolCallId === undefined ? undefined : (active.get(parsed.data.toolCallId)?.at(-1) ?? waiting.get(parsed.data.toolCallId)?.[0] ?? parsed.data.toolCallId);
        const ask: AgPausedAsk = { ...parsed.data, ...(wire !== undefined ? { toolCallId: wire } : {}) };
        asks.set(ask.askId, ask);
        a.emit({ type: "hitl.ask", turnId, ...ask });
        return;
      }
      case PI_HOST_DENIED: {
        const id = str(e["toolCallId"]);
        // Only for a call still open: a late refusal must not reach the next call with this id.
        const open = [...(active.get(id ?? "") ?? []), ...(waiting.get(id ?? "") ?? [])];
        if (id !== undefined && open.length === 0 && !usedCallIds.has(id)) {
          deniedEarlier.set(id, e); // not a call of this run: its result comes as a message
          return;
        }
        if (id === undefined || open.length === 0) return frame(PI_HOST_DENIED, e);
        denied.add(id);
        return;
      }
      default:
        if (e["kind"] !== undefined) frame(str(e["kind"]) ?? "", e["native"] ?? null);
        else a.emitExt(EXT_VENDOR, "unparsed", { native: e["native"] ?? null });
    }
  }

  return {
    push(native: unknown): AgEvent[] {
      const e = native as Rec; // only createPiNormalizer calls this, with a projected record
      if (e["type"] === UNREADABLE) throw new TypeError("unreadable event");
      drive(e);
      return a.drain();
    },
    flush(): AgEvent[] {
      seal(true);
      abandon();
      carryEnded();
      if (turnId !== undefined && pauseSignalled()) closePaused(turnId);
      // Whether a block was the result is not known, and a flush lands none (INV-FLUSH).
      for (const { event } of parked) frame("tool_execution_end", event);
      endStep();
      const out = [...a.drain(), ...a.flush()];
      endTurn();
      flushed = true; // anything pushed later is late
      return out;
    },
  };
}

/** Pi's report of a run that threw (`Agent.handleRunFailure`). */
function isFailureReport(m: Rec | undefined): boolean {
  return m?.["role"] === "assistant" && (m["stopReason"] === "error" || m["stopReason"] === "aborted") && m["thinkingLevel"] === undefined;
}

/** Apis whose thinking signature is an opaque blob for the same provider. */
function hasOpaqueSignature(api: string): boolean {
  return api === "anthropic-messages" || api === "bedrock-converse-stream" || isGoogle(api);
}

/** Pi's facts about one model call that AgJSON has no field for. */
function messageMetadata(m: Rec): Rec {
  const usage = rec(m["usage"]);
  const mapped = mapUsage(usage);
  const cost = rec(usage?.["cost"]);
  return {
    ...pick(m, [
      "api", "provider", "responseModel", "responseId", "stopReason", "rawStopReason", "endTurn", "timestamp",
      "durationMs", "thinkingLevel", "providerThinkingLevel", "diagnostics", "deferred",
    ]),
    ...(mapped !== undefined && usage !== undefined
      ? {
          ...pick(usage, ["cacheWrite1h", "imageOutput"]),
          ...(cost !== undefined ? { cost } : {}),
          ...(mapped.totalTokens === undefined ? { providerTotalTokens: usage["totalTokens"] ?? 0 } : {}),
        }
      : {}),
  };
}

const UNREADABLE = "__unreadable__";
const RUN_FAILED = "The run ended with an error";

function mintInvokeNonce(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A normalizer for one Pi run. Build a new one for each `prompt()` or
 * `continue()`, push every event the listener receives with its signal, and
 * call `flush()` once when the run settles.
 */
export function createPiNormalizer(options: PiNormalizerOptions = {}): PiNormalizer {
  checkTargetRevision(options?.target, ACCEPTED_REVISIONS);
  const carry = checkCarryErrorText(options?.carryErrorText);
  const { invokeId, threadId } = options ?? {};
  // A caller without types can pass anything here, and these two reach every event.
  const opts: PiNormalizerOptions = typeof threadId === "string" ? { threadId } : {};
  const stem = typeof invokeId === "string" && invokeId !== "" ? invokeId : `pi_${mintInvokeNonce()}`;
  const inner = withAtomicPush(() => createInner(opts, stem));
  return {
    push(native, signal) {
      let e: Rec;
      try {
        e = project(native, signal, carry);
      } catch {
        e = { type: UNREADABLE }; // a getter threw; the guard reports it as an error event
      }
      return inner.push(e);
    },
    flush: () => inner.flush(),
  };
}

export default createPiNormalizer;
export type { AgEvent, JsonValue };

export { PACKAGE } from "./version.js";
