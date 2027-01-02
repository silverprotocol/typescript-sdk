/**
 * `@silverprotocol/pi`: AgJSON normalizer for the Pi agent framework
 * (`@earendil-works/pi-agent-core`, the `Agent` class).
 *
 * Input: each `AgentEvent` an `Agent.subscribe` listener receives, with the
 * run's abort signal as the second argument. Observed at Pi 1.3.0 to 1.12.0.
 * Pi is an OPTIONAL peer and is never imported: events are read structurally.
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
 *    closed turn, so it is only named.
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
  CarryOption,
  CarryOptions,
  UnreadNative,
  UnreadOptions,
  InnerRole,
  Normalizer,
  ReadLimit,
  GrantModeOptions,
  ToolViewOptions,
} from "@silverprotocol/core";
import {
  AgMeta,
  AgPausedAsk,
  AgProviderMeta,
  AgResourceLinkBlock,
  AgUsage,
  REQUEST_FAILED,
  StreamAssembler,
  TOOL_FAILED,
  RESULT_UNKNOWN,
  checkCarryOptions,
  copyJson,
  failureOf,
  memberFilter,
  NORMALIZER_ERROR_MESSAGE,
  publicErrorCode,
  publicErrorText,
  argumentsReadTheSame,
  publicFile,
  publicLink,
  publicNames,
  publicNative,
  publicTitle,
  publicValues,
  readLimit,
  toJsonValueSafe,
  unreadBlock,
  unreadNotice,
  withAtomicPush,
  publicAsk,
  withGrantModes,
  withToolViews,
  AGJSON_VERSION,
  checkTargetRevision,
} from "@silverprotocol/core";
import { NOT_APPROVED } from "./same-input.js";
import { isIdOf } from "./wire-id.js";
import { PI_HOST_ASK, PI_HOST_ASK_END, PI_HOST_CANCELLED, PI_HOST_CLIENT_CALL, PI_HOST_COMPLETE, PI_HOST_DENIED, PI_HOST_ERROR, PI_HOST_INPUT_REPORT, PI_HOST_PROVIDER_EVENT, PI_HOST_STARTED } from "./host-events.js";
import { hidesArguments, withNotAllShown } from "./not-all-shown.js";
import { failureWords, FailureTexts } from "./failure-copies.js";
import { CallFacts, readProviderEvent, type ProviderFact } from "./provider-events.js";

// ─── public surface ──────────────────────────────────────────────────────────

/**
 * The schema revisions this package can emit for: what the option `target` accepts. Today that
 * is its own only. It can be read without creating a normalizer.
 *
 * @beta
 */
export const ACCEPTED_REVISIONS: readonly string[] = Object.freeze([AGJSON_VERSION]);

