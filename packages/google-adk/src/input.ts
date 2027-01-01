/**
 * From an AgJSON input to what ADK's runner takes. Nothing here runs ADK, stores anything or keeps
 * state: the app does all of it. What ADK can't take is named with its place in the input, and an input
 * that would be applied wrongly throws before anything has changed.
 */
import {
  type AgAnswerCheck,
  type AgConverted,
  type AgGiven,
  type AgHitlAnswer,
  type AgHostWord,
  type AgInputConverter,
  type AgInputLeftOut,
  type AgInputPath,
  type AgInputRefusal,
  type AgInputRefused,
  AgInputRefusedError,
  type AgInputToolResult,
  AgPausedAsk,
  type AgGranted,
  type AgPendingAsk,
  type AgSettledBy,
  checkAnswerSet,
  usesGrantModes,
  type JsonValue,
  toJsonValue,
  toJsonValueSafe,
  RESULT_UNKNOWN,
  askedAgain,
} from "@silverprotocol/core";
import { ADK_CONFIRMATION_PENDING_ERROR, ADK_REJECTION_ERROR_CODE, USER_DECLINED } from "./failure-text.js";
import { createAdkNormalizer } from "./index.js";
import { isCardPartial, withNotice, withoutNotice, withUnshownRequests } from "./not-all-shown.js";
import { isJsonObject, isTooDeep, withoutProtoMembers } from "./json-guards.js";
import { APPROVAL, CHOSEN, type ChosenSettings, holdsEdit, holdsNote, type NoteSealer, type PluginNote, type SealedSettings, sealChoice, writeNote } from "./plugin-note.js";

type Obj = { [k: string]: JsonValue };

/** Gemini's `Part`, as far as an input fills it.
 * @beta
 */
export type AdkInputPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { fileData: { fileUri: string; mimeType?: string } }
  | { functionResponse: { id: string; name: string; response: { [k: string]: JsonValue } } };

/** Gemini's `Content`, the `newMessage` of `runner.runAsync()`.
 * @beta
 */
export interface AdkInputContent {
  role: "user";
  parts: AdkInputPart[];
}

/** An event for ADK's session: give it to ADK's `createEvent()`, and that to `sessionService.appendEvent()`.
 * @beta
 */
export interface AdkSessionEvent {
  invocationId: string;
  author: string;
  content: AdkInputContent;
}

/**
 * How a paused run goes on, in this order:
 *
 * 1. Append each of `append` to the session.
 * 2. Pass `run` to `runner.runAsync()`, with the user's and the session's id.
 *
 * @beta
 */
export interface AdkStep {
  append: AdkSessionEvent[];
  run: { newMessage: AdkInputContent; invocationId?: string };
}

/** ADK's own question for a yes, put a second time. An event for ADK's session, like {@link AdkSessionEvent}.
 * @beta
 */
export interface AdkQuestionEvent {
  invocationId: string;
  author: string;
  branch?: string;
  isolationScope?: string;
  longRunningToolIds: string[];
  content: { role: "user"; parts: { functionCall: { id: string; name: string; args: { [k: string]: JsonValue } } }[] };
}

/**
 * What the app writes into ADK's session so that the person is asked again: append each of these, in this order. The
 * first is the new question, the second closes the old one and says that the server wrote it. No run starts.
 *
 * @beta
 */
export interface AdkAskedAgain {
  append: (AdkSessionEvent | AdkQuestionEvent)[];
}

/** A pause of ADK: its session as it stands, `(await sessionService.getSession(…)).events`.
 * @beta
 */
export interface AdkPause {
  /** The session's id. The plugin needs it: without it, nothing goes to the plugin. */
  id?: string;
  events: readonly unknown[];
}

/** How a run of ADK is stopped: abort the `AbortController` whose `signal` the app gave `runner.runAsync()` as `abortSignal`.
 * @beta
 */
export interface AdkStop {
  abort: "abortSignal";
}

/** What the app decides, not the sender.
 * @beta
 */
export interface AdkInputSetup {
  /** Whether the runner has `resumabilityConfig: { isResumable: true }`. */
  resumable?: boolean;
  /** The names of the tools that the client runs, each a long-running tool of the agent. Only these take a result from an input. */
  clientTools?: readonly string[];
  /**
   * Whether a link in a message may go to the model. Google's service opens it, with your project's rights where it is
   * an address of Google's storage or file service. Without this function every link is left out.
   */
  allowLink?: (url: string) => boolean;
  /**
   * The plugin of `@silverprotocol/google-adk/plugin`, which the runner has first in its list. With it a person can
   * change a call's arguments (see `editFits`), the model reads why a person said no, and new messages can come
   * beside the answers.
   */
  plugin?: { seal(text: string): string };
  /** Whether changed arguments fit the tool of this name. Without it, or without the plugin, an answer that changes them is refused. */
  editFits?: (tool: string, args: { readonly [k: string]: JsonValue }) => boolean;
  /** The models a sender may choose for a run. Left out, or without the plugin, none. */
  models?: readonly string[];
  /** How hard the model may think, if a sender may choose. Left out, or without the plugin, none. */
  efforts?: readonly AdkEffort[];
  /**
   * The names of the agents that a sender's choice is for. Left out: only the agent at the top. Name no agent that checks or
   * filters what another one does, since a sender could then give it a weaker model.
   */
  settingsFor?: readonly string[];
  /**
   * `true` if the normalizer has the option `grantModes`. Then give `answers()` the paused turn's `asks`, from your store and
   * never from the client, as `host.asks`: a yes without its stored question is refused. The chosen modes come back in
   * `granted`.
   */
  grantModes?: boolean;
}

/** Gemini's levels of thinking.
 * @beta
 */
export type AdkEffort = "minimal" | "low" | "medium" | "high";

/** What a sender chose, for `runAsync()`: spread `runConfig` into your own.
 * @beta
 */
export interface AdkSettings {
  runConfig?: { readonly [CHOSEN]: SealedSettings };
}

/** An entry of `openAsks()`.
 * @beta
 */
export interface AdkOpenAsk extends AgPendingAsk {
  /**
   * The client runs this tool, and its card can't show all details of the call: the client would run something else than the
   * model asked for. Don't pass the call on. Its key in `deny` of `answers()` ends it, and the model reads that it was refused.
   */
  notAllShown?: true;
}

/** From {@link createAdkInput}.
 * @beta
 */
export interface AdkInputConverter extends AgInputConverter<AdkInputContent, AdkSettings, AdkPause, AdkStep, AdkStop, AdkAskedAgain> {
  openAsks(pause: AdkPause): readonly AdkOpenAsk[];
}