/** Options for {@link createPiNormalizer}. */
export interface PiNormalizerOptions extends CarryOptions, ToolViewOptions, GrantModeOptions {
  /** The stem of this run's turn and message ids. It must be unique per run
   *  within a thread, also after a restart of your server: a client that has a
   *  closed turn takes nothing more for its id. Default: 64 random bits. Pass
   *  one for repeatable output. */
  invokeId?: string;
  /** The thread the host persists this run under. Pi reports none, so without
   *  it the placeholder `"pi"` is stamped, which is not a thread identity. */
  threadId?: string;
  /** The name of a tool that a person reads, or `undefined`. It goes out as the call's `title`. Pi's events have only the
   *  tool's own name: answer with its `label`, for example. It is asked when a call starts, and has to answer at once.
   *  An answer that is no text, or a function that throws, gives no title.
   *
   * @beta
   */
  toolTitle?: (toolName: string) => string | undefined;
  /** What your app knows of a reply that failed: a `code` of your own, and whether it is worth trying again. It gets Pi's
   *  own assistant message, and has to answer at once. Clients get both at the turn's end, beside the fixed text. This
   *  package reads neither out of the failure's words. A code has to be one word of up to 64 characters; `step_limit` is
   *  left out, because it says that the run reached its limit of steps.
   *
   * @beta
   */
  failedReply?: (message: unknown) => { code?: string; retriable?: boolean } | undefined;
  /** The message types of your own that are saved with the conversation: for each `role`, the members that clients may see.
   *  Such a message goes out as a notice with one `data` block, whose `name` is the role. Only the members named here go
   *  out, each with its whole value. Pi's own roles can't be named.
   *
   *  Name a type only if your `convertToLlm` never gives its messages to the model, and if they hold nothing that a
   *  person wrote. Of a type that isn't named here, only the name goes out, live only: also of one whose name is
   *  misspelt here. An `ext.agjson.left-out` event follows it. Without this option, all of them go out whole, live only.
   *
   * @beta
   */
  savedMessages?: Readonly<Record<string, readonly string[]>>;
  /** Whether a successful turn waits for {@link PI_HOST_COMPLETE} before it closes, so that your checked answer can go
   *  with it. `flush()` closes it without one. Default `false`.
   *
   * @beta
   */
  hostCompletion?: boolean;
  /** Whether clients get the reason of a failure that Pi or the provider worded:
   *  a failed run, a refusal, a tool that threw, arguments Pi could not read.
   *  Default `false`: a fixed text stands in its place. With `true` the reason is
   *  carried with known credential forms removed. That is no guarantee: a secret
   *  in another form passes. */
  carryErrorText?: boolean;
  /** Whether a notice for something this package cannot map also holds Pi's
   *  original, as `native`. Default `false`. What the package leaves out of every
   *  event is left out of it too: the system prompt, tool schemas, a tool's
   *  `details`, members named for a credential, and the values that the other
   *  options keep out. */
  carryOriginal?: boolean;
  /**
   * How many events that can't be read a very long run survives: a whole number from 0 to 16, by default 2. It counts
   * only past core's limit for one run; see "Very long runs" in core's README.
   *
   * @beta
   */
  spares?: number;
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

/** What the app asked for: the reasons of failures, and the kinds that stay out by default. */
type Carry = Readonly<Record<CarryOption, boolean>> & { readonly saved?: ReadonlyMap<string, readonly string[]> };

/** Stands for Pi's thinking level where that stays out: {@link isFailureReport}
 *  needs to know that there was one. Internal, like {@link UNSURE_CONTENT}. */
const HAD_LEVEL = "__had_level__";

/** Pi's own name of an event whose value this package cannot use. Internal. */
const MALFORMED = "__malformed__";
/** With `carryOriginal`: the native of an event that may end as a notice, ready to go out. Internal. */
const ORIGINAL = "__original__";
/** Members of an event that no Pi type declares, with their values. Internal. */
const UNDECLARED = "__undeclared__";
/** On a call of a projected reply, or on its start: no event can hold all of its arguments. */
const NOT_SHOWN = "__not_all_shown__";
/** Beside an original, or in a record that goes out as a whole: `savedMessages` left something out of it. It never goes out
 *  itself: {@link takeMarks} takes it from there, and the event gets its sign. */
const LEFT_OUT = "__left_out__";
/** On a reply that failed: what the app said of it. Internal. */
const SAID = "__said__";
/** The type of what a flush says first when the run's signal is aborted. Internal. */
const SIGNALLED = "__signalled__";
/** On a question that comes after the run was told to stop. Internal. */
const STOPPED = "__stopped__";

/** What Pi's types declare, at 1.3.0 to 1.12.0. */
const members = (names: string): ReadonlySet<string> => new Set(names.split(" "));
const EVENT_MEMBERS: { [type: string]: ReadonlySet<string> } = {
  agent_start: members("type"),
  agent_end: members("type messages"),
  turn_start: members("type"),
  turn_end: members("type message toolResults"),
  message_start: members("type message"),
  message_end: members("type message"),
  tool_execution_start: members("type toolCallId toolName args"),
  tool_execution_update: members("type toolCallId toolName args partialResult"),
  tool_execution_end: members("type toolCallId toolName result isError durationMs"),
};
const MESSAGE_MEMBERS: { [role: string]: ReadonlySet<string> } = {
  assistant: members("role content api provider model responseModel responseId providerThinkingLevel thinkingLevel diagnostics usage stopReason deferred errorMessage rawStopReason endTurn timestamp durationMs"),
  toolResult: members("role toolCallId toolName content structuredContent details usage nestedCalls isError timestamp durationMs settles resultFor"), // the last two are this package's own, from its converter
};
const PART_MEMBERS: { [type: string]: ReadonlySet<string> } = {
  text: members("type text textSignature"),
  thinking: members("type thinking thinkingSignature redacted"),
  toolCall: members("type id name arguments thoughtSignature namespace argumentsError"),
  image: members("type data mimeType"),
};
/** The kinds of parts that Pi's types name, in a reply or in a tool's result. */
const PART_KINDS: ReadonlySet<unknown> = members("text thinking toolCall image");
const ALL_PART_MEMBERS: ReadonlySet<string> = new Set([...Object.values(PART_MEMBERS).flatMap((names) => [...names])]);

/** Whether Pi's types say what a part is. One that lost its `type` still counts if every member is known. */
function isKnownPart(c: JsonValue): boolean {
  const part = rec(c);
  if (part === undefined) return false;
  return part["type"] === undefined ? Object.keys(part).every((k) => ALL_PART_MEMBERS.has(k)) : PART_KINDS.has(part["type"]);
}

/** Whether something stands where Pi declares a name or an id that can't be one: an object, or a list with one in it. */
const isNoName = (v: unknown): boolean => (Array.isArray(v) ? v.some((x) => typeof x === "object" && x !== null) : isObj(v));
/** The same for a number, a time, or a yes or no. */
const isNoFact = (v: unknown): boolean => v !== undefined && v !== null && typeof v !== "number" && typeof v !== "boolean";

/** A member with something to tell: no Pi type declares it, or it holds something of another form. */
interface Odd {
  name: string;
  value: unknown;
  reason: "unknown" | "malformed";
  /** With the original asked for, it stands in its place, so the notice has only its name. */
  staysInPlace: boolean;
}

/** Members that no Pi type declares, by their names. What a tool, the model or the app put in has names of theirs, and none of
 *  those is told. What an option keeps out isn't looked at without it. */
function undeclared(e: { [k: string]: unknown }, carry: Carry): Odd[] {
  const out: Odd[] = []; // two parts of a reply can have the same one
  // With `savedMessages`, a message of the app's own that stands where Pi has a record is told of once, as a whole. Its members have no notices of their own.
  const isOwn = (o: unknown): boolean => carry.saved !== undefined && isObj(o) && typeof o["role"] === "string" && !PI_ROLES.has(o["role"]);
  const look = (o: unknown, declared: ReadonlySet<string> | undefined, at = "", staysInPlace = false): void => {
    if (isObj(o) && o !== e && o !== e["message"] && isOwn(o)) return void out.push({ name: `${at}role`, value: o, reason: "unknown", staysInPlace });
    if (isObj(o) && declared !== undefined) for (const [k, v] of Object.entries(o)) if (!declared.has(k) && v !== undefined && k !== "__proto__") out.push({ name: at + k, value: v, reason: "unknown", staysInPlace });
  };
  const check = (o: { [k: string]: unknown }, names: readonly string[], numbers: readonly string[], at = ""): void => {
    if (isOwn(o)) return;
    for (const k of names) if (isNoName(o[k])) out.push({ name: at + k, value: o[k], reason: "malformed", staysInPlace: true });
    for (const k of numbers) if (isNoFact(o[k])) out.push({ name: at + k, value: o[k], reason: "malformed", staysInPlace: false });
  };
  const type = e["type"] as string;
  look(e, Object.hasOwn(EVENT_MEMBERS, type) ? EVENT_MEMBERS[type] : undefined);
  const m = type === "message_end" ? e["message"] : undefined;
  if (!isObj(m) || (m["role"] !== "assistant" && m["role"] !== "toolResult")) return out;
  look(m, MESSAGE_MEMBERS[m["role"]]);
  if (m["role"] === "assistant") {
    check(m, WORDS.filter((k) => k !== "model" && (carry.carrySessionSettings || k !== "thinkingLevel")), ["endTurn", "timestamp", "durationMs"]);
    const { usage, deferred, diagnostics } = m;
    look(usage, USAGE_DECLARED, "usage.");
    if (isObj(usage)) {
      check(usage, [], USAGE_MEMBERS, "usage.");
      if (carry.carryCost) look(usage["cost"], COST_DECLARED, "usage.cost.", true);
      if (carry.carryCost && isObj(usage["cost"])) check(usage["cost"], [], COST_MEMBERS, "usage.cost.");
    }
    look(deferred, DEFERRED_DECLARED, "deferred.", true);
    if (isObj(deferred)) check(deferred, DEFERRED_WORDS, ["expiresAt", "pollAfterMs"], "deferred.");
    for (const d of carry.carryDiagnostics && Array.isArray(diagnostics) ? diagnostics : []) {
      look(d, DIAGNOSTIC_DECLARED, "diagnostics.", true);
      if (isObj(d)) check(d, ["type"], [], "diagnostics.");
    }
  }
  if (m["role"] === "assistant" && Array.isArray(m["content"])) {
    for (const c of m["content"]) if (isObj(c) && typeof c["type"] === "string" && Object.hasOwn(PART_MEMBERS, c["type"])) look(c, PART_MEMBERS[c["type"]], "", c["type"] === "image");
  }
  return out;
}

/** Without the system prompt, which no package sends, and without the kinds of
 *  values that stay out by default, by Pi's names for them. */
function withoutKept(v: JsonValue, carry: Carry): JsonValue {
  if (Array.isArray(v)) return v.map((x) => withoutKept(x, carry));
  if (!isObj(v)) return v;
  if (v["role"] === "system") return { role: "system" };
  const out = (k: string): boolean =>
    (k === "cost" && !carry.carryCost) || k === "providerThinkingLevel" || (k === "thinkingLevel" && !carry.carrySessionSettings) || (k === "diagnostics" && !carry.carryDiagnostics);
  return Object.fromEntries(Object.entries(v as Rec).filter(([k]) => !out(k)).map(([k, x]) => [k, withoutKept(x, carry)]));
}

/** Whether something was left out for `savedMessages` that needs a sign. A type that is named needs none: the app chose its members. */
interface LeftOut { any: boolean }

/** With `savedMessages`, of each message of the app's own only the type: what may go out of one that is named stands in its notice. */
function withoutOwn(v: JsonValue, carry: Carry, left: LeftOut): JsonValue {
  if (carry.saved === undefined) return v;
  if (Array.isArray(v)) return v.map((x) => withoutOwn(x, carry, left));
  if (!isObj(v)) return v;
  const role = v["role"];
  if (typeof role === "string" && !PI_ROLES.has(role)) {
    if (!carry.saved.has(role) && Object.keys(v).length > 1) left.any = true;
    return { role };
  }
  return Object.fromEntries(Object.entries(v as Rec).map(([k, x]) => [k, withoutOwn(x, carry, left)]));
}

/** How core treats an original that goes along: what a rule for every package or an
 *  option takes out leaves no mark, and a tool's own records do. */
function unread(carry: Carry, limit: ReadLimit, left: LeftOut = { any: false }): UnreadOptions {
  return {
    limit,
    carryOriginal: carry.carryOriginal,
    carryErrorText: carry.carryErrorText,
    reduce: (v) => withoutOwn(withoutKept(v, carry), carry, left),
    hide: (v) => withFailedResults(v, carry.carryErrorText),
    leaveOut: ["details", "nestedCalls"],
  };
}

/** The `native` of a notice, and its mark. */
function original(v: unknown, carry: Carry, limit: ReadLimit): Rec {
  const left: LeftOut = { any: false };
  const { native, partial } = unreadNotice({ unit: "event", reason: "other", original: v }, unread(carry, limit, left));
  return { ...pick({ native, partial }, ["native", "partial"]), ...(left.any ? { [LEFT_OUT]: true } : {}) };
}

const USAGE_MEMBERS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning", "imageOutput", "totalTokens"];
const COST_MEMBERS = ["input", "output", "cacheRead", "cacheWrite", "total", "totalFromProvider"];
const DEFERRED_WORDS = ["provider", "modelId", "api", "id"];
const USAGE_DECLARED: ReadonlySet<string> = new Set([...USAGE_MEMBERS, "cost"]);
const COST_DECLARED: ReadonlySet<string> = new Set(COST_MEMBERS);
/** `data` is known and left out: see {@link projectMessage}. */
const DEFERRED_DECLARED: ReadonlySet<string> = new Set([...DEFERRED_WORDS, "expiresAt", "pollAfterMs", "data"]);
const DIAGNOSTIC_DECLARED = members("type timestamp error details");

/** Of `keys`, what is a number or a yes or no, as Pi declares it. A text under such a name isn't sent. */
function facts(from: { [k: string]: unknown }, keys: readonly string[]): Rec {
  return pick(from, keys.filter((k) => typeof from[k] === "number" || typeof from[k] === "boolean"));
}
/** A name or an id goes out as it came, but for known forms of keys. Another text under such a name, one with blanks, is read as one that nobody
 *  knows, and an object goes out only with `carryOriginal`. Not for signatures: Pi keeps a whole record of OpenAI in one, with spaces. */
function word(v: JsonValue, carry: Carry, limit: ReadLimit, left: LeftOut = { any: false }): JsonValue {
  if (typeof v === "string" && !/\s/.test(v)) return once("text", v, (x) => failureWords(x));
  const read = (): JsonValue => publicNative(withoutOwn(v, carry, left), { carryErrorText: carry.carryErrorText, limit });
  return typeof v === "string" && !/^\s*data:/i.test(v) ? once("word", v, read) : read(); // a `data:` text counts toward the limit each time
}
/** Of the names in {@link words}, those that are ids. One with a piece replaced looks like an id and leads nowhere, so it is left out whole. */
const IDS: ReadonlySet<string> = new Set(["responseId", "id"]);
function words(o: Rec, keys: readonly string[], carry: Carry, limit: ReadLimit): Rec {
  const left: LeftOut = { any: false };
  // These two are read here, and such a value of them goes nowhere.
  const isOnlyRead = (k: string): boolean => k === "model" || (k === "thinkingLevel" && !carry.carrySessionSettings);
  const out = Object.fromEntries(
    Object.entries(o)
      .filter(([k, v]) => carry.carryOriginal || !keys.includes(k) || !isNoName(v))
      .map(([k, v]): [string, JsonValue] => [k, keys.includes(k) ? word(v, carry, limit, isOnlyRead(k) ? undefined : left) : v])
      .filter(([k, v]) => !keys.includes(k) || !IDS.has(k) || typeof o[k] !== "string" || v === o[k]),
  );
  return left.any ? { ...out, [LEFT_OUT]: true } : out;
}
const WORDS = ["api", "provider", "model", "responseModel", "responseId", "thinkingLevel", "stopReason", "rawStopReason"];
/** The addresses of pages, read for user names, passwords and known keys. What signs a link stays. A title that is the address once more
 *  reads the same as it. */
function withCleanLinks(v: JsonValue, carry: Carry, limit: ReadLimit): JsonValue {
  if (Array.isArray(v)) return v.map((x) => withCleanLinks(x, carry, limit));
  if (!isObj(v)) return v;
  const { url, source } = v as Rec;
  return Object.fromEntries(Object.entries(v as Rec).map(([k, x]): [string, JsonValue] => {
    if (typeof x !== "string") return [k, withCleanLinks(x, carry, limit)];
    if (k === "url" || k === "source" || (k === "title" && (x === url || x === source))) return [k, publicLink(x, { limit })];
    return [k, k === "title" ? publicTitle(x) : k === "reasonRaw" ? word(x, carry, limit) : x];
  }));
}

/** In a record that goes out as a whole: with `carryOriginal`, the members that no Pi type declares stay in their place,
 *  cleaned as any original. Without it there are none. */
function unlisted(o: { [k: string]: unknown }, declared: ReadonlySet<string>, carry: Carry, limit: ReadLimit): Rec {
  if (!carry.carryOriginal) return {}; // it only saves work: `memberFilter` takes them out by itself
  const left: LeftOut = { any: false };
  const out = rec(memberFilter(unread(carry, limit, left))("record", pick(o, Object.keys(o).filter((k) => !declared.has(k))), {}, { limit }).value) ?? {};
  return left.any ? { ...out, [LEFT_OUT]: true } : out;
}

/** `v` without the {@link LEFT_OUT} marks in it, which `left` then has. */
function takeMarks(v: JsonValue, left: LeftOut): JsonValue {
  if (Array.isArray(v)) return v.map((x) => takeMarks(x, left));
  if (!isObj(v)) return v;
  if (v[LEFT_OUT] !== undefined) left.any = true;
  return Object.fromEntries(Object.entries(v as Rec).filter(([k]) => k !== LEFT_OUT).map(([k, x]) => [k, takeMarks(x, left)]));
}

/** A native's `usage` with the members Pi declares, for a tool fills its own; and
 *  without what it cost unless the app asked for it. */
function withoutCost(o: Rec, carry: Carry, limit: ReadLimit): Rec {
  const usage = rec(o["usage"]);
  if (usage === undefined) return o;
  const cost = rec(usage["cost"]);
  return { ...o, usage: { ...facts(usage, USAGE_MEMBERS), ...(carry.carryCost && cost !== undefined ? { cost: { ...facts(cost, COST_MEMBERS), ...unlisted(cost, COST_DECLARED, carry, limit) } } : {}) } };
}

/** All that is kept of a system message: the prompt and the tool schemas stay
 *  out of the copy, so no path can emit them. */
function systemCounts(m: { [k: string]: unknown }): Rec {
  const count = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
  return { role: "system", toolsAdded: count(m["toolsAdded"]), toolsRemoved: count(m["toolsRemoved"]) };
}

function projectMessage(m: unknown, carry: Carry, limit: ReadLimit): Rec {
  if (!isObj(m)) return {};
  if (m["role"] === "system") return systemCounts(m);
  if (m["role"] === "toolResult") {
    const result = withoutCost(rec(json(m, carry.carryErrorText)) ?? {}, carry, limit);
    return withoutRecords(m["isError"] === true ? failedResult(result, false, carry.carryErrorText) : result);
  }
  if (m["role"] !== "assistant") return rec(json(m, carry.carryErrorText)) ?? {};
  const out = words(withoutCost(pick(m, ASSISTANT_KEYS), carry, limit), WORDS, carry, limit);
  for (const k of ["endTurn", "timestamp", "durationMs"]) if (facts(m, [k])[k] === undefined) delete out[k];
  if (out["thinkingLevel"] !== undefined) out[HAD_LEVEL] = true;
  if (!carry.carrySessionSettings) delete out["thinkingLevel"];
  delete out["providerThinkingLevel"]; // only Pi's next request needs it, and Pi has it in its own messages
  const why = str(out["errorMessage"]) ?? "";
  if (out["errorMessage"] !== undefined) out["errorMessage"] = why === "" ? "" : wordsOf(why, carry.carryErrorText);
  // The provider's word for why it stopped: a reason, not an error text, so it stays.
  // {@link word} hands back as it came what looks like bytes. Here that is read too.
  if (typeof out["rawStopReason"] === "string") out["rawStopReason"] = once("text", out["rawStopReason"], (x) => failureWords(x));
  if (Array.isArray(out["content"])) out["content"] = out["content"].map((c) => withArgumentsError(c, carry.carryErrorText));
  if (carry.carryDiagnostics && Array.isArray(m["diagnostics"])) {
    // Type and code only: the rest can hold a URL, a response body or a stack.
    out["diagnostics"] = m["diagnostics"].filter(isObj).map((d) => {
      const own = isObj(d["error"]) ? d["error"]["code"] : undefined;
      const code = typeof own === "number" ? own : publicErrorCode(own);
      return { ...words(pick(d, ["type"]), ["type"], carry, limit), ...(code !== undefined ? { code } : {}), ...(hasDetails(d["details"]) ? { [DETAILS_OMITTED]: true } : {}), ...unlisted(d, DIAGNOSTIC_DECLARED, carry, limit) };
    });
  }
  // `data` is provider conversion state with no declared content.
  if (isObj(m["deferred"])) out["deferred"] = { ...words(pick(m["deferred"], DEFERRED_WORDS), DEFERRED_WORDS, carry, limit), ...facts(m["deferred"], ["expiresAt", "pollAfterMs"]), ...unlisted(m["deferred"], DEFERRED_DECLARED, carry, limit) };
  return out;
}

/** `out`, the projected reply `m`, with a mark on each call of which no event can hold all arguments. */
function markHidden(m: { [k: string]: unknown }, out: Rec): Rec {
  const { content } = m;
  if (m["role"] !== "assistant" || !Array.isArray(content) || !Array.isArray(out["content"])) return out;
  const isHiding = (c: unknown): boolean => isObj(c) && c["type"] === "toolCall" && hidesArguments(c["arguments"]);
  return { ...out, content: out["content"].map((c, i) => (isObj(c) && isHiding(content[i]) ? { ...(c as Rec), [NOT_SHOWN]: true } : c)) };
}

/** The members of one streamed update. Never the message, never `partial`. */
function projectUpdate(e: { [k: string]: unknown }, carry: Carry, limit: ReadLimit): Rec {
  const a = isObj(e["assistantMessageEvent"]) ? e["assistantMessageEvent"] : {};
  const m = isObj(e["message"]) ? e["message"] : {};
  const out: Rec = {
    type: "message_update",
    ...pick(a, ["contentIndex", "delta", "content", "toolCall"]),
    kind: str(a["type"]) ?? "",
    message: withoutCost(pick(m, ["role", "model", "api", "provider", "usage"]), carry, limit),
  };
  if (out["toolCall"] !== undefined) out["toolCall"] = withArgumentsError(out["toolCall"], carry.carryErrorText);
  const i = num(a["contentIndex"]);
  const block: unknown = i !== undefined && Array.isArray(m["content"]) ? m["content"][i] : undefined;
  // What the update itself does not carry: a call's identity, a block's signature.
  if (isObj(block)) out["block"] = pick(block, ["id", "name", "textSignature", "thinkingSignature", "redacted"]);
  return out;
}

const KNOWN = new Set([
  "agent_start", "agent_end", "turn_start", "turn_end", "message_start", "message_update", "message_end",
  "tool_execution_start", "tool_execution_update", "tool_execution_end", PI_HOST_ERROR, PI_HOST_ASK, PI_HOST_CLIENT_CALL, PI_HOST_DENIED, PI_HOST_ASK_END, PI_HOST_PROVIDER_EVENT, PI_HOST_CANCELLED, PI_HOST_COMPLETE, PI_HOST_STARTED,
]);

/** An event as this package reads it, with what a notice about it would need. */
function project(e: unknown, signal: { readonly aborted: boolean } | undefined, carry: Carry, limit: ReadLimit): Rec {
  const out = read(e, signal, carry, limit);
  if (out["type"] === PI_HOST_PROVIDER_EVENT) return out; // the rest of it comes in Pi's own events
  if (out["type"] === PI_HOST_INPUT_REPORT) return out; // core reads it, and tells of a member that nobody knows
  if (isObj(e) && KNOWN.has(out["type"] as string)) {
    const extra = undeclared(e, carry);
    if (extra.length > 0) out[UNDECLARED] = extra.map(({ name, value, reason, staysInPlace }) => ({ name, reason, own: carry.carryOriginal && !staysInPlace ? original(value, carry, limit) : {} }));
  }
  if (!carry.carryOriginal) return out;
  if (!isObj(e) || e["type"] !== "message_update") return { ...out, [ORIGINAL]: original(e, carry, limit) };
  // Each update holds the whole message so far, twice. An ordinary one needs no original.
  if (UPDATE_KINDS.has(out["kind"]) && out["contentIndex"] !== undefined) return out;
  const a = e["assistantMessageEvent"];
  const left = e["message"] !== undefined || (isObj(a) && a["partial"] !== undefined);
  return { ...out, [ORIGINAL]: { ...original({ ...e, message: undefined, ...(isObj(a) ? { assistantMessageEvent: { ...a, partial: undefined } } : {}) }, carry, limit), ...(left ? { partial: true } : {}) } };
}

/** What a streamed update can be. The last three are not sent as one: Pi's messages say the same. */
const UPDATE_KINDS: ReadonlySet<unknown> = members("text_start text_delta text_end thinking_start thinking_delta thinking_end toolcall_start toolcall_delta toolcall_end start done error");

function read(e: unknown, signal: { readonly aborted: boolean } | undefined, carry: Carry, limit: ReadLimit): Rec {
  if (!isObj(e) || typeof e["type"] !== "string") return { type: "" };
  const type = e["type"];
  const malformed: Rec = { type: MALFORMED, name: type };
  switch (type) {
    case "agent_start":
    case "turn_start":
      return { type };
    case "agent_end": // its `messages` repeat the run
      return { type, aborted: isAborted(signal) };
    case "turn_end": // its `toolResults` repeat the run
      return { type, message: projectMessage(e["message"], carry, limit) };
    case "message_start":
    case "message_end":
      if (!isObj(e["message"]) || typeof e["message"]["role"] !== "string") return malformed;
      return { type, message: type === "message_end" ? markHidden(e["message"], projectMessage(e["message"], carry, limit)) : projectMessage(e["message"], carry, limit) };
    case "message_update":
      if (!isObj(e["message"]) || !isObj(e["assistantMessageEvent"])) return malformed;
      return projectUpdate(e, carry, limit);
    case "tool_execution_start":
      if (typeof e["toolCallId"] !== "string") return malformed;
      return { type, ...pick(e, ["toolCallId", "toolName"]), ...(hidesArguments(e["args"]) ? { [NOT_SHOWN]: true } : {}) };
    case "tool_execution_update":
    case "tool_execution_end": {
      if (typeof e["toolCallId"] !== "string") return malformed;
      const result = withoutCost(rec(json(type === "tool_execution_end" ? e["result"] : e["partialResult"], carry.carryErrorText)) ?? {}, carry, limit);
      return { type, ...pick(e, ["toolCallId", "isError", "durationMs"]), toolName: str(e["toolName"]) ?? "", result: withoutRecords(e["isError"] === true ? failedResult(result, ownFailure(e, result), carry.carryErrorText) : result) };
    }
    case PI_HOST_INPUT_REPORT:
      return rec(json(e)) ?? malformed;
    case PI_HOST_COMPLETE:
      return { type, ...(e["result"] !== undefined ? { result: json(e["result"], carry.carryErrorText) } : {}) };
    case PI_HOST_PROVIDER_EVENT:
      return { type, facts: withCleanLinks(json(readProviderEvent(e["data"]), carry.carryErrorText), carry, limit) };
    default: {
      if (!KNOWN.has(type)) return { type: "", kind: type };
      const native = rec(withoutInternal(withoutPrivate(json(isError(e) ? hostMembers(e, carry.carryErrorText) : e, carry.carryErrorText)))) ?? {};
      if (type === PI_HOST_ERROR && typeof native["message"] === "string") native["message"] = failureWords(native["message"]);
      return native;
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
  const { type, code, retriable, usage, ask, toolCallId, askId, toolName, serverName } = e;
  return { type, code, retriable, usage, ask, toolCallId, askId, ...(type === PI_HOST_ASK ? { toolName, serverName } : {}), ...(type === PI_HOST_ERROR ? { message: failureOf("request", { text: e["message"] }, carry).message } : {}) };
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

/** What was read in this turn already. Pi says a failure in up to three events, and reading a long text takes time. */
let readings: Map<string, JsonValue> | undefined;
/** Runs `push` with the readings of its own normalizer. */
function withReadings<T>(own: Map<string, JsonValue>, push: () => T): T {
  const outer = readings; // a function of the app can push into another normalizer
  readings = own;
  try {
    return push();
  } finally {
    readings = outer;
  }
}
/** `read(v)`, or what it gave for the same value before. `read` depends on nothing but `v` and the options. */
function once<T extends JsonValue>(kind: string, v: T, read: (v: T) => JsonValue): JsonValue {
  const key = readings === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);
  if (readings === undefined || key.length < 1_000) return read(v); // quicker than looking it up
  const at = `${kind} ${key}`;
  const now = readings.get(at) ?? read(v);
  readings.set(at, now);
  return now;
}

/** A failure's text that Pi or a provider worded, as clients may read it. */
const wordsOf = (text: unknown, carry: boolean): string => (carry && typeof text === "string" && text !== "" ? (once("text", text, (x) => failureWords(x)) as string) : REQUEST_FAILED);

/** The member of a projected failure that keeps a content whose author Pi does not
 *  name. The normalizer uses it only when the app says that it refused the call, and
 *  reads it only then ({@link cleanContent}).
 *  INVARIANT: it holds the original text, keys too, so nothing may emit a projected
 *  record before {@link withoutInternal} has run over it. */
const UNSURE_CONTENT = "__unsure_content__";

/** A call's `argumentsError` is Pi's text about arguments it could not read. The fixed text for a tool stands on results only. */
function withArgumentsError(c: JsonValue, carry: boolean): JsonValue {
  const call = rec(c);
  return call?.["type"] === "toolCall" && call["argumentsError"] !== undefined
    ? { ...call, argumentsError: wordsOf(call["argumentsError"], carry) }
    : c;
}

/** The names of what a provider signed or sealed and needs back unchanged. The same list in every package, and Pi's own two
 *  names for a signature. A name that ends like a login's is none. */
const SEALED = /^(?:signature|thought_?[sS]ignature|textSignature|thinkingSignature|encrypted[_A-Z].*)$/s;
const OF_A_LOGIN = /(?:password|passwd|passphrase|secret|token|credentials?|cookie|authorization|api_?key|(?:private|secret|access)_?key)$/i;
/** A name alone proves nothing: the value has to look sealed too, and to be no key. A longer one can hold the form of a key by chance. */
const goesBack = (name: string, v: string): boolean =>
  SEALED.test(name) && !OF_A_LOGIN.test(name) && /^[\w+/=-]+$/.test(v) && (v.length > 300 || publicErrorText(v.replace(/={1,2}$/, "")) !== "[removed]");
/** `now`, the cleaned copy of `was`, with each such text in its place unchanged. */
function withSeals(was: JsonValue, now: JsonValue): JsonValue {
  if (Array.isArray(was) && Array.isArray(now)) return now.map((x, i) => (i < was.length ? withSeals(was[i]!, x) : x));
  const [before, after] = [rec(was), rec(now)];
  if (before === undefined || after === undefined) return now;
  const out: Rec = { ...after };
  const [nameOf, valueOf] = [publicNames(before, { failure: true }), publicValues(before)];
  for (const [k, x] of Object.entries(before)) {
    const y = Object.hasOwn(after, k) ? after[k] : undefined;
    if (typeof x === "string" && goesBack(k, x) && nameOf(k) === k && valueOf(k, x) === x) out[k] = x;
    else if (SEALED.test(k) && typeof y === "string") out[k] = failureWords(y); // no sealed one
    else if (y !== undefined) out[k] = withSeals(x, y);
  }
  return out;
}

/** What a failed tool gave is the tool's: none of it goes for its size. */
const noLimit = (): ReadLimit => ({ left: Number.MAX_SAFE_INTEGER });

/** The content of a failed result. Every part of it: one that goes out whole can repeat the failure too. */
const cleanContent = (content: JsonValue | undefined): JsonValue => (content === undefined ? [] : once("content", content, readContent));
function readContent(content: JsonValue): JsonValue {
  if (typeof content === "string") return cleanText(content);
  return arr(content).map((c): JsonValue => {
    const b = rec(c);
    if (b?.["type"] === "text" && typeof b["text"] === "string") return { ...b, text: cleanText(b["text"]), ...(typeof b["textSignature"] === "string" ? { textSignature: cleanMember("textSignature", b["textSignature"]) } : {}) };
    if (b?.["type"] === "image" && typeof b["data"] === "string" && typeof b["mimeType"] === "string") return { ...b, ...cleanPicture(b) };
    // The caller decides whether the words go out. Each text is read as the words of a failure, a link too: its signature opens the file.
    return withSeals(c, cleanTexts(publicNative(c, { carryErrorText: true, limit: noLimit() })));
  });
}

/** The two members of a picture, as they may go out. */
const cleanPicture = (b: Rec): Rec => Object.fromEntries(["data", "mimeType"].flatMap((k) => (typeof b[k] === "string" ? [[k, cleanMember(k, b[k])]] : [])));

/** The members that hold the bytes of a file. Another text of one is read as any. */
const HOLDS_A_FILE = /^(?:data|blob|bytes)$/;
const cleanMember = (name: string, v: string): string => (goesBack(name, v) ? v : cleanText(v, HOLDS_A_FILE.test(name)));
/** A text that a failed tool gave, or the bytes of a file. */
const cleanText = (v: string, isFile = false): string => publicFile(v, isFile) ?? failureWords(v, noLimit());

/** Every text in `v`, at any depth, the names of members too, but for what goes back and for bytes. */
function cleanTexts(v: JsonValue): JsonValue {
  if (typeof v === "string") return cleanText(v);
  if (Array.isArray(v)) return v.map(cleanTexts);
  if (!isObj(v)) return v;
  const [nameOf, valueOf] = [publicNames(v, { failure: true }), publicValues(v)];
  return Object.fromEntries(Object.entries(v as Rec).map(([k, given]) => {
    const x = valueOf(k, given);
    return [nameOf(k), typeof x === "string" ? cleanMember(k, x) : cleanTexts(x)];
  }));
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
  // Only the tool or the app writes this one, and it can repeat the text.
  if (result["structuredContent"] !== undefined) result["structuredContent"] = once("texts", result["structuredContent"], cleanTexts);
  const [only, ...others] = arr(result["content"]);
  const isOurs = others.length === 0 && rec(only)?.["text"] === NOT_APPROVED;
  if (known || carry || isOurs) return { ...result, content: cleanContent(result["content"]) };
  return { ...result, content: [{ type: "text", text: TOOL_FAILED }], [UNSURE_CONTENT]: result["content"] ?? [] };
}

/** Takes in the words of the failures of a native, where Pi, a provider or a thrown error wrote them. Not those of the app or
 *  its tool, which go out themselves. */
class FailuresSeen {
  readonly texts = new FailureTexts();
  /** Pi's ids of the calls that the app refused, and whether the last end of a call had the tool's or the app's own words. */
  readonly #denied = new Set<string>();
  readonly #isOwn = new Map<string, boolean>();

  read(native: unknown): void {
    if (!isObj(native)) return;
    const { type, message } = native;
    if (type === PI_HOST_ERROR) {
      if (isError(native)) this.texts.add(message);
      else if (isObj(message)) this.texts.add(message["message"]);
      return;
    }
    const id = isObj(message) ? message["toolCallId"] : native["toolCallId"];
    if (type === PI_HOST_DENIED && typeof id === "string") {
      this.#denied.add(id);
      limit(this.#denied);
    }
    if (type === "tool_execution_end" && typeof id === "string") {
      const result = isObj(native["result"]) ? native["result"] : {};
      const isOwn = native["isError"] !== true || this.#denied.has(id) || ownFailure(native, { isError: result["isError"] as JsonValue, terminate: result["terminate"] as JsonValue, content: contentTexts(result["content"]) });
      this.#isOwn.set(id, isOwn);
      limit(this.#isOwn);
      if (!isOwn) this.#words(result["content"]);
    }
    if (!isObj(message)) return;
    if (message["role"] === "assistant") {
      this.texts.add(message["errorMessage"]);
      if (type === "message_end" && Array.isArray(message["content"])) for (const c of message["content"]) if (isObj(c)) this.texts.add(c["argumentsError"]);
    } else if (type === "message_end" && message["role"] === "toolResult" && typeof id === "string") {
      if (message["isError"] === true && this.#isOwn.get(id) !== true && !this.#denied.has(id)) this.#words(message["content"]);
      this.#denied.delete(id);
      this.#isOwn.delete(id);
    }
  }

  #words(content: unknown): void {
    for (const c of contentTexts(content)) this.texts.add(c.text);
  }
}
/** The texts of a result. */
const contentTexts = (content: unknown): { text: string }[] =>
  typeof content === "string" ? [{ text: content }] : Array.isArray(content) ? content.flatMap((c: unknown) => (isObj(c) && typeof c["text"] === "string" ? [{ text: c["text"] }] : [])) : [];

/** Each failed result in a native this package cannot map, treated as any other. */
function withFailedResults(v: JsonValue, carry: boolean): JsonValue {
  if (Array.isArray(v)) return v.map((x) => withFailedResults(x, carry));
  if (!isObj(v)) return v;
  const o: Rec = Object.fromEntries(Object.entries(v as Rec).map(([k, x]) => [k, withFailedResults(x, carry)]));
  if (o["isError"] !== true) return o;
  const failed = (r: Rec): Rec => rec(withoutInternal(failedResult(r, false, carry))) ?? {};
  const result = rec(o["result"]);
  return { ...(o["content"] !== undefined ? failed(o) : o), ...(result !== undefined ? { result: failed(result) } : {}) };
}

/** The reports of the app that are no event of a run. */
const APP_REPORTS: ReadonlySet<string> = new Set([PI_HOST_ERROR, PI_HOST_ASK, PI_HOST_CLIENT_CALL, PI_HOST_DENIED, PI_HOST_ASK_END, PI_HOST_PROVIDER_EVENT, PI_HOST_CANCELLED, PI_HOST_COMPLETE, PI_HOST_STARTED]);
const INTERNAL: ReadonlySet<string> = new Set([UNSURE_CONTENT, HAD_LEVEL, ORIGINAL, UNDECLARED, NOT_SHOWN, STOPPED, SAID]);

const PI_ROLES: ReadonlySet<string> = new Set(["user", "assistant", "toolResult", "system"]);

/** A list that can't be read is refused: left aside, the messages it names would go out whole. */
function savedMessagesOf(option: unknown): Pick<Carry, "saved"> {
  if (option === undefined) return {};
  // A `Map`, or an object that inherits its entries, would read as an empty list.
  const from: unknown = isObj(option) ? Object.getPrototypeOf(option) : undefined;
  const isPlain = from === null || (isObj(from) && Object.getPrototypeOf(from) === null && Object.hasOwn(from, "isPrototypeOf"));
  if (!isObj(option) || !isPlain) throw new TypeError("savedMessages has to be a plain object: for each role, the members that clients may see.");
  const saved = new Map(
    Reflect.ownKeys(option).map((role) => {
      const members: unknown = Reflect.get(option, role);
      if (typeof role !== "string" || role === "" || PI_ROLES.has(role)) throw new TypeError("savedMessages can name only message types of your own.");
      if (!Array.isArray(members) || !members.every((m) => typeof m === "string")) throw new TypeError("savedMessages needs a list of member names for each role.");
      return [role, [...members]];
    }),
  );
  return { saved };
}

/** `v` without the {@link INTERNAL} members, at any depth. */
function withoutInternal(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(withoutInternal);
  if (!isObj(v)) return v;
  return Object.fromEntries(Object.entries(v as Rec).filter(([k]) => !INTERNAL.has(k)).map(([k, x]) => [k, withoutInternal(x)]));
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

/** A host event without system messages, and without a tool's own records wherever
 *  a call is named: an app can put a message or a result of Pi's into an ask. */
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
 *  4). A total, a cost or a count of thinking that is missing from one call would
 *  make the sum wrong, so it is then left out. */
function addUsage(sum: AgUsage | undefined, next: AgUsage): AgUsage {
  if (sum === undefined) return next;
  const add = (k: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens" | "totalTokens" | "costUsd"): number => (sum[k] ?? 0) + (next[k] ?? 0);
  const both = (k: "totalTokens" | "costUsd" | "reasoningTokens"): boolean => sum[k] !== undefined && next[k] !== undefined;
  return {
    inputTokens: add("inputTokens"),
    outputTokens: add("outputTokens"),
    cacheReadTokens: add("cacheReadTokens"),
    cacheWriteTokens: add("cacheWriteTokens"),
    ...(both("reasoningTokens") ? { reasoningTokens: add("reasoningTokens") } : {}),
    ...(both("totalTokens") ? { totalTokens: add("totalTokens") } : {}),
    ...(both("costUsd") ? { costUsd: add("costUsd") } : {}),
  };
}

/** The most entries of a list that a normal run leaves empty. */
const MOST = 1000;
/** Forgets the oldest entry. What it was for is then said once more, or not matched. */
function limit(list: Map<string, unknown> | Set<string>, most = MOST): void {
  for (const oldest of list.keys()) {
    if (list.size <= most) return;
    list.delete(oldest);
  }
}

/** Keeps no entry for an id that has nothing left. */
function keep<T extends number | readonly unknown[]>(map: Map<string, T>, id: string, value: T): void {
  if (typeof value === "number" ? value === 0 : value.length === 0) map.delete(id);
  else map.set(id, value);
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

/** A picture in a reply: the members that Pi declares, and only where they hold bytes and a type. */
const picture = (c: Rec): Rec => ({ type: "image", ...cleanPicture(pick(c, [...(/^[^ \t]+$/.test(str(c["data"]) ?? "") ? ["data"] : []), ...(/^\S+$/.test(str(c["mimeType"]) ?? "") ? ["mimeType"] : [])])) });

/** A part with no typed block. One of a kind that Pi declares goes out as it is, any other as a notice. */
function rawBlock(c: JsonValue, carry: Carry, limit: ReadLimit, left: LeftOut): AgBlock {
  if (isKnownPart(c)) return { type: "provider-raw", vendor: EXT_VENDOR, raw: c };
  return unreadBlock(EXT_VENDOR, { unit: "part", reason: "unknown", name: rec(c)?.["type"], original: c }, unread(carry, limit, left));
}

/** Two JSON values that hold the same, in whatever order their members stand. */
function isSame(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => isSame(x, b[i]));
  if (!isObj(a) || !isObj(b)) return a === b;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && isSame(a[k], b[k]));
}

const LINK_MEMBERS = ["name", "title", "description", "mimeType", "size", "annotations", "_meta"] as const;

/** An MCP link in a tool's result → its block, and behind it one with the members that the block can't hold as they are. One without
 *  a text as its `uri` is no such part. */
function linkBlocks(part: Rec): AgBlock[] | undefined {
  const { type, uri, ...members } = part;
  if (type !== "resource_link" || typeof uri !== "string") return undefined;
  const held: Rec = {};
  for (const k of LINK_MEMBERS) {
    if (!Object.hasOwn(members, k)) continue;
    const read = AgResourceLinkBlock.shape[k].safeParse(members[k]);
    if (!read.success || !isSame(members[k], read.data)) continue;
    held[k] = members[k]!;
    delete members[k];
  }
  const block = AgResourceLinkBlock.parse({ type: "resource-link", uri, ...held });
  return Object.keys(members).length > 0 ? [block, { type: "provider-raw", vendor: EXT_VENDOR, raw: members }] : [block];
}

/** Tool result content → blocks. An untyped Pi tool can omit `content`. */
function mapContent(v: JsonValue | undefined): AgBlock[] {
  if (typeof v === "string") return [{ type: "text", text: v }];
  return arr(v).flatMap((c): AgBlock | AgBlock[] => {
    const b = rec(c);
    const link = b === undefined ? undefined : linkBlocks(b);
    if (link !== undefined) return link;
    const signature = str(b?.["textSignature"]);
    if (b?.["type"] === "text" && typeof b["text"] === "string") {
      return { type: "text", text: b["text"], ...(signature !== undefined ? { providerMetadata: AgProviderMeta.parse({ textSignature: signature }) } : {}) };
    }
    if (b?.["type"] === "image" && typeof b["data"] === "string" && typeof b["mimeType"] === "string") {
      return { type: "image", source: { type: "base64", mediaType: b["mimeType"], data: b["data"] } };
    }
    // The tool wrote it, or a server that the app connected: it goes out whole, also if its kind is new.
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
interface TextBlock { kind: "text" | "reasoning"; id: string; text: string; held: string; ended: boolean; meta?: string; sealed?: string }
interface ToolBlock { kind: "tool"; native?: string; wire?: string; name?: string; held: string[]; args: string; assembled?: string }
type Block = TextBlock | ToolBlock;
/** A tool call's end event that has not landed: `wire` is its AgJSON call id. */
interface Held { native: string; wire: string; event: Rec }
interface OpenMessage { id: string; api: string; blocks: Map<number, Block>; usage?: AgUsage; streamed: boolean }

/** Says, of the event that was pushed last, that a later one is compared with it or lets it out. */
interface HeldNote {
  last: boolean;
  /** How much of long texts may still be read in the event that is pushed now: for all its pieces together. */
  limit: ReadLimit;
}

/**
 * What core has to keep of an event, to rebuild this package after one it could not read. A rebuild drops its output,
 * so what an event only brought to the clients can go: results, an app's own messages, originals, and a reply that is
 * said again. Not an event that the package itself still holds.
 */
function remember(native: unknown, held: HeldNote): unknown {
  const e = rec(native as JsonValue);
  if (e === undefined || held.last) return native;
  const { [ORIGINAL]: _original, ...kept } = e;
  if (kept[UNDECLARED] !== undefined) kept[UNDECLARED] = arr(kept[UNDECLARED]).map((x) => ({ ...rec(x), own: {} }));
  const m = rec(kept["message"]);
  if (m !== undefined && kept["type"] !== "message_update" && m["role"] !== "system") {
    if (m["role"] === "assistant") {
      if (kept["type"] === "turn_end") kept["message"] = { ...m, content: [] };
    } else kept["message"] = pick(m, ["role", "toolCallId", "isError"]);
  }
  const result = rec(kept["result"]);
  if (result !== undefined) kept["result"] = pick(result, ["terminate"]);
  return kept;
}

function createInner(options: PiNormalizerOptions, stem: string, carry: Carry, role: InnerRole, held: HeldNote): Normalizer {
  const a = new StreamAssembler();
  const threadId = options.threadId || THREAD_ID;
  let turns = 0;
  let questionTurns = 0; // those for questions alone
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
  let used: AgUsage | undefined; // the sum over the model calls so far
  let hasStepped = false; // a step of this turn is over
  let isShort = false; // a model call reported no counts at all, so that sum is not the turn's
  let stepCalls = 0; // model calls seen in the open step
  let firstError: Rec | undefined; // the first model call that failed
  let last: Rec | undefined; // the last model call, or the message of the last turn_end
  const waiting = new Map<string, string[]>(); // Pi call id → wire ids not started
  const active = new Map<string, string[]>(); // Pi call id → wire ids running
  const ended = new Map<string, Rec[]>(); // Pi call id → end events that match more than one call
  const landed = new Map<string, number>(); // Pi call id → results landed, their message still to come
  const asks = new Map<string, AgPausedAsk>();
  const hidden = new Map<string, string>(); // askId → its address, where that must not go out
  const askedIds = new Set<string>(); // of every question so far. Without a limit, or a late answer could meet another one
  const doneCalls = new Set<string>(); // wire ids of the calls that have their result
  const clients = new Set<string>(); // wire ids of the calls that the app's client runs
  const notShown = new Set<string>(); // wire ids of the calls that get more or others than their card shows
  const cards = new Map<string, JsonValue>(); // the arguments on the cards of this turn, by wire id
  let runIsGone = false; // the run failed or was stopped, so an answer to a question of it would come to nothing
  let stopTold = false; // the app stopped, and no turn has opened since
  let runClosed = false; // a turn of a run has closed, so a question that comes now can't be the next run's
  let askedAhead = false; // the open turn is that of a run which waits in a question, and nothing of the run came yet
  let askedAlone = false; // the open turn is only there for questions that came with no run: before one, or after its end
  const denied = new Set<string>();
  const deniedEarlier = new Map<string, Rec[]>(); // refusals of calls an earlier run parked, by Pi's call id
  const startedEarlier = new Map<string, number>(); // calls an earlier run parked that may have run, by Pi's call id
  let parked: Held[] = [];
  let cancelled = false; // the app says that it stopped the run
  let completed: { result?: JsonValue } | undefined; // the app says that the run has returned
  let waitsForApp: { finishReason: AgFinishReason; finishReasonRaw?: string; usage?: AgUsage } | undefined; // how the open turn closes then
  let goesOn = false; // a call of this step did not ask Pi to stop, so Pi will go on
  let flushed = false;
  let call = new CallFacts(); // what the raw events say about the model call that runs
  let pagesSent = 0; // of that call
  let sources = 0;
  let refused = false; // the last reply is a refusal
  const signed = new Set<string>(); // what {@link signOnce} has said in this turn
  const lastOriginal = new Map<string, string>(); // and the original that went with it
  const signedResults = new Map<string, number>(); // Pi call id → end events signed, their message still to come
  let lateMessage = false; // a message that came after the end is signed and not over yet

  function ensureTurn(): string {
    if (turnId === undefined) {
      turnId = askedAlone ? `turn_${stem}_q${++questionTurns}` : `turn_${stem}_${++turns}`; // a question changes no id of a run
      if (!askedAlone) runIsGone = false; // a run begins, also one without an `agent_start`
      stopTold = false;
      a.openTurn(turnId, threadId);
    }
    return turnId;
  }

  function endStep(usage?: AgUsage): void {
    if (stepId !== undefined && turnId !== undefined) a.emit({ type: "step.done", id: stepId, turnId, ...(usage !== undefined ? { usage } : {}) });
    stepId = undefined;
    stepCalls = 0;
  }

  /** The event that is read now is still needed whole. Only the working one of core's copies says so. */
  function hold(): void {
    if (role.working) held.last = true;
  }

  /** Forget the turn. Its terminal has been emitted. */
  function endTurn(): void {
    runClosed ||= !askedAlone && !askedAhead;
    turnId = undefined;
    stepId = undefined;
    stepCalls = 0;
    used = undefined;
    isShort = false;
    hasStepped = false;
    firstError = undefined;
    last = undefined;
    refused = false;
    endCall();
    waiting.clear();
    active.clear();
    ended.clear();
    landed.clear();
    asks.clear();
    hidden.clear();
    askedAlone = false;
    askedAhead = false;
    denied.clear();
    clients.clear();
    cards.clear();
    parked = [];
    goesOn = false;
    cancelled = false;
    completed = undefined;
    waitsForApp = undefined;
    signed.clear();
  }

  /** Emit the waiting message.end. Only a model call's usage counts. */
  function seal(modelCall: boolean): void {
    if (sealing === undefined) return;
    const { id, m, usage } = sealing;
    sealing = undefined;
    a.closeMessage(id, modelCall ? usage : undefined);
    if (!modelCall) return;
    stepCalls++;
    if (usage !== undefined) used = addUsage(used, usage);
    else isShort = true;
    last = m;
    if (m["stopReason"] === "error") firstError ??= m;
  }

  /** Decide a waiting message from the event that follows it. */
  function settle(e: Rec): void {
    if (sealing === undefined || e["type"] === PI_HOST_ASK || e["type"] === PI_HOST_CLIENT_CALL || e["type"] === PI_HOST_DENIED || e["type"] === PI_HOST_ASK_END || e["type"] === PI_HOST_PROVIDER_EVENT || e["type"] === PI_HOST_STARTED) return;
    switch (e["type"]) {
      case "message_start":
      case "message_end":
        // Injected messages come before the model call, so another message follows
        // them. Only one message can follow a real reply this closely: Pi's own
        // report that a hook threw. Pi stamps a thinking level on every reply and
        // none on that report.
        return seal(isFailureReport(rec(e["message"])) && sealing.m[HAD_LEVEL] === true);
      default:
        return seal(true);
    }
  }

  /** The one sign for a unit that has no place among the typed events. */
  function sign(unit: UnreadNative["unit"], reason: UnreadNative["reason"], name: unknown, own?: JsonValue): void {
    const { [LEFT_OUT]: left, ...said } = rec(own) ?? {};
    a.emitExt(EXT_VENDOR, "unparsed", { ...unreadNotice({ unit, reason, name }, { carryOriginal: false, carryErrorText: false }), ...said });
    if (left === true) signLeftOut();
  }

  /** Right after an event out of which `savedMessages` left something. Nothing in it tells what that was. */
  function signLeftOut(): void {
    a.emitExt("agjson", "left-out", { names: ["savedMessages"] });
  }

  /** The app's own mistake, on every package an error event. Its name is one of ours, and nothing of it is repeated. */
  function badReport(type: string): void {
    a.emit({ type: "error", message: `The app's report ${type} could not be read.`, code: "malformed_host_report", ...(turnId !== undefined ? { turnId } : {}) });
  }

  /** The same, once per turn: for what can come with every event. With the original, also each time that it is another one. */
  function signOnce(unit: "part" | "member", reason: UnreadNative["reason"], name: string, own?: JsonValue): void {
    const key = `${unit} ${reason} ${name}`;
    const value = rec(own)?.["native"] === undefined ? "" : JSON.stringify(own);
    if (signed.has(key) && (value === "" || lastOriginal.get(key) === value)) return;
    signed.add(key);
    limit(signed);
    if (value !== "") lastOriginal.set(key, value);
    limit(lastOriginal, 20); // each can be long
    sign(unit, reason, name, own);
  }

  /** An event that comes after the end. A message and a call come in several events and are signed once. */
  function late(e: Rec): void {
    const type = str(e["type"]) ?? "";
    const m = rec(e["message"]);
    const role = str(m?.["role"]);
    const id = str(e["toolCallId"]) ?? "";
    if (type === "message_start" || type === "message_update" || type === "message_end") {
      if (role === "user") return; // Pi repeats the host's own
      if (role === "toolResult") return type === "message_end" ? lateResult(m!, e[ORIGINAL]) : undefined;
      if (role !== "assistant") {
        if (type !== "message_end") return;
        return carry.saved?.has(role ?? "") === true ? sign("event", "unplaced", role) : frame(role ?? "", m!);
      }
      if (!lateMessage) sign("part", "unplaced", role, e[ORIGINAL]);
      lateMessage = type !== "message_end";
      return;
    }
    if (type === "tool_execution_start") return; // its end says the same
    if (type === "tool_execution_update") return lateProgress(id, e);
    if (type === "tool_execution_end") signResult(id);
    sign("event", "unplaced", type, e[ORIGINAL]);
  }

  function signResult(id: string): void {
    signedResults.set(id, (signedResults.get(id) ?? 0) + 1);
    limit(signedResults);
  }

  /** Progress that belongs to no call, or to one of several: signed once for the call. */
  function lateProgress(id: string, e: Rec): void {
    if (!signed.has(`progress ${id}`)) sign("event", "unplaced", e["type"], e[ORIGINAL]);
    signed.add(`progress ${id}`);
    limit(signed);
  }

  /** A result message with no call to take it. Its end event has been signed already, or there was none. */
  function lateResult(m: Rec, own: JsonValue | undefined): void {
    const id = str(m["toolCallId"]) ?? "";
    const n = signedResults.get(id) ?? 0;
    if (n > 0) keep(signedResults, id, n - 1);
    else sign("part", "unplaced", "toolResult", own);
  }

  /** An app's own message that is live only. Its role is the kind. Of a type that isn't in `savedMessages`, that is all. */
  const frame = (kind: string, native: Rec): void => {
    const left: LeftOut = { any: false };
    a.emitExt(EXT_VENDOR, "frame", { kind, frame: withoutOwn(withoutInternal(native), carry, left) });
    if (left.any) signLeftOut();
  };

  /** An app's own message of a type that it named: a notice, with the members that it named. */
  function savedMessage(role: string, members: readonly string[], native: Rec, turn: string): void {
    const own = rec(withoutInternal(native)) ?? {};
    const id = `msg_${turn}_${++messages}`;
    a.openMessage({ id, role: "notice", noticeSource: "framework", turnId: turn, threadId });
    a.contentBlock(id, { type: "data", name: role, data: Object.fromEntries(Object.entries(own).filter(([k]) => members.includes(k))) });
    a.closeMessage(id);
  }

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
    if (s === undefined || hasOpaqueSignature(msg.api)) return undefined;
    // A block that already has the item keeps it: the sealed part can come after the block's end.
    return b.meta === undefined && itemInParts(msg.api, s, b.text) !== undefined ? undefined : { thinkingSignature: s };
  }

  /** The pages of this call that have no event yet. Their ids are new for each. */
  const pageId = (page: number): string => `source_${stem}_${sources - pagesSent + page + 1}`;
  function sendPages(): void {
    for (const { source, kind } of call.pages.slice(pagesSent)) {
      sources++;
      pagesSent++;
      a.emit({ type: "source", sourceId: pageId(pagesSent - 1), source, turnId: ensureTurn(), ...(kind !== undefined ? { providerMetadata: AgProviderMeta.parse({ google: { groundingChunk: kind } }) } : {}) });
    }
  }

  /** What only the raw events say about this text. */
  function factsOf(msg: OpenMessage, b: TextBlock): ReturnType<CallFacts["of"]> {
    const texts = [...msg.blocks].filter(([, x]) => x.kind === "text").sort(([x], [y]) => x - y).map(([, x]) => x);
    if (b.kind !== "text") return { citations: [], marks: {} };
    sendPages();
    return call.of(texts.indexOf(b), pageId);
  }

  function endText(msg: OpenMessage, b: TextBlock, c: Rec): void {
    const { citations, marks } = factsOf(msg, b);
    const replay = replayMeta(msg, b, c);
    const meta = replay === undefined && Object.keys(marks).length === 0 ? undefined : { ...replay, ...marks };
    const key = meta === undefined ? undefined : JSON.stringify(meta);
    const changed = key !== undefined && key !== b.meta;
    if (b.ended) {
      // Pi can complete the replay string after the block ended. An empty delta
      // merges it into the block; a second end event is not allowed.
      if (changed) a.emit({ type: b.kind === "text" ? "text.delta" : "reasoning.delta", id: b.id, messageId: msg.id, delta: "", providerMetadata: AgProviderMeta.parse(meta) });
    } else {
      const fields = { ...(marks.phase === "commentary" ? { phase: "interim" } : {}), ...(changed ? { providerMetadata: AgProviderMeta.parse(meta) } : {}), ...(citations.length > 0 ? { citations } : {}) };
      if (b.kind === "text") a.textEnd(b.id, msg.id, fields);
      else a.emit({ type: "reasoning.end", id: b.id, messageId: msg.id, ...fields });
      b.ended = true;
    }
    if (key !== undefined) b.meta = key;
  }

  /** Reasoning that must go back to the provider unchanged. */
  function emitOpaque(msg: OpenMessage, b: TextBlock, c: Rec): void {
    const value = str(c["thinkingSignature"]);
    if (value === undefined || value === "" || value === b.sealed) return;
    b.sealed = value;
    if (hasOpaqueSignature(msg.api)) {
      a.reasoningOpaque(b.id, msg.id, { kind: c["redacted"] === true ? "redacted" : "signature", value, provider: isGoogle(msg.api) ? "google" : "anthropic" });
    } else if (msg.api.includes("responses")) {
      const encrypted = str(rec(parseObject(value))?.["encrypted_content"]);
      const itemId = b.meta === undefined ? itemInParts(msg.api, value, b.text) : undefined;
      if (encrypted === undefined) return;
      if (itemId === undefined) a.reasoningOpaque(b.id, msg.id, { kind: "encrypted", value: encrypted, provider: "openai" });
      else a.emit({ type: "reasoning.opaque", id: b.id, messageId: msg.id, kind: "encrypted", value: encrypted, provider: "openai", itemId });
    }
  }

  function toolBlock(msg: OpenMessage, i: number): ToolBlock {
    const have = msg.blocks.get(i);
    if (have?.kind === "tool") return have;
    const b: ToolBlock = { kind: "tool", held: [], args: "" };
    msg.blocks.set(i, b);
    return b;
  }

  function titleOf(name: string): { title?: string } {
    try {
      const title: unknown = options.toolTitle?.(name);
      if (title instanceof Promise) title.catch(() => undefined); // nobody waits for it, and a failure of it must not end the process
      return typeof title === "string" && title !== "" ? { title } : {};
    } catch {
      return {};
    }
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
    a.toolStart({ toolCallId: wire, name, ...titleOf(name), messageId: msg.id, ...(wire !== native ? { toolMetadata: AgMeta.parse({ piToolCallId: native }) } : {}) });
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
    const kind = str(e["kind"]) ?? "";
    if (!UPDATE_KINDS.has(kind)) return signOnce("part", "unknown", kind, e[ORIGINAL]);
    if (kind === "start" || kind === "done" || kind === "error") return;
    if (i === undefined) return signOnce("part", "malformed", kind, e[ORIGINAL]);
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
        // The item itself didn't go out: its sealed part must not wait for the reply's end, which may never come.
        if (b.kind === "reasoning" && b.meta === undefined && itemInParts(msg.api, str(c["thinkingSignature"]) ?? "", b.text) !== undefined) emitOpaque(msg, b, c);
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

  function endCall(): void {
    call = new CallFacts();
    pagesSent = 0;
  }

  /** Pi never ended this message: its provider stream or a listener threw. */
  function abandon(): void {
    if (cur === undefined) return;
    const { id, usage } = cur;
    endOpenText(cur);
    endCall();
    cur = undefined;
    sealing = { id, m: {}, ...(usage !== undefined ? { usage } : {}) };
    seal(true);
  }

  function endAssistant(m: Rec): void {
    const parts = arr(m["content"]);
    const content = parts.map((c) => rec(c) ?? {});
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
        keep(waiting, b.native ?? "", (waiting.get(b.native ?? "") ?? []).filter((w) => w !== b.wire));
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
        if (b.wire !== undefined) cards.set(b.wire, c["arguments"] ?? {});
        if (c[NOT_SHOWN] === true && b.wire !== undefined) notShown.add(b.wire);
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
        // In a reply, only the members that Pi declares go out. Those of a tool's result are the app's own.
        const left: LeftOut = { any: false };
        a.contentBlock(msg.id, rawBlock(rec(parts[i]) === undefined ? parts[i]! : c["type"] === "image" ? takeMarks({ ...picture(c), ...unlisted(c, PART_MEMBERS["image"]!, carry, held.limit) }, left) : c, carry, held.limit, left));
        if (left.any) signLeftOut();
      }
    });
    endOpenText(msg);
    sendPages();
    if (call.refusal !== "") {
      // Chat Completions: Pi drops these words, and the reply would be empty.
      const id = `${msg.id}_refusal`;
      a.textStart(id, msg.id);
      a.textDelta(id, msg.id, call.refusal, { cumulative: false });
      a.textEnd(id, msg.id, { providerMetadata: AgProviderMeta.parse({ type: "refusal" }) });
    }
    if (call.blocked !== undefined) a.emit({ type: "prompt.blocked", turnId: ensureTurn(), ...call.blocked });
    refused = call.refused;
    endCall();
    const usage = mapUsage(m["usage"]) ?? msg.usage;
    const left: LeftOut = { any: false };
    a.emit({ type: "message.metadata", messageId: msg.id, metadata: AgMeta.parse(takeMarks(messageMetadata(m), left)) });
    if (left.any) signLeftOut();
    cur = undefined;
    sealing = { id: msg.id, m, ...(usage !== undefined ? { usage } : {}) };
    if (streamed) seal(true);
  }

  // ── other messages ──

  function endMessage(m: Rec, own: JsonValue | undefined): void {
    const role = str(m["role"]);
    if (role === "assistant") return endAssistant(m);
    abandon();
    const turn = ensureTurn();
    if (role === "toolResult") return toolResultMessage(m, turn, own);
    const members = carry.saved?.get(role ?? "");
    if (members !== undefined) return savedMessage(role!, members, m, turn);
    frame(role ?? "", m);
  }

  // ── tools ──

  function toolResult(wire: string, turn: string, result: Rec, isError: boolean, extra: { more?: boolean; denied?: boolean; run?: Rec }): void {
    const structured = result["structuredContent"];
    const outcome = extra.denied === true ? "denied" : isError ? "error" : "ok";
    // Whether there is a duration says that the call ran. What it is goes out only as a number.
    const { durationMs: _, ...more } = extra.run ?? {};
    const run: Rec = { ...pick(result, ["usage", DETAILS_OMITTED, NESTED_CALLS_OMITTED]), ...facts(result, ["terminate"]), ...facts(extra.run ?? {}, ["durationMs"]), ...more };
    if (extra.more !== true) doneCalls.add(wire);
    const left: LeftOut = { any: false };
    const record = takeMarks(run, left);
    a.toolDone({
      toolCallId: wire,
      turnId: turn,
      messageId: `${turn}:${wire}:result`,
      content: mapContent(result["content"]),
      outcome,
      ...(outcome === "error" ? { isError: true } : {}),
      ...(structured !== undefined ? { structuredContent: structured } : {}),
      ...(Object.keys(run).length > 0 ? { _meta: AgMeta.parse({ [TOOL_RUN_META]: record }) } : {}),
      ...(extra.more === true ? { more: true, preliminary: true } : {}),
    });
    if (left.any) signLeftOut();
  }

  function land(turn: string, { native, wire, event }: Held): void {
    const refused = denied.has(native) && event["durationMs"] === undefined;
    const result: Rec = { ...rec(event["result"]) };
    if (refused && result[UNSURE_CONTENT] !== undefined) result["content"] = cleanContent(result[UNSURE_CONTENT]); // the app refused it: its own words
    toolResult(wire, turn, result, event["isError"] === true, { denied: refused, run: { ...pick(event, ["durationMs"]), ...(event["hostToolName"] !== undefined ? { toolName: event["hostToolName"] } : {}) } });
    denied.delete(native); // one refusal, one call
    for (const [id, ask] of asks) if (ask.toolCallId === wire) asks.delete(id);
  }

  /** `ask`, and that its call has arguments that can't be shown, if it does. */
  const sayAll = (ask: AgPausedAsk): AgPausedAsk => withNotAllShown(ask, ask.toolCallId !== undefined && notShown.has(ask.toolCallId), ask.toolCallId !== undefined && clients.has(ask.toolCallId));
  /** The open questions. One that came before its call says only here what the call hides. */
  const asksNow = (): AgPausedAsk[] => [...asks.values()].map(sayAll);

  /** The parked calls that the client runs, and that no open question names. */
  const leftToClient = (): Held[] => parked.filter(({ wire }) => clients.has(wire) && ![...asks.values()].some((ask) => ask.toolCallId === wire || ask.metadata?.["requestCallId"] === wire));

  /** Land an end event, or hold it when it parks the run for an answer: Pi
   *  gives such a call a placeholder, and its real result comes in a later run. */
  function finish(turn: string, call: Held): void {
    const { native, wire, event } = call;
    const blocked = event["durationMs"] === undefined && rec(event["result"])?.["terminate"] === true;
    const asked = [...asks.values()].some((ask) => ask.toolCallId === wire);
    if (!blocked || !(asked || clients.has(wire)) || denied.has(native)) return land(turn, call);
    parked.push(call);
    hold();
    // The placeholder is not a result, but its text is the host's own: keep it on
    // the ask. Never as the message, which a person reads: it was written for the model.
    const why = mapContent(rec(event["result"])?.["content"]).flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
    for (const [id, ask] of asks) {
      if (ask.toolCallId !== wire || id === askIdOfClients(turn, wire)) continue; // the package's own question says all that there is to say
      const url = hidden.get(id) ?? ask.url; // the block's text can hold it, too
      const own = publicAsk({ ...ask, ...(url !== undefined ? { url } : {}), reason: why }).reason ?? "";
      if (own === "" || sayAll({ ...ask, message: own }).message === ask.message) continue;
      if (ask.reason === undefined) asks.set(id, { ...ask, reason: own });
      else if (ask.reason !== own) asks.set(id, { ...ask, metadata: AgMeta.parse({ ...ask.metadata, blockReason: own }) });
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
    if (e[NOT_SHOWN] === true) notShown.add(wire ?? native);
    if (wire === undefined) return;
    keep(waiting, native, rest);
    active.set(native, [...(active.get(native) ?? []), wire]);
  }

  function toolEvent(e: Rec, final: boolean): void {
    const native = str(e["toolCallId"]) ?? "";
    if ((active.get(native) ?? []).length === 0) beginTool(e); // its start event was hidden
    const running = active.get(native) ?? [];
    const wire = running[0];
    // No open call: the event is late, or belongs to an earlier run.
    if (turnId === undefined || wire === undefined) {
      if (!final) return lateProgress(native, e);
      if (turnId === undefined || usedCallIds.has(native)) signResult(native);
      return sign("event", "unplaced", e["type"], e[ORIGINAL]);
    }
    if (final && rec(e["result"])?.["terminate"] !== true) goesOn = true;
    if (running.length > 1) {
      if (!final) return lateProgress(native, e); // which of the calls it belongs to is not known
      ended.set(native, [...(ended.get(native) ?? []), e]);
      return hold();
    }
    if (!final) return toolResult(wire, turnId, rec(e["result"]) ?? {}, false, { more: true });
    active.delete(native);
    landed.set(native, (landed.get(native) ?? 0) + 1);
    finish(turnId, { native, wire, event: e });
  }

  function toolResultMessage(m: Rec, turn: string, own_: JsonValue | undefined): void {
    const native = str(m["toolCallId"]) ?? "";
    const n = landed.get(native) ?? 0;
    if (n > 0) {
      keep(landed, native, n - 1); // repeats the result already landed
      return;
    }
    const running = active.get(native) ?? [];
    const own: Rec = { ...pick(m, ["isError", "durationMs"]), result: pick(m, ["content", UNSURE_CONTENT, "structuredContent", "usage", DETAILS_OMITTED, NESTED_CALLS_OMITTED]) };
    const events = ended.get(native) ?? [];
    if (events.length > 0 && running[0] !== undefined) {
      hold(); // a rebuild has to find the same match
      // Messages come in call order. Take the end event with this message's
      // content, for the parts only the end event has.
      const read = (r: Rec | undefined): string => JSON.stringify(r?.[UNSURE_CONTENT] !== undefined ? cleanContent(r[UNSURE_CONTENT]) : (r?.["content"] ?? []));
      const isAlike = (r: Rec | undefined): boolean =>
        (r?.[UNSURE_CONTENT] !== undefined && m[UNSURE_CONTENT] !== undefined && JSON.stringify(r[UNSURE_CONTENT]) === JSON.stringify(m[UNSURE_CONTENT])) || read(r) === read(m);
      const same = (e: Rec): boolean => e["durationMs"] === own["durationMs"] && isAlike(rec(e["result"]));
      const matches = events.filter(same);
      const structured = new Set(matches.map((e) => JSON.stringify(rec(e["result"])?.["structuredContent"])));
      keep(active, native, running.slice(1));
      // Several end events fit and they differ: which call each belongs to is not
      // known. They stay in `ended` while a call with this id runs.
      const [match] = matches.length === 0 || structured.size > 1 ? [] : matches;
      keep(ended, native, events.filter((e) => e !== match));
      if (match === undefined) land(turn, { native, wire: running[0], event: own });
      else finish(turn, { native, wire: running[0], event: match });
      if (running.length === 1) signEnded(native);
      return;
    }
    // A result the host supplied, or one whose end event this listener never got.
    const open = running.length > 0 ? active : waiting;
    const here = (open.get(native) ?? []).length > 0;
    // Of a call that an earlier run asked about, the app says which one it is: a call id can come twice.
    const told = str(m["resultFor"]);
    const fits = told !== undefined && isIdOf(told, native);
    if (m["resultFor"] !== undefined && !fits) signOnce("member", "malformed", "resultFor");
    const [wire = fits ? told : native, ...rest] = open.get(native) ?? [];
    if (wire === "" || (!here && usedCallIds.has(wire))) return lateResult(m, own_);
    keep(open, native, rest);
    usedCallIds.add(wire);
    const refusals = deniedEarlier.get(native) ?? [];
    if (refusals.length > 0) denied.add(native);
    keep(deniedEarlier, native, refusals.slice(1));
    const started = startedEarlier.get(native) ?? 0;
    keep(startedEarlier, native, Math.max(0, started - 1));
    // Our own sentence, so it goes out also where a failure's text doesn't.
    if (started > 0 && !here && own["isError"] === true) own["result"] = { ...rec(own["result"]), content: [{ type: "text", text: RESULT_UNKNOWN }] };
    land(turn, { native, wire, event: { ...own, hostToolName: str(m["toolName"]) ?? "" } });
  }

  // ── closes ──

  /** Whether Pi stopped for an answer. A parked call alone does not say so: Pi
   *  stops only when every call of the step has ended and asked it to. */
  function pauseSignalled(): boolean {
    const open = [...waiting.values(), ...active.values()].some((wires) => wires.length > 0);
    return parked.length > 0 && asks.size > 0 && !goesOn && !open;
  }

  /** The run failed or was cut: keep a signalled pause, else the blocks were the results. A call is left to the client only at
   *  a run's normal end, so for one of those the block always was. */
  function settleParked(turn: string): void {
    if (!pauseSignalled()) return unpark(turn);
    for (const call of leftToClient()) land(turn, call);
    closePaused(turn);
  }

  function signEnded(native: string): void {
    for (const e of ended.get(native) ?? []) sign("event", "unplaced", "tool_execution_end", e[ORIGINAL]);
    ended.delete(native);
  }

  /** Results that could not be matched to one of several calls with the same id. */
  function carryEnded(): void {
    for (const native of [...ended.keys()]) signEnded(native);
    for (const events of deniedEarlier.values()) for (const e of events) sign("event", "unplaced", PI_HOST_DENIED, e[ORIGINAL]); // no result came for it
    deniedEarlier.clear();
  }

  const isOpen = (id: string): boolean => (active.get(id)?.length ?? 0) > 0 || (waiting.get(id)?.length ?? 0) > 0 || parked.some(({ native }) => native === id);

  /** Why a reply ended. */
  function finishOf(end: Rec | undefined): { finishReason: AgFinishReason; finishReasonRaw?: string } {
    const stop = str(end?.["stopReason"]);
    const raw = str(end?.["rawStopReason"]);
    const typed = (raw !== undefined ? rawFinish(str(end?.["api"]) ?? "", raw) : undefined) ?? (refused && stop !== "error" ? "refusal" : undefined);
    const known: { [k: string]: AgFinishReason } = { stop: "stop", length: "token_limit", toolUse: "tool_call", deferred: "other" };
    const finishReason = typed ?? (stop !== undefined && Object.hasOwn(known, stop) ? known[stop]! : "unknown");
    return { finishReason, ...((finishReason === "other" || finishReason === "unknown") && stop !== undefined ? { finishReasonRaw: stop } : {}) };
  }

  /** The same for a turn that waits: that it does is the reason, unless the last reply was cut, refused or the like. */
  function pausedFinish(): { finishReason: AgFinishReason; finishReasonRaw?: string } {
    const stop = str(last?.["stopReason"]);
    const finish = stop === undefined || stop === "error" || stop === "aborted" ? undefined : finishOf(last);
    return finish === undefined || finish.finishReason === "stop" || finish.finishReason === "tool_call" ? { finishReason: "paused" } : finish;
  }

  function closePaused(turn: string, left: readonly Held[] = []): void {
    const started = [...usedCallIds];
    const openCalls = left.map(({ wire }) => wire).sort((x, y) => started.indexOf(x) - started.indexOf(y)).map((toolCallId) => ({ toolCallId }));
    const usage = used;
    endStep();
    a.closeTurnDone(turn, { outcome: { type: "paused", asks: asksNow(), ...(openCalls.length > 0 ? { openCalls } : {}), ...completed }, ...pausedFinish(), ...(usage !== undefined ? { usage } : {}) });
    endTurn();
  }

  function closeCancelled(turn: string): void {
    unpark(turn);
    endStep();
    runIsGone = true;
    a.emit({ type: "turn.abort", turnId: turn, reason: "cancelled" });
    endTurn();
  }

  /** The end of a turn that is there for questions alone. */
  function closeQuestions(turn: string): void {
    if (asks.size > 0) return closePaused(turn);
    a.closeTurnDone(turn, { outcome: { type: "success", ...completed }, ...finishOf(undefined) });
    endTurn();
  }

  /** The run finished, and nothing more is to be waited for. */
  function closeFinished(turn: string): void {
    if (waitsForApp === undefined) return;
    const { usage, ...finish } = waitsForApp;
    // The app can still ask while the turn is held open for it, and then the turn waits for the answer.
    if (asks.size > 0) a.closeTurnDone(turn, { ...waitsForApp, outcome: { type: "paused", asks: asksNow(), ...completed }, ...pausedFinish() });
    // A sum that lacks a reply would read as the whole. Each reply's own counts stand on its `message.end`.
    else a.closeTurnDone(turn, { outcome: { type: "success", ...completed }, ...finish, ...(usage !== undefined && !isShort ? { usage } : {}) });
    endTurn();
  }

  function closeRun(aborted: boolean): void {
    if ((turnId === undefined && turns > 0) || waitsForApp !== undefined) return; // a repeated agent_end
    let turn = ensureTurn();
    carryEnded();
    // A hook that throws after a failed call makes Pi report the hook. The first
    // failure is the cause, so it is the one shown.
    const end = last?.["stopReason"] === "error" ? (firstError ?? last) : last;
    const stop = str(end?.["stopReason"]);
    const finished = stop === "stop" || stop === "length";
    if (cancelled || stop === "aborted" || (aborted && !finished)) return closeCancelled(turn);
    const left = leftToClient();
    if (stop !== "error" && (asks.size > 0 || left.length > 0)) return closePaused(turn, left);
    if (stop === "error" && parked.length > 0) {
      settleParked(turn);
      turn = ensureTurn();
    }
    const usage = used;
    const withUsage = usage !== undefined ? { usage } : {};
    const finish = finishOf(end);
    endStep();
    if (stop === "error") {
      const raw = str(end?.["rawStopReason"]);
      const typed = finish.finishReason === "unknown" ? undefined : finish.finishReason;
      const said = pick(rec(end?.[SAID]) ?? {}, ["code", "retriable"]) as { code?: string; retriable?: boolean };
      const message = str(end?.["errorMessage"]) || RUN_FAILED;
      runIsGone = true;
      if (typed === undefined) a.closeTurnError(turn, { message, ...said, ...withUsage });
      else a.closeTurnDone(turn, { outcome: { type: "error", message, ...said }, finishReason: typed, ...(typed === "safety_blocked" && raw !== undefined ? { safety: [{ category: raw }] } : {}), ...withUsage });
      return endTurn();
    }
    waitsForApp = { ...finish, ...withUsage };
    if (options.hostCompletion !== true) completed = {};
    if (completed !== undefined) closeFinished(turn);
  }

  function hostError(e: Rec): void {
    abandon();
    carryEnded();
    // An error after a park: the paused turn keeps its asks, and the error gets a turn of its own.
    if (turnId !== undefined && askedAlone) closeQuestions(turnId); // no run waits in it, so the error is none of its own
    if (turnId !== undefined) settleParked(turnId);
    const turn = ensureTurn();
    const code = publicErrorCode(e["code"]);
    const reported = AgUsage.safeParse(e["usage"]);
    const usage = reported.success ? addUsage(used, reported.data) : used;
    endStep();
    // An error object is not a text the app wrote for its users.
    const message = isObj(e["message"]) ? REQUEST_FAILED : str(e["message"]) || RUN_FAILED;
    runIsGone = true;
    a.closeTurnError(turn, { message, ...(code !== undefined ? { code } : {}), ...(typeof e["retriable"] === "boolean" ? { retriable: e["retriable"] } : {}), ...(usage !== undefined ? { usage } : {}) });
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

  /** The app's report of a question. With no turn open, it gets a turn of its own, or a reload would not have it. Those
   *  that come one after the other share that turn, because their answers go together. If the run waits in the question, the
   *  turn is the run's, whichever of the two comes first; after a run on this normalizer has ended, nobody can tell that from
   *  a late question, which gets a turn of its own.
   *
   *  One that nobody is asked gets a sign, which holds nothing of it: under a used id, or a late answer to the first question
   *  could answer another one; after a run that failed or was stopped, because nobody would run what the person allows; and
   *  for a call that has its result, because nothing waits for it. */
  function askedOf(e: Rec): void {
    const parsed = AgPausedAsk.safeParse(e["ask"]);
    if (!parsed.success) return sign("event", "malformed", PI_HOST_ASK);
    const { askId, toolCallId, duringRun } = parsed.data;
    const wire = toolCallId === undefined ? undefined : (active.get(toolCallId)?.at(-1) ?? waiting.get(toolCallId)?.[0] ?? toolCallId);
    const isGone = cancelled || stopTold || e[STOPPED] === true || (turnId === undefined && runIsGone);
    const isOver = wire !== undefined && (doneCalls.has(wire) || (turnId !== undefined && !askedAlone && usedCallIds.has(toolCallId!) && !isOpen(toolCallId!)));
    if (askedIds.has(askId) || isGone || isOver) return sign("event", "unplaced", PI_HOST_ASK);
    const isAhead = duringRun === true && !runClosed;
    if (isAhead && askedAlone && turnId !== undefined) closeQuestions(turnId);
    if (turnId === undefined) [askedAhead, askedAlone] = [isAhead, !isAhead];
    const turn = ensureTurn();
    // What the hook has can be other than what the model wrote, which the card shows. Without a card here, nobody can say that it isn't.
    if (wire !== undefined && e["input"] !== undefined && !(cards.has(wire) && argumentsReadTheSame(cards.get(wire), e["input"]))) notShown.add(wire);
    const own = publicAsk(parsed.data);
    const ask = sayAll({ ...own, ...(wire !== undefined ? { toolCallId: wire } : {}) });
    if (parsed.data.url !== undefined && own.url === undefined) hidden.set(askId, parsed.data.url);
    askedIds.add(askId);
    asks.set(askId, ask);
    a.emit({ type: "hitl.ask", turnId: turn, ...ask });
  }

  /** Of the question for a client's call that can't be shown whole. */
  const askIdOfClients = (turn: string, wire: string): string => `client_${turn}_${wire}`;

  /** The app's word that its client runs a call. A call of which the events lack something stays a question: the client would
   *  run what it can see, and nothing else would tell that there is more. */
  function clientsCall(e: Rec): void {
    const id = str(e["toolCallId"]);
    if (id === undefined) return badReport(PI_HOST_CLIENT_CALL);
    const wire = active.get(id)?.at(-1) ?? waiting.get(id)?.[0];
    if (turnId === undefined || wire === undefined || cancelled) return sign("event", "unplaced", PI_HOST_CLIENT_CALL);
    if (clients.has(wire)) return;
    clients.add(wire);
    if (notShown.has(wire) && ![...asks.values()].some((ask) => ask.toolCallId === wire)) askedOf({ ask: { askId: askIdOfClients(turnId, wire), kind: "approval", toolCallId: id } });
  }

  function drive(e: Rec): void {
    // Of a question's own turn it is the end, like a run that begins. Of any other turn it is none of its business.
    if (a.inputReport(e, { vendor: EXT_VENDOR, threadId, closeQuestion: () => void (askedAlone && turnId !== undefined && closeQuestions(turnId)) })) return;
    if (rec(e["message"])?.["role"] === "system" && e["type"] !== "turn_end") return systemMessage(e);
    const kind = str(e["kind"]);
    if (e["type"] === "") return sign("event", "unknown", kind, e[ORIGINAL]);
    if (e["type"] === MALFORMED) return sign("event", "malformed", e["name"], e[ORIGINAL]);
    if (e["type"] === SIGNALLED) {
      cancelled ||= turnId !== undefined && waitsForApp === undefined;
      return;
    }
    if (flushed && e["type"] === PI_HOST_ASK) {
      askedOf(e);
      if (turnId !== undefined) closePaused(turnId); // no flush comes any more
      return;
    }
    if (flushed) return e["type"] === PI_HOST_PROVIDER_EVENT || e["type"] === PI_HOST_STARTED ? undefined : late(e);
    settle(e);
    // A person's words, which Pi repeats: they never go out, and they open and close nothing. One that came into the run gets a
    // mark where the model reads it. Before the end of the first step it can't be told from the prompt.
    if (rec(e["message"])?.["role"] === "user" && (e["type"] === "message_start" || e["type"] === "message_update" || e["type"] === "message_end")) {
      if (e["type"] === "message_start" && hasStepped) a.emitExt(EXT_VENDOR, "frame", { kind: "user", frame: { role: "user" } });
      return;
    }
    if (!APP_REPORTS.has(e["type"] as string)) { // an event of a run
      if (askedAlone && turnId !== undefined) closeQuestions(turnId);
      askedAhead = false;
    }
    const m = rec(e["message"]) ?? {};
    // Pi sends an app's own message only inside a run. One that comes after its end opens no turn, for nothing ran in it;
    // and one of a type that is saved never opens one.
    if (turnId === undefined && (e["type"] === "message_start" || e["type"] === "message_end") && typeof m["role"] === "string" && !PI_ROLES.has(m["role"]) && (runClosed || carry.saved?.has(m["role"]) === true)) return late(e);
    switch (e["type"]) {
      case "agent_start":
        if (turnId !== undefined) closeFinished(turnId); // of the run before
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
        return endMessage(m, e[ORIGINAL]);
      case "turn_end": {
        ensureTurn();
        abandon();
        hasStepped = true;
        last = m;
        const usage = mapUsage(m["usage"]);
        // Its message events were hidden from this listener.
        if (stepCalls === 0 && usage !== undefined) used = addUsage(used, usage);
        if (stepCalls === 0 && usage === undefined && m["role"] === "assistant") isShort = true;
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
      case PI_HOST_ASK:
        return askedOf(e);
      case PI_HOST_CLIENT_CALL:
        return clientsCall(e);
      case PI_HOST_STARTED: {
        const id = str(e["toolCallId"]);
        if (id === undefined) return badReport(PI_HOST_STARTED);
        startedEarlier.set(id, (startedEarlier.get(id) ?? 0) + 1);
        limit(startedEarlier);
        return;
      }
      case PI_HOST_CANCELLED:
        stopTold = true;
        if (turnId === undefined || (askedAlone && asks.size > 0)) return; // nothing runs: over, or a question that is still open
        cancelled = true;
        if (waitsForApp !== undefined) closeCancelled(turnId);
        return;
      case PI_HOST_COMPLETE:
        if (turnId === undefined) return;
        completed = pick(e, ["result"]);
        if (askedAlone || askedAhead) return closeQuestions(turnId);
        closeFinished(turnId);
        return;
      case PI_HOST_PROVIDER_EVENT:
        for (const fact of arr(e["facts"])) call.add(fact as unknown as ProviderFact);
        return;
      case PI_HOST_ASK_END: {
        const askId = str(e["askId"]);
        if (askId === undefined) return sign("event", "malformed", PI_HOST_ASK_END); // it may be the end of any question, so none ends
        asks.delete(askId);
        return;
      }
      case PI_HOST_DENIED: {
        const id = str(e["toolCallId"]);
        // Only for a call still open: a late refusal must not reach the next call with this id.
        const open = [...(active.get(id ?? "") ?? []), ...(waiting.get(id ?? "") ?? [])];
        if (id !== undefined && open.length === 0 && !usedCallIds.has(id)) {
          hold();
          deniedEarlier.set(id, [...(deniedEarlier.get(id) ?? []), e]); // not a call of this run: its result comes as a message
          return;
        }
        if (id === undefined) return badReport(PI_HOST_DENIED);
        if (open.length === 0) return sign("event", "unplaced", PI_HOST_DENIED, e[ORIGINAL]);
        denied.add(id);
        return;
      }
    }
  }

  return {
    push(native: unknown): AgEvent[] {
      if (role.working) held.last = false;
      const e = native as Rec; // only createPiNormalizer calls this, with a projected record
      if (e["type"] === UNREADABLE) {
        // Said here and not thrown: after a throw, core builds this one again from what was pushed, and that knows no `flush()`.
        a.emit({ type: "error", message: NORMALIZER_ERROR_MESSAGE, code: "TypeError", ...(turnId !== undefined ? { turnId } : {}) });
        return a.drain();
      }
      drive(e);
      for (const { name, reason, own } of arr(e[UNDECLARED]) as { name: string; reason: Odd["reason"]; own: JsonValue }[]) signOnce("member", reason, name, own);
      return a.drain();
    },
    flush(): AgEvent[] {
      seal(true);
      abandon();
      carryEnded();
      if (turnId !== undefined && (askedAlone || askedAhead) && asks.size > 0 && !cancelled) closePaused(turnId);
      if (turnId !== undefined) closeFinished(turnId);
      if (turnId !== undefined && !cancelled && pauseSignalled()) {
        for (const { event } of leftToClient()) sign("event", "unplaced", "tool_execution_end", event[ORIGINAL]); // the run's end never came
        closePaused(turnId);
      }
      // Whether a block was the result is not known, and a flush lands none (INV-FLUSH).
      for (const { event } of parked) sign("event", "unplaced", "tool_execution_end", event[ORIGINAL]);
      parked = [];
      if (turnId !== undefined && cancelled) closeCancelled(turnId);
      endStep();
      runIsGone ||= turnId !== undefined; // cut short
      const out = [...a.drain(), ...a.flush()];
      endTurn();
      usedCallIds.clear(); // they grow with every call, and no call can follow
      startedEarlier.clear();
      flushed = true; // anything pushed later is late
      return out;
    },
  };
}

/** Pi's report of a run that threw (`Agent.handleRunFailure`). */
function isFailureReport(m: Rec | undefined): boolean {
  return m?.["role"] === "assistant" && (m["stopReason"] === "error" || m["stopReason"] === "aborted") && m[HAD_LEVEL] !== true;
}

/** The id of the reasoning item in `thinkingSignature`, if the block's text, its sealed part and this id say all that the item does. Then the
 *  item itself isn't sent: its words and its sealed part would go out twice. */
function itemInParts(api: string, signature: string, text: string): string | undefined {
  if (!api.includes("responses")) return undefined;
  const { type, id, summary, content, encrypted_content: sealed, status, ...others } = rec(parseObject(signature)) ?? {};
  if (type !== "reasoning" || typeof id !== "string" || id === "" || typeof sealed !== "string" || sealed === "" || Object.keys(others).length > 0) return undefined;
  if ((status ?? "completed") !== "completed" || !Array.isArray(summary) || (Array.isArray(content) ? content.length > 0 : (content ?? null) !== null)) return undefined;
  const words = summary.map((part) => (isObj(part) && part["type"] === "summary_text" && Object.keys(part).length === 2 ? str(part["text"]) : undefined));
  return words.includes(undefined) || words.join("\n\n") !== text ? undefined : id;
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
      "durationMs", "thinkingLevel", "diagnostics", "deferred", LEFT_OUT,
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
  const carry: Carry = { ...checkCarryOptions(options ?? {}), ...savedMessagesOf(options?.savedMessages) };
  const { invokeId, threadId } = options ?? {};
  // A caller without types can pass anything here, and these two reach every event.
  const opts: PiNormalizerOptions = { ...(typeof threadId === "string" ? { threadId } : {}), ...(typeof options?.toolTitle === "function" ? { toolTitle: options.toolTitle } : {}), hostCompletion: options?.hostCompletion === true };
  const stem = typeof invokeId === "string" && invokeId !== "" ? invokeId : `pi_${mintInvokeNonce()}`;
  const held: HeldNote = { last: false, limit: readLimit() };
  let lastSignal: { readonly aborted: boolean } | undefined; // that of the run which is going
  /** What the app says of the failed reply in this event. Pi hands the same message on twice, and the app is asked once. */
  let asked: { of: unknown; said: Rec } | undefined;
  function saidOf(e: Rec, native: unknown): Rec | undefined {
    const m = rec(e["message"]);
    if (typeof options?.failedReply !== "function" || (e["type"] !== "message_end" && e["type"] !== "turn_end") || m?.["role"] !== "assistant" || m["stopReason"] !== "error") return undefined;
    const { message } = native as { message: unknown };
    if (asked !== undefined && asked.of === message) return asked.said;
    const facts: Rec = {};
    try {
      const said: unknown = options.failedReply(message);
      if (said instanceof Promise) said.catch(() => undefined); // nobody waits for it, and a failure of it must not end the process
      const { code, retriable } = isObj(said) ? said : {}; // reading them can throw, too
      const own = publicErrorCode(code);
      if (own !== undefined && own !== "step_limit") facts["code"] = own;
      if (typeof retriable === "boolean") facts["retriable"] = retriable;
    } catch {
      // The app doesn't know, then.
    }
    asked = { of: message, said: facts };
    return facts;
  }
  // A result that comes alone in a later run: Pi names its tool.
  let alone: { id: string; name: string } | undefined;
  const viewed = withToolViews(
    withAtomicPush((role) => createInner(opts, stem, carry, role, held), { remember: (e) => remember(e, held), ...(options?.spares !== undefined ? { spares: options.spares } : {}) }),
    options ?? undefined,
    (wire) => (alone !== undefined && isIdOf(wire, alone.id) ? { name: alone.name } : undefined),
  );
  const inner = withGrantModes(viewed, options ?? undefined);
  const failures = new FailuresSeen();
  const withoutCopies = (events: AgEvent[]): AgEvent[] => failures.texts.outOf(events, goesBack, TOOL_RUN_META);
  const read = new Map<string, JsonValue>();
  const push = (native: unknown, signal?: { readonly aborted: boolean }): AgEvent[] => {
    let e: Rec;
    try {
      if (!carry.carryErrorText) failures.read(native);
    } catch {
      // A getter threw. The event can still be read without that member.
    }
    try {
      e = project(native, signal, carry, (held.limit = readLimit()));
      lastSignal = e["type"] === "agent_start" ? signal : (signal ?? lastSignal);
      // Pi says at the run's end that it was stopped. A hook that still asks in between has the run's signal to go by.
      if (e["type"] === PI_HOST_ASK && isAborted(lastSignal)) e = { ...e, [STOPPED]: true };
      const said = saidOf(e, native);
      if (said !== undefined) e = { ...e, message: { ...rec(e["message"]), [SAID]: said } };
    } catch {
      e = { type: UNREADABLE }; // a getter threw
    }
    const { role, toolCallId, toolName } = (e["message"] ?? {}) as Rec;
    alone = role === "toolResult" && typeof toolCallId === "string" && typeof toolName === "string" ? { id: toolCallId, name: toolName } : undefined;
    const out = withoutCopies(inner.push(e));
    if (e["type"] === "turn_end" || e["type"] === "agent_end") read.clear();
    return out;
  };
  return {
    push: (native, signal) => withReadings(read, () => push(native, signal)),
    // Pi's own end of a stopped run can be missing, for example when the app no longer listens.
    flush: () => withReadings(read, () => withoutCopies([...(isAborted(lastSignal) ? inner.push({ type: SIGNALLED }) : []), ...inner.flush()])),
  };
}

export default createPiNormalizer;
export type { AgEvent, AgPausedAsk, JsonValue };

export { PACKAGE } from "./version.js";
export { PI_HOST_ASK, PI_HOST_ASK_END, PI_HOST_CANCELLED, PI_HOST_CLIENT_CALL, PI_HOST_COMPLETE, PI_HOST_DENIED, PI_HOST_ERROR, PI_HOST_INPUT_REPORT, PI_HOST_PROVIDER_EVENT, PI_HOST_STARTED } from "./host-events.js";
export * from "./input.js";
export { onlyApproved, type PiApprovalCheck } from "./same-input.js";