const WHY = {
  block: "ADK can't take this kind of content",
  link: "the app does not let links of a sender go to the model",
  empty: "nothing of this message is left",
  name: "the content goes in, and its name does not",
  member: "ADK has no place for this",
  setting: "the app does not let a sender choose this",
  fixed: "this package can't set it for a run; set it on the agent",
  reason: "ADK does not tell the model why the user said no",
  denied: "the call was refused",
  failed: "a failed call has only its error",
  outcome: "outcome and isError disagree, and outcome was used",
} as const;

/** Blocks with a file in them: Gemini takes each by its media type. */
const MEDIA: readonly string[] = ["image", "audio", "file", "document"];

const SAY = {
  started: `${RESULT_UNKNOWN} It was not run again. Check before you call the tool again.`,
  /** For people who read ADK's session. Neither the model nor a tool gets it. */
  written: "Written by the server, not by a person. The call had its yes, and the app has said what became of it: see its result.",
  /** The same, for a question that is put again. */
  closed: "Written by the server, not by a person. The call had its yes, but the server stopped before it ran, so the person is asked again.",
  denied: USER_DECLINED,
  empty: "The user left the answer empty.",
  /** ADK's own words for a call that got a no (tools/tool_confirmation.js). */
  rejected: "This tool call is rejected.",
} as const;

const SIGN_IN = "adk_request_credential";
const QUESTION = "adk_request_input";
/** ADK's own tool with which a model lets the user choose. */
const CHOICE = "get_user_choice";
/** How core's id of a question that is put again begins. */
/** The code of the event with which ADK ends an aborted run. */
const ABORTED = "INVOCATION_ABORTED";
const AGAIN = /^again-[0-9a-f]{32}$/;
/** A question that this converter put again, and no call of a model that begins like one. */
const isAgain = ({ id, name }: Call): boolean => name === APPROVAL && AGAIN.test(id);
const HELPERS: ReadonlySet<string> = new Set([APPROVAL, SIGN_IN, QUESTION, CHOICE]);

/** One call of a session: the event it came in, and its place there. */
interface Call {
  readonly at: number;
  /** The id of ADK's event. */
  readonly eventId: string;
  readonly id: string;
  readonly name: string;
  readonly args: Obj;
  readonly author: string;
  readonly invocationId: string;
  readonly event: Obj;
}

/** An open question, with what ADK needs to go on. */
interface Open extends AgPendingAsk {
  /** `choice`: ADK's own tool for it. `node`: a question of a Workflow's step. `text`: ADK's input tool, whose answer is a plain text. */
  readonly how: "approval" | "ran" | "refused" | "sign-in" | "choice" | "node" | "text" | "client";
  readonly call: Call;
  /** An approval's: the call that waits for it. */
  readonly waiting?: { id: string; name: string };
  /** How many calls of the invocation have the id of the call that waits. */
  readonly calls: number;
}

const partsOf = (event: Obj): Obj[] => {
  const content = event["content"];
  const parts = isJsonObject(content) ? content["parts"] : undefined;
  return Array.isArray(parts) ? parts.filter(isJsonObject) : [];
};
const textOf = (value: JsonValue | undefined): string => (typeof value === "string" ? value : "");

/** An event as JSON. One value that JSON can't hold doesn't take the session's other questions away: a mark stands in its place, as in the stream. */
function copyOfEvent(event: unknown): JsonValue {
  try {
    return toJsonValue(event);
  } catch {
    return toJsonValue(toJsonValueSafe(event, { errorMessages: false }));
  }
}

/** The events of a session, as JSON. One that is none holds no question that ADK could go on with. */
function readEvents(pause: AdkPause): Obj[] {
  const events: unknown = isJsonObject(pause) ? Reflect.get(pause, "events") : undefined;
  if (!Array.isArray(events)) return [];
  return events.flatMap((raw: unknown): Obj[] => {
    const event = copyOfEvent(withUnshownRequests(raw, APPROVAL));
    if (!isJsonObject(event) || event["partial"] === true) return [];
    asStored.set(event, raw);
    return [event];
  });
}
/** ADK's own event behind each copy. */
const asStored = new WeakMap<Obj, unknown>();

/** The arguments of ADK's request as its session holds them. ADK compares the call in them with its own, and JSON can't hold every value. */
function storedArgs({ event, id, name, args }: Call): Obj {
  try {
    const raw = asStored.get(event);
    const parts = isJsonObject(raw) && isJsonObject(raw["content"]) ? raw["content"]["parts"] : undefined;
    for (const part of Array.isArray(parts) ? parts : []) {
      const call = isJsonObject(part) ? part["functionCall"] : undefined;
      if (isJsonObject(call) && call["id"] === id && call["name"] === name && isJsonObject(call["args"])) return { ...call["args"] };
    }
  } catch {
    // a live object can throw when it is read
  }
  return args;
}

/** The ask of each question as this package's stream gives it, by the id of ADK's call for it. */
function asksOf(events: readonly Obj[]): Map<string, AgPausedAsk> {
  const asks = new Map<string, AgPausedAsk>();
  const normalizer = createAdkNormalizer({ invokeId: "input", hostCompletion: true });
  for (const event of events) {
    if (event["author"] === "user") continue;
    for (const e of normalizer.push(event)) {
      if (e.type !== "hitl.ask") continue;
      const ask = AgPausedAsk.safeParse(e);
      const request = ask.success ? (ask.data.metadata?.["requestCallId"] ?? ask.data.toolCallId) : undefined;
      if (ask.success && typeof request === "string") asks.set(request, ask.data);
    }
  }
  return asks;
}

/** Every open question of a session, oldest first. */
/** ADK gives a call that waits for a yes a first result, which only says so. */
function isPlaceholder(event: Obj, result: Obj): boolean {
  const actions = event["actions"];
  const asked = isJsonObject(actions) ? actions["requestedToolConfirmations"] : undefined;
  return (isJsonObject(asked) && Object.hasOwn(asked, textOf(result["id"]))) || (isJsonObject(result["response"]) && result["response"]["error"] === ADK_CONFIRMATION_PENDING_ERROR);
}

/** Whether a check of the app says yes. One that throws says no, and so does a promise. Where that fails and nobody listens,
 *  Node would end the process. */
function saysYes(check: () => unknown): boolean {
  try {
    const answer = check();
    if (answer instanceof Promise) answer.catch(() => {});
    return answer === true;
  } catch {
    return false;
  }
}

/** The call that waits for a sign-in. ADK writes the member in either spelling. */
const signsInFor = ({ args }: Call): string => textOf(args["functionCallId"] ?? args["function_call_id"]);

function openOf(pause: AdkPause, clientTools: ReadonlySet<string>, hasPlugin: boolean): Open[] {
  const events = readEvents(pause);
  const calls: Call[] = [];
  const answered = new Map<string, number>(); // a call's id → the last event with a result for it
  const ended = new Map<string, number>(); // a call's id → the last event in which the agent gives its result: ADK takes no yes after it
  const confirmed = new Set<string>(); // the approvals that got a yes
  const yes = new Map<string, number>(); // an approval that got a yes, also one with changed arguments → the event with it
  const closed = new Set<string>(); // an approval that got a no
  const made = new Map<string, number>(); // an invocation's call, by its id → how many calls have that id
  const repeated = new Map<string, number>(); // a call in one answer of the model → how often it has been counted
  const callKey = (invocationId: string, id: string): string => JSON.stringify([invocationId, id]);
  let lastText = -1; // the last event with a text of the user
  events.forEach((event, at) => {
    for (const part of partsOf(event)) {
      const { functionCall: fc, functionResponse: fr, text } = part;
      if (isJsonObject(fc)) {
        const key = callKey(textOf(event["invocationId"]), textOf(fc["id"]));
        // ADK can give the calls of one answer of the model more than once: they count as often as one event has them.
        const answer = textOf(event["interactionId"]);
        if (answer === "") made.set(key, (made.get(key) ?? 0) + 1);
        else {
          const inEvent = partsOf(event).filter(({ functionCall }) => isJsonObject(functionCall) && functionCall["id"] === fc["id"]).length;
          const inAnswer = JSON.stringify([key, answer]);
          const counted = repeated.get(inAnswer) ?? 0;
          if (inEvent > counted) made.set(key, (made.get(key) ?? 0) + inEvent - counted);
          repeated.set(inAnswer, Math.max(inEvent, counted));
        }
      }
      if (isJsonObject(fc) && (HELPERS.has(textOf(fc["name"])) || clientTools.has(textOf(fc["name"]))))
        calls.push({ at, eventId: textOf(event["id"]), id: textOf(fc["id"]), name: textOf(fc["name"]), args: isJsonObject(fc["args"]) ? fc["args"] : {}, author: textOf(event["author"]), invocationId: textOf(event["invocationId"]), event });
      // ADK takes an answer to its questions from the user alone. An agent's, also a remote one's, is none. When a run is
      // aborted, ADK itself answers what is open in the agent's name: that closes the question, and is never a yes.
      const isUsers = event["author"] === "user";
      if (isJsonObject(fr) && HELPERS.has(textOf(fr["name"])) && !isUsers && event["errorCode"] !== ABORTED) continue;
      if (isJsonObject(fr) && typeof fr["id"] === "string") {
        answered.set(fr["id"], at);
        if (event["author"] !== "user" && !isPlaceholder(event, fr)) ended.set(fr["id"], at);
        if (fr["name"] === APPROVAL && isJsonObject(fr["response"]) && fr["response"]["confirmed"] === true && isUsers) confirmed.add(fr["id"]);
        if (fr["name"] === APPROVAL && isJsonObject(fr["response"])) {
          // ADK takes the last answer to a question. The plugin lets no yes count after a no.
          if (!isUsers || (fr["response"]["confirmed"] !== true && !holdsEdit(fr["response"]["payload"]))) {
            closed.add(fr["id"]);
            yes.delete(fr["id"]);
          } else if (!hasPlugin || !closed.has(fr["id"])) yes.set(fr["id"], at);
        }
      }
      if (event["author"] === "user" && typeof text === "string" && text !== "") lastText = at;
    }
  });
  // A client's tool that needs a yes waits for the client only after it.
  const unconfirmed = new Set(calls.flatMap(({ id, name, args }) => (name === APPROVAL && !confirmed.has(id) && isJsonObject(args["originalFunctionCall"]) ? [textOf(args["originalFunctionCall"]["id"])] : [])));
  const waitingFor = ({ name, args }: Call): { id: string; name: string } | undefined => {
    const original = name === APPROVAL ? args["originalFunctionCall"] : undefined;
    return isJsonObject(original) ? { id: textOf(original["id"]), name: textOf(original["name"]) } : undefined;
  };
  /** ADK stores an answer before the tool runs, and the result after: a server that stops between them leaves none. */
  const hasNoResult = (call: Call, said: number | undefined): boolean => {
    const waiting = waitingFor(call);
    return said !== undefined && waiting !== undefined && waiting.id !== "" && !clientTools.has(waiting.name) && (answered.get(waiting.id) ?? -1) < said && (ended.get(waiting.id) ?? -1) < call.at;
  };
  const mayHaveRun = (call: Call): boolean => hasNoResult(call, yes.get(call.id));
  const wasRefused = (call: Call): boolean => !yes.has(call.id) && hasNoResult(call, answered.get(call.id));
  // Two servers can ask again at the same moment. The newest of such questions counts; an answer to the other finds nothing.
  const newest = new Map<string, Call>();
  const sameCall = (call: Call): string => callKey(call.invocationId, waitingFor(call)?.id ?? "");
  for (const call of calls) if (isAgain(call)) newest.set(sameCall(call), call);
  // A call that may have run is no question, whatever else was asked about it: the app settles it or asks again first.
  const marked = new Set(calls.filter(mayHaveRun).map(sameCall));
  const waits = calls.filter((call) => {
    const { id, at, name } = call;
    if (mayHaveRun(call) || wasRefused(call)) return true;
    // The call has its result, so ADK takes no answer to a question about it any more.
    if (name === APPROVAL && (ended.get(waitingFor(call)?.id ?? "") ?? -1) > at) return false;
    if (clientTools.has(name) && unconfirmed.has(id)) return false;
    const result = answered.get(id);
    if (result === undefined || result < at) return !isAgain(call) || (newest.get(sameCall(call)) === call && !marked.has(sameCall(call)));
    // A long-running tool can give a first result of its own while the client still works.
    return clientTools.has(name) && !events.slice(at).some((e) => e["author"] === "user" && partsOf(e).some((p) => isJsonObject(p["functionResponse"]) && p["functionResponse"]["id"] === id));
  });
  if (waits.length === 0) return [];
  const invocations = new Set(waits.map((c) => c.invocationId));
  const asks = asksOf(events.filter((e) => invocations.has(textOf(e["invocationId"]))));
  // A key is made of ids, since the app keeps it over a restart. Requests that share their ids get a number.
  const keys = new Map<string, number>();
  return waits.flatMap((call): Open[] => {
    const ids = JSON.stringify([call.invocationId, call.eventId, call.id]);
    const nth = (keys.get(ids) ?? 0) + 1;
    keys.set(ids, nth);
    const key = nth === 1 ? ids : `${ids}#${nth}`;
    // Nobody can say which of two calls with one id an answer means.
    const shared = (id: string): { calls: number; unclear?: true } => {
      const calls = made.get(callKey(call.invocationId, id)) ?? 1;
      return { calls, ...(calls > 1 ? { unclear: true } : {}) };
    };
    if (clientTools.has(call.name)) return [{ key, call, how: "client", runBy: "client", ...shared(call.id), ask: { askId: call.id, kind: "form", toolCallId: call.id } }];
    const ask = asks.get(call.id);
    if (ask === undefined) return [];
    if (call.name === SIGN_IN) {
      const id = signsInFor(call);
      const name = events.flatMap(partsOf).flatMap(({ functionCall: fc }) => (isJsonObject(fc) && fc["id"] === id ? [textOf(fc["name"])] : []))[0];
      return [{ key, call, ask, how: "sign-in", ...(name !== undefined ? { waiting: { id, name } } : {}), calls: 1 }];
    }
    if (call.name === CHOICE) return [{ key, call, ask, how: "choice", ...shared(call.id) }];
    if (call.name === QUESTION) {
      if (typeof call.args["interruptId"] === "string") return [{ key, call, ask, how: "node", calls: 1 }];
      return lastText > call.at ? [] : [{ key, call, ask, how: "text", calls: 1 }];
    }
    const waiting = waitingFor(call);
    if (waiting !== undefined && mayHaveRun(call)) return [{ key, call, ask, how: "ran", mayHaveRun: true, waiting, calls: shared(waiting.id).calls }];
    if (waiting !== undefined && wasRefused(call)) return [{ key, call, ask, how: "refused", waiting, calls: shared(waiting.id).calls }];
    return [{ key, call, ask, how: "approval", calls: 1, ...(waiting !== undefined ? { waiting, ...shared(waiting.id) } : {}) }];
  });
}

const respond = (id: string, name: string, response: Obj): AdkInputPart => {
  const kept = withoutProtoMembers(response);
  return { functionResponse: { id, name, response: isJsonObject(kept) ? kept : {} } };
};

/** A result as the client hears of it: without what is said to the model only. */
const forClient = (part: AdkInputPart): AdkInputPart => {
  if (!("functionResponse" in part)) return part;
  const { id, name, response } = part.functionResponse;
  if (response["error"] === SAY.started) return respond(id, name, { error: RESULT_UNKNOWN });
  return response["error_code"] === ADK_REJECTION_ERROR_CODE ? respond(id, name, refusal()) : part;
};

/** What a call gets as its result when a person said no to it. The model reads `words`. */
const refusal = (words: string = SAY.denied): Obj => ({ error: words === "" ? SAY.denied : words, error_code: ADK_REJECTION_ERROR_CODE });

/** What a client's tool gave, as ADK gives a tool's result to the model. Only the members named here are read. */
function responseOf(result: AgInputToolResult, path: AgInputPath, notApplied: AgInputLeftOut[]): Obj {
  const leaveOut = (reason: string, ...at: (string | number)[]): void => void notApplied.push({ path: [...path, ...at], reason });
  const known = new Set(["toolCallId", "content", "structuredContent", "outcome", "isError", "errorText", "errorCode"]);
  for (const [member, value] of Object.entries(result)) if (!known.has(member) && value !== undefined) leaveOut(WHY.member, member);
  const texts: string[] = [];
  result.content.forEach((block, i) => {
    if (isJsonObject(block) && block["type"] === "text" && typeof block["text"] === "string") texts.push(block["text"]);
    else leaveOut(WHY.block, "content", i);
  });
  const failed = result.outcome === undefined ? result.isError === true : result.outcome !== "ok";
  if (result.outcome !== undefined && result.isError !== undefined && result.isError !== failed) leaveOut(WHY.outcome, "isError");
  const text = texts.join("\n");
  const data = result.structuredContent;
  if (failed) {
    if (data !== undefined) leaveOut(WHY.failed, "structuredContent");
    if (result.errorText !== undefined && text !== "") leaveOut(WHY.failed, "content");
    // A person's no isn't a failure: with ADK's own code for it, the card reads as refused.
    if (result.outcome === "denied") {
      if (result.errorCode !== undefined && result.errorCode !== ADK_REJECTION_ERROR_CODE) leaveOut(WHY.denied, "errorCode");
      return refusal(result.errorText ?? text);
    }
    return { error: result.errorText ?? text, ...(result.errorCode !== undefined ? { error_code: result.errorCode } : {}) };
  }
  // ADK gives the model the whole object: with a text beside the data, the form that an MCP tool's result has there.
  if (data !== undefined && text !== "") return { content: texts.map((one) => ({ type: "text", text: one })), structuredContent: data };
  return isJsonObject(data) ? data : { result: data ?? text };
}

/** The step a set of answers makes, with what is wrong with it. */
interface Plan {
  readonly granted: readonly AgGranted[];
  readonly check: Required<AgAnswerCheck>;
  readonly step: AdkStep;
  /** What the app puts into the session or sends, and the client has to hear: ADK gives no event for it. */
  readonly results: readonly AdkSessionEvent[];
}

/**
 * Creates the converter from AgJSON inputs to the calls of ADK's runner.
 *
 * @beta
 */
export function createAdkInput(setup: AdkInputSetup = {}): AdkInputConverter {
  const { resumable = false, allowLink, editFits } = setup;
  const sealer: NoteSealer | undefined = setup.plugin;
  const models = sealer === undefined ? [] : (setup.models ?? []);
  const efforts = sealer === undefined ? [] : (setup.efforts ?? []);
  const usesModes = usesGrantModes(setup);
  const clientTools = new Set((setup.clientTools ?? []).filter((name) => !HELPERS.has(name)));

  const mayLink = (url: string): boolean => allowLink !== undefined && saysYes(() => allowLink(url));

  const contentOf = (blocks: readonly unknown[], at: AgInputPath, notApplied: AgInputLeftOut[]): AdkInputPart[] =>
    blocks.flatMap((raw, i): AdkInputPart[] => {
      const block = isJsonObject(raw) ? raw : {};
      const source = isJsonObject(block["source"]) ? block["source"] : {};
      if (block["type"] === "text" && typeof block["text"] === "string") return [{ text: block["text"] }];
      if (MEDIA.includes(textOf(block["type"]))) {
        const { type, data, url, mediaType } = source;
        const isTaken = typeof mediaType === "string" && type === "base64" ? typeof data === "string" : type === "url" && typeof url === "string" && mayLink(url);
        if (isTaken) for (const member of ["filename", "title"]) if (typeof block[member] === "string") notApplied.push({ path: [...at, i, member], reason: WHY.name });
        if (type === "base64" && typeof data === "string" && typeof mediaType === "string") return [{ inlineData: { mimeType: mediaType, data } }];
        if (type === "url" && typeof url === "string") {
          if (mayLink(url)) return [{ fileData: { fileUri: url, ...(typeof mediaType === "string" ? { mimeType: mediaType } : {}) } }];
          notApplied.push({ path: [...at, i], reason: WHY.link });
          return [];
        }
      }
      notApplied.push({ path: [...at, i], reason: WHY.block });
      return [];
    });

  /** The messages of a person. One of another role is refused: a sender could else write an answer of the model. */
  function readMessages(messages: readonly unknown[], at: AgInputPath): { native: AdkInputContent[]; ids: { id: string }[]; refused: AgInputRefused[]; notApplied: AgInputLeftOut[] } {
    const refused: AgInputRefused[] = [];
    const notApplied: AgInputLeftOut[] = [];
    const ids: { id: string }[] = [];
    const native = messages.flatMap((message, i): AdkInputContent[] => {
      const path = [...at, i];
      if (!isJsonObject(message) || !Array.isArray(message["content"])) return void refused.push({ path, code: "malformed" }), [];
      if (holdsNote(message)) return void refused.push({ path, code: "reserved-key" }), [];
      if (message["role"] !== "user") return void refused.push({ path: [...path, "role"], code: "role" }), [];
      for (const member of ["metadata", "messageMetadata"]) if (message[member] !== undefined) notApplied.push({ path: [...path, member], reason: WHY.member });
      const parts = contentOf(message["content"], [...path, "content"], notApplied);
      if (parts.length === 0) return void notApplied.push({ path, reason: WHY.empty }), [];
      if (typeof message["id"] === "string") ids.push({ id: message["id"] });
      return [{ role: "user", parts }];
    });
    return { native, ids, refused, notApplied };
  }

  /** Reads a set and builds its step. Only a set with nothing missing or refused has a step to use. */
  function plan(pause: AdkPause, given: readonly AgGiven[], hostWord: AgHostWord): Plan {
    const { host, refused: unread } = readHost(hostWord);
    const session = isJsonObject(pause) && typeof pause.id === "string" ? pause.id : "";
    const plugin = session === "" ? undefined : sealer;
    const all = openOf(pause, clientTools, sealer !== undefined);
    const open = all.filter(({ how }) => how !== "refused");
    const checked = toCheck(open);
    const toolOf = ({ key }: AgPendingAsk): { name: string } | undefined => open.find((one) => one.key === key)?.waiting;
    const read = usesModes ? checkAnswerSet<Obj>(checked, given, { ...host, asks: asChecked(host?.asks, open, checked) }, { toolOf }) : checkAnswerSet<Obj>(checked, given, host);
    const inPublic = (some: readonly AgPendingAsk[]): AgPendingAsk[] => some.flatMap(({ key }) => open.filter((one) => one.key === key).map(asPending)); // it goes to the app, and on to a client
    const refused: AgInputRefused[] = [...read.refused, ...unread];
    const notApplied: AgInputLeftOut[] = [...read.notApplied];
    const beside: { at: AgInputPath; contents: AdkInputContent[] }[] = []; // new messages, for the plugin
    (Array.isArray(given) ? given : []).forEach((one: unknown, g) => {
      const messages: unknown = isJsonObject(one) ? Reflect.get(one, "messages") : undefined;
      if (messages === undefined || (Array.isArray(messages) && messages.length === 0)) return;
      const at = [g, "messages"];
      if (plugin === undefined) return void refused.push({ path: at, code: "message-beside-answers" });
      if (!Array.isArray(messages)) return void refused.push({ path: at, code: "malformed" });
      const { native, ...rest } = readMessages(messages, at);
      for (const one of rest.refused) refused.push(one);
      for (const one of rest.notApplied) notApplied.push(one);
      if (native.length > 0) beside.push({ at, contents: native });
    });
    const append: AdkSessionEvent[] = [];
    const answers: AdkInputPart[] = []; // go into the message that starts the run
    const approvals: { id: string; invocation: string; call: string | undefined; confirmed: boolean; note: PluginNote }[] = [];
    const refusedIds = new Set<string>();
    let words: string | undefined; // the answer to ADK's input tool
    const ended = new Set<string>(); // calls that may have run and have their result now
    const callOf = ({ call, waiting }: Open): string => JSON.stringify([call.invocationId, waiting?.id]);
    // One step is for one pause, so for one run. With nothing but unclear questions, the first run with one goes in.
    const invocationId = read.pause ?? open.find(({ key }) => read.settled.has(key))?.call.invocationId;
    const settled = open.flatMap((one) => {
      const by = read.settled.get(one.key);
      return by === undefined || one.call.invocationId !== invocationId ? [] : [{ one, by }];
    });
    // The app's word on one of ADK's questions for a call holds for the others.
    const said = new Set(settled.flatMap(({ one }) => (one.how === "ran" ? [callOf(one)] : [])));
    const known = new Set(open.flatMap((one) => (one.how === "ran" && said.has(callOf(one)) ? [one.key] : [])));
    const missing = inPublic(read.missing).filter(({ key }) => !known.has(key));
    const waiting = inPublic(read.waiting).filter(({ key }) => !known.has(key));
    const results: AdkSessionEvent[] = [];
    const told: AdkSessionEvent[] = []; // for the client only: the answer to a question closes its card
    // The model reads one result for each call, also for calls with the same id.
    const result = ({ call, how, calls }: Open, to: { id: string; name: string }, response: Obj): void =>
      void results.push({ invocationId: call.invocationId, author: how === "client" || how === "choice" ? "user" : call.author, content: { role: "user", parts: Array.from({ length: calls }, () => respond(to.id, to.name, response)) } });

    // A call that got a no before the server stopped: it did not run, and the model has yet to hear of the no.
    for (const one of all) if (one.how === "refused" && one.waiting !== undefined && one.call.invocationId === invocationId && !open.some((other) => callOf(other) === callOf(one)) && !ended.has(callOf(one))) {
      ended.add(callOf(one));
      result(one, one.waiting, { error: SAY.rejected });
    }
    for (const { one, by } of settled) {
      const path: AgInputPath = "path" in by ? by.path : ["host"];
      const refuse = (code: AgInputRefusal, ...at: string[]): void => void refused.push({ path: [...path, ...at], code });
      // The name under which this converter writes to the plugin is never a sender's.
      if ((by.by === "answer" && holdsNote(by.answer)) || (by.by === "result" && holdsNote(by.result))) {
        refuse("reserved-key");
        continue;
      }
      if (isTooDeep(by)) {
        refuse("malformed");
        continue;
      }
      if (one.how === "sign-in") settleSignIn(one, by, path, refuse);
      else if (one.how === "ran") settleRan(one, by);
      else if (one.how === "client") settleClient(one, by, path, refuse);
      else if (by.by === "result") refuse("not-open", "toolCallId"); // only an answer settles a question
      else if (one.how === "approval") settleApproval(one, by, path, refuse);
      else settleQuestion(one, by, path, refuse);
    }

    function settleClient(one: Open, by: AgSettledBy<Obj>, path: AgInputPath, refuse: (code: AgInputRefusal, ...at: string[]) => void): void {
      if (by.by === "answer" && by.answer.status === "resolved") return refuse("reply-not-applicable"); // only a result says what the tool did
      if (by.by === "answer") leaveOutOf(by.answer, path, true);
      result(one, one.call, by.by === "result" ? responseOf(by.result, path, notApplied) : by.by === "finished" ? by.outcome : by.by === "started" ? { error: SAY.started } : refusal(reasonOf(by)));
    }
    /** ADK can't go on with a sign-in without the app, which holds the secret of it. A no needs none: the call that waits gets
     *  its result. The sign-in of a whole set of tools is about no call, and ADK has no way to hear a no to it. */
    function settleSignIn(one: Open, by: AgSettledBy<Obj>, path: AgInputPath, refuse: (code: AgInputRefusal, ...at: string[]) => void): void {
      const isNo = by.by === "denied" || (by.by === "answer" && by.answer.status !== "resolved");
      if (!isNo || one.waiting === undefined) return refuse("not-offered");
      if (by.by === "answer") leaveOutOf(by.answer, path, true);
      // ADK's own request gets an answer without a credential, which it takes for none. A resumed run would else wait on.
      append.push({ invocationId: one.call.invocationId, author: "user", content: { role: "user", parts: [respond(one.call.id, SIGN_IN, { error: SAY.denied })] } });
      result(one, one.waiting, refusal(reasonOf(by)));
    }
    /** It never runs again: only the app's word gets here. ADK can have asked more than once for the call: it gets one result. */
    function settleRan(one: Open, by: AgSettledBy<Obj>): void {
      if (one.waiting === undefined || ended.has(callOf(one))) return;
      ended.add(callOf(one));
      result(one, one.waiting, by.by === "finished" ? by.outcome : { error: SAY.started });
    }
    function settleApproval(one: Open, by: AgSettledBy<Obj>, path: AgInputPath, refuse: (code: AgInputRefusal, ...at: string[]) => void): void {
      if ((by.by === "unclear" || (by.by === "denied" && one.unclear === true)) && one.waiting !== undefined) {
        // ADK throws for an answer to one of two calls with the same id, also for a no. So the no is in the session before the run.
        append.push({ invocationId: one.call.invocationId, author: "user", content: { role: "user", parts: [respond(one.call.id, APPROVAL, { confirmed: false })] } });
        if (!refusedIds.has(one.waiting.id)) result(one, one.waiting, { error: SAY.rejected });
        refusedIds.add(one.waiting.id);
        return;
      }
      let confirmed = false;
      const note: PluginNote = {};
      if (by.by === "started" || by.by === "finished") {
        // It gets this result and a no, and does not run again.
        if (one.waiting === undefined || one.waiting.id === "") return refuse("not-offered");
        result(one, one.waiting, by.by === "finished" ? by.outcome : { error: SAY.started });
      } else if (by.by === "answer") {
        leaveOutOf(by.answer, path);
        confirmed = by.answer.status === "resolved";
        // A value for an approval is the call's changed arguments. ADK alone runs a call with the model's only.
        const { reply, reason } = by.answer;
        if (confirmed && reply !== undefined && asksForValue(one)) note.value = reply;
        else if (confirmed && reply !== undefined) {
          if (!fits(one.waiting?.name, reply)) return refuse("edit-not-applicable", "reply");
          note.edited = reply;
          confirmed = false; // the plugin makes it a yes: without it nothing runs, and not the original call
        } else if (!confirmed && plugin !== undefined && reason !== undefined && reason !== "") note.reason = reason;
      }
      approvals.push({ id: one.call.id, invocation: one.call.invocationId, call: one.waiting?.id, confirmed, note });
    }
    /** The tool gave a payload with its request (`requestConfirmation({ payload })`): it wants a value back in its place. */
    function asksForValue({ call }: Open): boolean {
      const asked = call.args["toolConfirmation"];
      return isJsonObject(asked) && asked["payload"] !== undefined && asked["payload"] !== null;
    }
    function fits(tool: string | undefined, args: JsonValue): args is { readonly [k: string]: JsonValue } {
      if (plugin === undefined || editFits === undefined || tool === undefined || !isJsonObject(args) || withoutProtoMembers(args) !== args) return false;
      return saysYes(() => editFits(tool, structuredClone(args))); // a schema's own check can throw for arguments that don't fit
    }
    function settleQuestion(one: Open, by: AgSettledBy<Obj>, path: AgInputPath, refuse: (code: AgInputRefusal, ...at: string[]) => void): void {
      const yes = by.by === "answer" && by.answer.status === "resolved" ? by.answer : undefined;
      if (by.by === "answer") leaveOutOf(by.answer, path, one.how === "choice");
      if (yes !== undefined && yes.reply === undefined) return refuse("reply-not-applicable");
      if (one.how === "choice") {
        const chosen = one.ask.choices?.find(({ id }) => id === yes?.reply);
        if (yes !== undefined && chosen === undefined) return refuse("reply-not-applicable", "reply");
        return result(one, one.call, chosen !== undefined ? { result: chosen.label } : refusal(reasonOf(by))); // the tool's own result, for which the model waits
      }
      if (one.how === "node") {
        // A step of a Workflow has no way to hear a no.
        if (yes?.reply === undefined) return refuse("not-offered");
        const answer = respond(one.call.id, QUESTION, { result: yes.reply });
        told.push({ invocationId: one.call.invocationId, author: "user", content: { role: "user", parts: [answer] } });
        return void answers.push(answer);
      }
      // ADK doesn't show the model an answer under this question's id, so the answer goes in as a text, which starts a run of
      // its own: a resumed one doesn't read it. Only one text can.
      if (words !== undefined || open.some((other) => other !== one && other.call.invocationId === invocationId)) return refuse("not-offered");
      const said = yes?.reply ?? SAY.denied;
      // ADK leaves an empty text out and tells the model something of its own in the user's name instead.
      words = said === "" ? SAY.empty : typeof said === "string" ? said : JSON.stringify(said);
      const answered: AdkSessionEvent = { invocationId: one.call.invocationId, author: "user", content: { role: "user", parts: [respond(one.call.id, QUESTION, { result: said })] } };
      append.push(answered);
      told.push(answered);
    }
    /** The reason that a person gave for a no: the model reads it as the call's result. */
    function reasonOf(by: AgSettledBy<Obj>): string | undefined {
      return by.by === "answer" ? by.answer.reason : undefined;
    }
    function leaveOutOf(answer: AgHitlAnswer, path: AgInputPath, isRead = false): void {
      if (answer.reason !== undefined && (answer.status === "resolved" || (plugin === undefined && !isRead))) notApplied.push({ path: [...path, "reason"], reason: answer.status === "resolved" ? WHY.member : WHY.reason });
      if (answer.status !== "resolved" && answer.reply !== undefined) notApplied.push({ path: [...path, "reply"], reason: WHY.denied });
    }

    const first = approvals.find(({ call }) => call !== undefined);
    if (first !== undefined && beside.length > 0) first.note = { ...first.note, messages: beside.flatMap(({ contents }) => contents.map((content) => toJsonValue(content))) };
    else for (const { at } of beside) refused.push({ path: at, code: "message-beside-answers" });
    // ADK can ask more than once for one call, and the last answer would count: a no to any of them is a no.
    const refusedCalls = new Set(approvals.flatMap(({ invocation, call, confirmed, note }) => (confirmed || note.edited !== undefined ? [] : [JSON.stringify([invocation, call])])));
    for (const one of approvals) {
      if (one.call === undefined || !refusedCalls.has(JSON.stringify([one.invocation, one.call]))) continue;
      one.confirmed = false;
      delete one.note.edited;
      delete one.note.value;
    }
    answers.push(...approvals.map(({ id, invocation, call, confirmed, note }) => respond(id, APPROVAL, { confirmed, ...(note.value !== undefined && Object.keys(note).length === 1 ? { payload: note.value } : plugin !== undefined && call !== undefined && Object.keys(note).length > 0 ? { payload: writeNote({ session, invocation, request: id, call }, toJsonValue(note), plugin) } : {}) })));

    // ADK takes only a result of the agent as the end of a call, so what the app settled goes into the session in the
    // agent's name: the stored yes then runs nothing, also when somebody gives it to ADK again. ADK's own no to the
    // question starts the run, and says in the session who wrote it.
    if (words === undefined && answers.length === 0) for (const one of open) if (one.how === "ran" && said.has(callOf(one))) answers.push(respond(one.call.id, APPROVAL, { confirmed: false, hint: SAY.written }));

    // An approval has to be alone in its message. With none, the results start the run themselves.
    const alone = words === undefined && answers.length === 0;
    if (!alone) append.push(...results);
    const parts: AdkInputPart[] = words !== undefined ? [{ text: words }] : alone ? results.flatMap((event) => event.content.parts) : answers;
    const step: AdkStep = { append, run: { newMessage: { role: "user", parts }, ...(resumable && invocationId !== undefined && words === undefined ? { invocationId } : {}) } };
    // A mode counts only with its yes, which a no to another question about the same call takes back.
    const granted = read.granted.flatMap((mode) => {
      const one = open.find(({ key }) => key === mode.key);
      if (one === undefined || refusedCalls.has(JSON.stringify([one.call.invocationId, one.waiting?.id]))) return [];
      return [{ ...mode, ...(one.ask.toolCallId !== undefined ? { toolCallId: one.ask.toolCallId } : {}) }];
    });
    return { check: { missing, waiting, refused, notApplied }, step, results: [...results, ...told], granted };
  }

  return {
    support: {
      kinds: ["start", "send", "stop"],
      members: ["messages", "answers", "results", "run"],
      contentTypes: ["text", ...MEDIA],
      settings: [...(models.length > 0 ? ["model"] : []), ...(efforts.length > 0 ? ["reasoning"] : [])],
      editedInput: sealer !== undefined && editFits !== undefined,
      messageBesideAnswers: sealer !== undefined,
      // The question stays open. In the step that brings the answer, the model doesn't see what was said in between.
      messageEndsAsk: false,
      takesBackMessage: false,
      tellsRunning: false,
      tellsRead: false,
      messageIds: false,
    },
    messages(messages) {
      if (!Array.isArray(messages)) throw new AgInputRefusedError([{ path: ["messages"], code: "malformed" }]);
      const { refused, ...read } = readMessages(messages, ["messages"]);
      if (refused.length > 0) throw new AgInputRefusedError(refused);
      return { ...read, report: [] };
    },
    settings(run) {
      const { model, reasoning } = run ?? {};
      const effort = reasoning?.mode === "enabled" ? efforts.find((known) => known === reasoning.effort) : undefined;
      const chosen: ChosenSettings = { ...(models.some((known) => known === model) ? { model } : {}), ...(effort !== undefined ? { effort } : {}) };
      const isUsed = (member: string): boolean => (member === "model" && chosen.model !== undefined) || (member === "reasoning" && effort !== undefined);
      const canBeOpened = (member: string): boolean => member === "model" || (member === "reasoning" && reasoning?.mode === "enabled" && reasoning.effort !== undefined);
      const notApplied = Object.entries(run ?? {}).flatMap(([member, value]): AgInputLeftOut[] => (value === undefined || isUsed(member) ? [] : [{ path: ["run", member], reason: canBeOpened(member) ? WHY.setting : WHY.fixed }]));
      if (effort !== undefined && reasoning?.budgetTokens !== undefined) notApplied.push({ path: ["run", "reasoning", "budgetTokens"], reason: WHY.fixed });
      if (sealer === undefined || Object.keys(chosen).length === 0) return { native: {}, notApplied, report: [] };
      return { native: { runConfig: { [CHOSEN]: sealChoice({ ...chosen, ...(setup.settingsFor !== undefined ? { agents: [...setup.settingsFor] } : {}) }, sealer) } }, notApplied, report: [] };
    },
    openAsks: (pause) => openOf(pause, clientTools, sealer !== undefined).filter(({ how }) => how !== "refused").map((one) => ({ ...asPending(one), ...aboutCall(one), ...(one.how === "client" && isCardPartial(one.call.event, one.call) ? { notAllShown: true as const } : {}) })),
    askAgain(pause, keys) {
      const open = openOf(pause, clientTools, sealer !== undefined).filter(({ how }) => how !== "refused");
      // Two calls with one id: ADK could not tell which of them a new question means.
      // Core knows its own questions by their id, which is ADK's id for the request.
      const known = toCheck(open).map(withOwnWords).map((pending, i) => ({ ...pending, ...(open[i] !== undefined && isAgain(open[i].call) ? { ask: { ...pending.ask, askId: open[i].call.id } } : {}), ...((open[i]?.calls ?? 1) > 1 ? { unclear: true as const } : {}) }));
      const asks = askedAgain(known, keys, () => true, ({ key }) => open.find((one) => one.key === key)?.waiting?.name); // the yes stands in ADK's session
      const append: AdkAskedAgain["append"] = [];
      const report: JsonValue[] = [];
      const done = new Set<string>();
      for (const one of open) {
        const ask = asks.get(one.key);
        const about = JSON.stringify([one.call.invocationId, one.waiting?.id]);
        if (ask === undefined || done.has(about)) continue; // ADK can have asked more than once for one call: it is asked again once
        done.add(about);
        const { invocationId, author, args, event } = one.call;
        // It is saved and nobody has answered it: the server stopped before a client got it. Only the report is owed.
        const isSaved = ask.askId === one.call.id;
        const old = open.filter(({ call, waiting }) => call.invocationId === invocationId && waiting?.id === one.waiting?.id);
        const questionWith = (its: Obj): AdkQuestionEvent => ({
          invocationId,
          author,
          ...(textOf(event["branch"]) !== "" ? { branch: textOf(event["branch"]) } : {}),
          ...(textOf(event["isolationScope"]) !== "" ? { isolationScope: textOf(event["isolationScope"]) } : {}),
          longRunningToolIds: [ask.askId],
          content: { role: "user", parts: [{ functionCall: { id: ask.askId, name: APPROVAL, args: isSaved ? its : withMessage(its, one.ask.message !== withoutNotice(one.ask.message) ? withNotice(ask.message) : (ask.message ?? "")) } }] },
        });
        // The new question first: if the server stops between the two, the call is still marked and can be asked again.
        if (!isSaved) append.push(questionWith(storedArgs(one.call)));
        if (!isSaved) append.push({ invocationId, author: "user", content: { role: "user", parts: old.map(({ call }) => respond(call.id, APPROVAL, { confirmed: false, hint: SAY.closed })) } });
        // ADK's own question names the call in its actions too, and with that the client's turn closes as paused.
        const asked = one.waiting === undefined ? {} : { [one.waiting.id]: { confirmed: false } };
        report.push(...aboutEarlier(), toJsonValue({ ...questionWith(args), actions: { requestedToolConfirmations: asked } }));
      }
      return { native: { append }, notApplied: [], report };
    },
    check: (pause, given, host) => plan(pause, given, host).check,
    answers(pause, given, host): AgConverted<AdkStep> {
      const { check, step, results, granted } = plan(pause, given, host);
      const incomplete = check.waiting.length > 0 || (check.refused.length === 0 && step.run.newMessage.parts.length === 0);
      if (check.refused.length > 0 || incomplete) throw new AgInputRefusedError([...check.refused, ...(incomplete ? [{ path: [], code: "incomplete" as const }] : [])], check.missing);
      return { native: step, notApplied: check.notApplied, report: results.map(({ author, content }) => toJsonValue({ author, content: { ...content, parts: content.parts.slice(0, 1).map(forClient) } })), ...(usesModes ? { granted } : {}) };
    },
    stop: () => ({ native: { abort: "abortSignal" }, notApplied: [], report: [] }),
  };
}

/** A question with its own words alone. Asked again, it gets the sentence on what can't be shown anew, at its end. */
const withOwnWords = (pending: AgPendingAsk): AgPendingAsk => {
  const { message, ...ask } = pending.ask;
  const own = withoutNotice(message);
  return { ...pending, ask: { ...ask, ...(own !== undefined ? { message: own } : {}) } };
};
/** The call that a question is about, for the app: ADK's request for an approval has it with the arguments that the model wrote. A
 *  sign-in's stays out, since its arguments can hold credentials; the other questions are about none. */
function aboutCall({ how, call, waiting }: Open): Pick<AgPendingAsk, "toolCall"> {
  if (how === "client") return { toolCall: { name: call.name, input: call.args } };
  if (waiting === undefined || (how !== "approval" && how !== "ran")) return {};
  const original = call.args["originalFunctionCall"];
  const input = isJsonObject(original) ? original["args"] : undefined;
  return { toolCall: { name: waiting.name, ...(input !== undefined ? { input } : {}) } };
}
const asPending = ({ ask, key, call, runBy, unclear, mayHaveRun }: Open): AgPendingAsk => ({ ask, key, pause: call.invocationId, ...(runBy !== undefined ? { runBy } : {}), ...(unclear !== undefined ? { unclear } : {}), ...(mayHaveRun !== undefined ? { mayHaveRun } : {}) });

/** The open questions for core's checks. ADK can ask more than once about one call, each time under an id of its own. Core
 *  takes two questions with one call for unclear, since a result could mean either; here only an answer settles them, and an
 *  answer names its question. */
function toCheck(open: readonly Open[]): AgPendingAsk[] {
  return open.map((one) => {
    const { toolCallId, ...ask } = one.ask;
    const isAskedTwice = one.how !== "client" && toolCallId !== undefined && open.some((other) => other !== one && other.how !== "client" && other.ask.toolCallId === toolCallId && other.call.invocationId === one.call.invocationId);
    return isAskedTwice ? { ...asPending(one), ask } : asPending(one);
  });
}

/** The app's stored questions, in the form of those that core checks: see toCheck(). */
function asChecked(stored: AgHostWord["asks"], open: readonly Open[], checked: readonly AgPendingAsk[]): AgHostWord["asks"] {
  if (!Array.isArray(stored)) return stored;
  const withoutCall = new Map(open.flatMap(({ ask }, i) => (ask.toolCallId !== undefined && checked[i]?.ask.toolCallId === undefined ? [[ask.askId, ask.toolCallId] as const] : [])));
  return (stored as readonly AgPausedAsk[]).map((one: AgPausedAsk) => {
    try {
      const callId = withoutCall.get(one.askId);
      if (callId === undefined || one.toolCallId !== callId) return one;
      const { toolCallId: _, ...rest } = one;
      return rest;
    } catch {
      return one; // an object that throws when it is read: core says so
    }
  });
}

/** What a client hears of the earlier question when it is put again: nothing beside the new one. */
const aboutEarlier = (): JsonValue[] => [];

/** ADK's question with the words of the new one, where ADK's own screens show them too. */
function withMessage(args: Obj, message: string): Obj {
  const confirmation = isJsonObject(args["toolConfirmation"]) ? args["toolConfirmation"] : {};
  return { ...args, toolConfirmation: { ...confirmation, hint: message } };
}

/** What the app says, with the saved results of its calls as ADK takes them. One that is no JSON is refused: the model would
 *  read of a call that ran that it gave nothing. */
function readHost(host: AgHostWord): { host: AgHostWord<Obj>; refused: AgInputRefused[] } {
  const refused: AgInputRefused[] = [];
  const given: unknown = host?.finished;
  if (!Array.isArray(given)) return { host: host as AgHostWord<Obj>, refused }; // core refuses what is no list
  const finished = given.map((one: unknown, i) => {
    if (!isJsonObject(one)) return { key: "", outcome: {} }; // core refuses it: no question has this key
    let value: JsonValue | undefined;
    try {
      const outcome: unknown = Reflect.get(one, "outcome");
      value = outcome === undefined || isTooDeep(outcome) ? undefined : toJsonValue(outcome);
    } catch {
      // a function, or something that can't be read
    }
    if (value === undefined) refused.push({ path: ["host", "finished", i, "outcome"], code: "malformed" });
    return { key: textOf(one["key"]), outcome: isJsonObject(value) ? value : { result: value ?? null } };
  });
  return { host: { ...host, finished }, refused };
}
