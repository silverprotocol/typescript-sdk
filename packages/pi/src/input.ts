/**
 * From an AgJSON input to what Pi's `Agent` takes. Nothing here runs Pi, stores anything or keeps
 * state: the app does all of it. What can't be applied is named with its place in the input, and an
 * input that would be applied wrongly throws before anything has changed.
 */
import {
  AgInputRefusedError,
  argumentsReadTheSame,
  askedAgain,
  type AgGranted,
  checkAnswerSet,
  usesGrantModes,
  RESULT_UNKNOWN,
  toJsonValueSafe,
  type AgAnswerCheck,
  type AgConverted,
  type AgGiven,
  type AgHitlAnswer,
  type AgHostWord,
  type AgInputConverter,
  type AgInputLeftOut,
  type AgInputPath,
  type AgInputRefused,
  type AgInputSupport,
  type AgInputToolResult,
  type AgPausedAsk,
  type AgPendingAsk,
  type JsonValue,
  type AgOutcome,
  publicAsk,
} from "@silverprotocol/core";
import { PI_HOST_ASK, PI_HOST_DENIED, PI_HOST_STARTED } from "./host-events.js";
import { checkOf, isApproved, type PiApprovalCheck } from "./same-input.js";
import { isIdOf } from "./wire-id.js";
import { hidesArguments, withNotAllShown, withoutNotAllShown } from "./not-all-shown.js";

/** An event for the next run's normalizer: that a call was refused or may have run.
 * @beta
 */
export type PiInputReport = { type: typeof PI_HOST_DENIED | typeof PI_HOST_STARTED; toolCallId: string };

/** An event for a normalizer of its own that shows clients a question without a run: push all of them, then `flush()`.
 * @beta
 */
export type PiQuestionReport = { type: typeof PI_HOST_ASK; ask: AgPausedAsk; toolName: string };

/** Pi's `ToolCall`, as far as it is used here.
 * @beta
 */
export interface PiToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** One call that waits, as the app saved it when the run paused.
 * @beta
 */
export interface PiParkedCall<Call extends PiToolCall = PiToolCall, Reply = unknown> {
  /** The ask of the `hitl.ask` event, or of the paused turn. */
  ask: AgPausedAsk;
  /** From Pi's `beforeToolCall` hook, unchanged. */
  toolCall: Call;
  /** From the same hook: the reply that has the call. */
  assistantMessage: Reply;
  /** A copy of the hook's `args` at the question, which is what the person decided on. Only from your own store, never from a client. */
  input?: unknown;
  /** The arguments that a person wrote in their place. {@link PiStep.pause} has them. */
  edit?: Record<string, unknown>;
  /** `client`: the client runs this tool, so only a result settles the call. */
  runBy?: "client";
  /** The call had its yes, so it may have run. Save {@link PiStep.pause}, and it is set where it has to be. */
  mayHaveRun?: true;
  /** From {@link PiInputConverter.afterRestart}: only the session shows this call, and nobody can say whether it had a yes. */
  fromSession?: true;
  /** From {@link PiInputConverter.afterRestart}: the conversation has gone on since, so the result belongs further up. */
  older?: true;
  /** What was decided about the call without running it: a no, for example. No answer changes it any more. */
  settled?: PiSettledCall;
  /** From {@link PiInputConverter.askAgain}: the question stays open until it is answered, also when the conversation goes on. */
  askedAgain?: true;
}

/** What your `beforeToolCall` hook knows of a call that it parked.
 * @beta
 */
export interface PiHookCall<Call extends PiToolCall = PiToolCall, Reply = unknown> {
  toolCall: Call;
  assistantMessage: Reply;
  /** The id that you gave its question. */
  askId?: string;
  /** A copy of the hook's `args` when you asked: `structuredClone(args)`. */
  input?: unknown;
  /** You named it with `PI_HOST_CLIENT_CALL`. */
  runBy?: "client";
}

/** A decision about a parked call that is saved with its pause.
 * @beta
 */
export interface PiSettledCall {
  /** What the model gets for the call. */
  result: PiToolResultMessage;
  /** What clients are told about it, beside the result. */
  as?: "denied" | "started";
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Pi's `UserMessage`.
 * @beta
 */
export interface PiUserMessage {
  role: "user";
  content: Content[];
  timestamp: number;
}

/** Pi's `ToolResultMessage`, with the members that this package's normalizer reads.
 * @beta
 */
export interface PiToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: Content[];
  isError: boolean;
  timestamp: number;
  /** This result settled a call of a pause. A placeholder and a tool's own error look alike, so
   *  {@link PiInputConverter.afterRestart} goes by it. Keep it when you store the message. */
  settles?: true;
  /** The `toolCallId` that the call's `hitl.ask` event had, where it isn't Pi's own id: Pi can use one id for two
   *  calls. The normalizer puts the result on that call. No event has this member. */
  resultFor?: string;
}

/** A result as Pi's own events bring it.
 * @beta
 */
export interface PiResultEvent {
  type: "message_start" | "message_end";
  message: PiToolResultMessage;
}

/** What Pi's `runToolCall` gives, as far as it is used here.
 * @beta
 */
export interface PiCallOutcome {
  result: { content: unknown[] };
  isError: boolean;
  durationMs?: number;
}

/**
 * How a paused run goes on, in this order:
 *
 * 1. If your app saves its pauses, save `pause` in place of the old one.
 * 2. Run each of `calls` with Pi's `runToolCall`.
 * 3. Set `agent.state.messages` to `history(agent.state.messages, outcomes)`.
 * 4. Push `earlier(outcomes)` to the next run's normalizer, after `report`.
 * 5. Pass `prompt(outcomes)` to `agent.prompt()`. If it is empty, there is nothing to ask the model.
 *
 * @beta
 */
export interface PiStep<Call extends PiToolCall = PiToolCall, Reply = unknown> {
  /** The pause as it stands now: the approved calls are marked with `mayHaveRun`, and have the arguments that the person
   *  approved; the others have what was decided. Pi's session shows none of this. */
  pause: readonly PiParkedCall<Call, Reply>[];
  /** The calls that a person approved, with the arguments that they approved. `key`: as in {@link PiOpenAsk}. `beforeToolCall`: hand it
   *  to `runToolCall`. If the tool would get other arguments than the person approved, it doesn't run. A call that was saved without
   *  `input` runs without this check. With a hook of your own, call this one last. */
  calls: readonly { key: string; toolCall: Call; assistantMessage: Reply; beforeToolCall: PiApprovalCheck }[];
  /** The messages without the placeholders that stand for the waiting calls. With `outcomes`, a call from before the
   *  newest messages gets its result where the call is: a provider takes it nowhere else. */
  history<Message>(messages: readonly Message[], outcomes?: readonly PiCallOutcome[]): Message[];
  /** The results of the calls from before the newest messages, for the normalizer: no event of Pi will bring them. */
  earlier(outcomes: readonly PiCallOutcome[]): PiResultEvent[];
  /** What goes into `agent.prompt()`: a result for every other waiting call, then the new messages. `outcomes`: one for each
   *  of `calls`, in the same order. */
  prompt(outcomes: readonly PiCallOutcome[]): (PiToolResultMessage | PiUserMessage)[];
}

/** Settings for the `Agent`'s state. The app looks up the model: Pi takes its own object, not a name.
 * @beta
 */
export interface PiSettings {
  model?: string;
  thinkingLevel?: string;
  /** Add these to the options in the `streamFn` that you give the `Agent`: `(m, c, o) => streamSimple(m, c, { ...o, ...stream })`. */
  stream?: { temperature?: number; maxTokens?: number; toolChoice?: "auto" | "none"; thinkingBudgets?: Record<string, number> };
}

/** What the app decides, not the sender.
 * @beta
 */
export interface PiInputSetup {
  /** The text of a question that is asked again, where the one of the first question isn't right any more: the person had
   *  changed the arguments, or there was no question. Without it, the text names the tool, and the changed arguments up to
   *  2,000 characters. An app with tools whose arguments are large, or not for everybody who sees the chat, should
   *  always write it: nobody can approve what they could not read. Before your text, the question says why it
   *  comes again. */
  question?: (toolCall: PiToolCall) => string;
  /** Whether these arguments fit the call's tool, for example with Pi's `validateToolArguments`. Without it, an answer
   *  that edits a call's arguments is refused. `isEdit` says whether what the tool would get is the edit, by the same rule as the
   *  check before the tool: see {@link PiStep.calls}. */
  editFits?: (toolCall: PiToolCall, edited: Record<string, unknown>, isEdit: (args: unknown) => boolean) => boolean;
  /** The models that a sender may choose, by the names that your app gives them. */
  models?: readonly string[];
  /** The thinking levels that a sender may choose. */
  thinkingLevels?: readonly string[];
  /** Whether a sender may set the temperature. */
  temperature?: boolean;
  /** The most output tokens that a sender may ask for. A higher number is left out. */
  maxTokens?: number;
  /** Whether a sender may say that the model calls no tool, or decides itself. Pi has no common word for more. */
  toolChoice?: boolean;
  /** The most tokens that a sender may give the model for thinking, together with a thinking level that you allow. A
   *  higher number is left out. */
  thinkingBudget?: number;
  /** `true` if your normalizer has the option `grantModes`: a person can say yes in more than one way, and `answers()`
   *  gives the chosen one as `granted`. A yes then needs the question as your store has it, in `host.asks`. */
  grantModes?: boolean;
}

/** What stops a run: call each of these on the `Agent`, in this order. `abort` alone leaves a waiting message in Pi's
 *  queue, and it joins the next run. A call that a person approved runs outside of Pi's run: give it a signal of your own.
 * @beta
 */
export type PiStop = readonly ["clearAllQueues", "abort"];

/** From {@link createPiInput}.
 * @beta
 */
export interface PiInputConverter<Call extends PiToolCall = PiToolCall, Reply = unknown> extends AgInputConverter<PiUserMessage, PiSettings, readonly PiParkedCall<Call, Reply>[], PiStep<Call, Reply>, PiStop, readonly PiParkedCall<Call, Reply>[]> {
  /**
   * The pause to save: each of the calls that your hook parked, in that order, with its question or its place in `openCalls`
   * of the paused turn. Leaves out a call that the turn doesn't name: nothing waits for it. `outcome`: that of `turn.done`. Empty for a turn
   * that didn't pause.
   */
  paused(outcome: AgOutcome | JsonValue, calls: readonly PiHookCall<Call, Reply>[]): PiParkedCall<Call, Reply>[];
  /**
   * The pause to go on with after a restart, from the pause that you saved (or an empty list) and the session's messages.
   * Adds the calls that have no result in the session, for example because the server stopped while your
   * `beforeToolCall` hook waited or a tool ran, and leaves out what is over: a call with a result, and a question that
   * the conversation went on without. A call that had its yes stays. It can't see that a parked call had its yes: that
   * is only in the pause.
   */
  afterRestart(saved: readonly PiParkedCall<Call, Reply>[], messages: readonly unknown[]): PiParkedCall<Call, Reply>[];
  answers(pause: readonly PiParkedCall<Call, Reply>[], given: readonly AgGiven[], host: AgHostWord<PiCallOutcome>): Omit<AgConverted<PiStep<Call, Reply>>, "report"> & { report: readonly PiInputReport[] };
  askAgain(pause: readonly PiParkedCall<Call, Reply>[], keys: readonly string[]): Omit<AgConverted<readonly PiParkedCall<Call, Reply>[]>, "report"> & { report: readonly PiQuestionReport[] };
}

/** Files that are text, whatever they are about. The same list as in the other packages. */
const isTextType = (media: string): boolean => /^(?:text\/|application\/(?:json|xml|yaml|x-yaml|toml|javascript|x-ndjson|x-sh|sql)(?:;|$)|[^;]+\+(?:json|xml|yaml)(?:;|$))/.test(media);
/** A file's bytes as text, by the encoding that its type names, else as UTF-8. Undefined where they are none. */
function textOfFile(data: string, media: string): string | undefined {
  try {
    const [, label] = /;\s*charset="?([^\s;"]+)/.exec(media) ?? [];
    return new TextDecoder(label ?? "utf-8", { fatal: true }).decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
  } catch {
    return undefined;
  }
}

const WHY = {
  block: "Pi can't take this kind of content",
  coding: "the file's bytes are no text in the encoding that its type names, or in UTF-8",
  empty: "there is nothing in it",
  data: "only clients get this: Pi shows the model a result's content alone",
  metadata: "Pi has no place for this",
  setting: "not a setting that a sender may choose here",
  grant: "the app decides what a grant means",
  denied: "the call was refused",
} as const;

/** The thinking levels that Pi has a number of tokens for. */
const HAS_BUDGET: ReadonlySet<string> = new Set(["minimal", "low", "medium", "high"]);

const SAY = {
  denied: "The user declined.",
  started: `${RESULT_UNKNOWN} It was not run again. Check before you call the tool again.`,
  repeated: "This call was not run, because its id was not unique. Call the tool again.",
  agreed: "The user agreed.",
} as const;

/** The kinds of a question whose answer is a value. */
const ASKS_FOR_A_VALUE: ReadonlySet<string> = new Set(["text", "form", "choice"]);

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
type Notes = { refused: AgInputRefused[]; notApplied: AgInputLeftOut[] };

/** What settles one call. */
type Settled = { by: "saved"; call: PiSettledCall } | { by: "run"; edited?: Rec } | { by: "outcome"; outcome: PiCallOutcome } | { by: "deny"; text: string } | { by: "result"; content: Content[]; isError: boolean; denied: boolean; started?: true; structuredContent?: JsonValue };

/** Text, and images with their bytes. A link or a file id is never fetched. */
function contentOf(blocks: readonly unknown[], at: AgInputPath, notApplied: AgInputLeftOut[]): Content[] {
  const out: Content[] = [];
  blocks.forEach((block, i) => {
    const b = isRec(block) ? block : {};
    const source = isRec(b["source"]) ? b["source"] : {};
    const { type, data, mediaType } = source;
    if (b["type"] === "text" && typeof b["text"] === "string") out.push({ type: "text", text: b["text"] });
    else if ((b["type"] === "image" || b["type"] === "file") && type === "base64" && typeof data === "string" && typeof mediaType === "string" && mediaType.startsWith("image/")) out.push({ type: "image", data, mimeType: mediaType });
    else if ((b["type"] === "file" || b["type"] === "document") && type === "base64" && typeof data === "string" && typeof mediaType === "string" && isTextType(mediaType.toLowerCase())) {
      const words = textOfFile(data, mediaType.toLowerCase());
      if (words === undefined || words.trim() === "") return void notApplied.push({ path: [...at, i], reason: words === undefined ? WHY.coding : WHY.empty });
      const given = b["type"] === "file" ? b["filename"] : b["title"];
      const line = typeof given === "string" ? given.slice(0, 1_000).replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/[\s\p{Cc}]+/gu, " ").trim() : "";
      const name = [...line].slice(0, 200).join(""); // by whole characters
      out.push({ type: "text", text: name === "" ? words : `File ${name}:\n\n${words}` }); // Pi has no other place for the name
    } else notApplied.push({ path: [...at, i], reason: WHY.block });
  });
  return out;
}

/** The messages that go in. One of another role is refused: a sender could otherwise write a result or an answer of the model. */
function usersOf(messages: unknown, at: AgInputPath, read: Notes): { users: PiUserMessage[]; ids: { id: string }[] } {
  if (messages !== undefined && !Array.isArray(messages)) read.refused.push({ path: at, code: "malformed" });
  const users: PiUserMessage[] = [];
  const ids: { id: string }[] = [];
  list(messages).forEach((message, i) => {
    const path = [...at, i];
    if (!isRec(message) || !Array.isArray(message["content"])) return void read.refused.push({ path, code: "malformed" });
    if (message["role"] !== "user") return void read.refused.push({ path: [...path, "role"], code: "role" });
    for (const k of ["metadata", "messageMetadata"]) if (message[k] !== undefined) read.notApplied.push({ path: [...path, k], reason: WHY.metadata });
    const content = contentOf(message["content"], [...path, "content"], read.notApplied);
    // The run would start without the person's words, and the sender would think that they were read.
    if (content.every((part) => part.type === "text" && part.text.trim() === "")) return void read.refused.push({ path, code: "not-offered" });
    users.push({ role: "user", content, timestamp: Date.now() });
    if (typeof message["id"] === "string") ids.push({ id: message["id"] });
  });
  return { users, ids };
}

const isOutcome = (v: unknown): boolean => isRec(v) && typeof v["isError"] === "boolean" && isRec(v["result"]) && Array.isArray(v["result"]["content"]);

const callsOf = (reply: unknown): Rec[] => (isRec(reply) ? list(reply["content"]) : []).filter((c): c is Rec => isRec(c) && c["type"] === "toolCall");

/** The places of a saved pause that hold no call. */
function unusableIn(pause: unknown): AgInputRefused[] {
  if (!Array.isArray(pause)) return [{ path: ["pause"], code: "malformed" }];
  const isCall = (p: unknown): boolean => isRec(p) && isRec(p["ask"]) && typeof p["ask"]["askId"] === "string" && isRec(p["toolCall"]) && typeof p["toolCall"]["id"] === "string" && typeof p["toolCall"]["name"] === "string";
  return pause.flatMap((p, i) => (isCall(p) ? [] : [{ path: ["pause", i], code: "malformed" as const }]));
}

/** Whether Pi's id names another call of the same reply too. Pi doesn't check ids. */
const isUnclear = ({ toolCall, assistantMessage }: PiParkedCall, pause: readonly PiParkedCall[]): boolean =>
  toolCall.id === "" || callsOf(assistantMessage).filter((c) => c["id"] === toolCall.id).length > 1 || pause.filter((p) => p.toolCall.id === toolCall.id).length > 1;

/** Forms of an `askId` that are made from Pi's id of the call: a later call can have the same one. */
const FORMS = ["", "approve_", "approval_"];
const NEEDS_OWN_ID = "Make a new random askId for every question. One made from the call's id can let an old yes run another call.";
/** Whether a yes to this question is refused, because of how its `askId` was made. Compared whole: a random id can hold the call's. */
const isMadeFromCall = ({ ask, toolCall }: PiParkedCall): boolean => FORMS.some((form) => ask.askId === form + toolCall.id);

/** Somebody decided about this call, so it isn't over just because the conversation went on. */
const hasStory = (p: PiParkedCall): boolean => mayHaveRun(p) || p.settled !== undefined || p.askedAgain === true;

/** Doubt counts as yes: only a missing mark or `false` is none. */
const mayHaveRun = (p: PiParkedCall): boolean => p.mayHaveRun !== undefined && (p.mayHaveRun as boolean) !== false;

/** The keys of a pause's calls, by their place. A key is made of ids only. */
function keysOf(pause: readonly PiParkedCall[]): string[] {
  const keys = pause.map((p) => JSON.stringify([p.ask.askId, wireOf(p)]));
  return keys.map((key, i) => {
    const before = keys.slice(0, i).filter((k) => k === key).length;
    return before === 0 ? key : `${key}~${before + 1}`;
  });
}
const wireOf = ({ ask, toolCall }: PiParkedCall): string => ask.toolCallId ?? toolCall.id;

/** `ask`, and that the call which a yes would let run has arguments that can't be shown, if it does. */
const sayAll = (call: PiParkedCall, ask: AgPausedAsk): AgPausedAsk => withNotAllShown(ask, isNotWhole(call), call.runBy === "client");
/** Whether the call gets more or others than its card shows. */
const isNotWhole = (call: PiParkedCall): boolean => hidesArguments(call.toolCall.arguments) || isOther(call);
/** The same, for a question that went out without modes because of it, whatever the app saved. One that an earlier version sent out can
 *  have had modes, and then its answer names one: a call saved by such a version has no `input`, so that its question stays as it is. */
function asSent(call: PiParkedCall, ask: AgPausedAsk): AgPausedAsk {
  const said = sayAll(call, ask);
  return call.input !== undefined && isNotWhole(call) ? withoutModes(said) : said;
}
const withoutModes = ({ grantModes: _, ...ask }: AgPausedAsk): AgPausedAsk => ask;
/** Whether the hook had other arguments than the card shows. */
function isOther(call: PiParkedCall): boolean {
  const card = call.input === undefined ? undefined : writtenIn(call);
  return card !== undefined && !argumentsReadTheSame(card, call.input);
}

/** The arguments that the model wrote: the saved call can have changed ones, from the app's hook or from a yes. They stand in
 *  the model's reply. Undefined where that doesn't show them, or shows two calls with this id and different arguments. */
function writtenIn({ toolCall, assistantMessage }: PiParkedCall): JsonValue | undefined {
  const [first, ...others] = callsOf(assistantMessage).filter((c) => c["id"] === toolCall.id);
  if (first === undefined || first["argumentsError"] !== undefined || first["arguments"] === undefined) return undefined;
  const written = toJsonValueSafe(first["arguments"]);
  return others.every((c) => JSON.stringify(toJsonValueSafe(c["arguments"])) === JSON.stringify(written)) ? written : undefined;
}

/** See {@link PiStep.calls}. */
function checkFor(call: PiParkedCall, edited: Rec | undefined): PiApprovalCheck {
  if (call.input === undefined) return async () => undefined; // nobody can say what the person was shown
  return checkOf({ input: call.input, edit: edited ?? call.edit, written: writtenIn(call) });
}

/** What the server reads of a call that waits, as in a `tool-call` block. Pi doesn't say from which server a tool comes. */
function toolCallOf(call: PiParkedCall): { name: string; input?: JsonValue } {
  const input = writtenIn(call);
  return { name: call.toolCall.name, ...(input !== undefined ? { input } : {}) };
}

/** Every question of a saved pause that nothing has settled yet, as it may go to clients: read like the one on the stream. */
function openAsksOf(pause: readonly PiParkedCall[]): AgPendingAsk[] {
  const keys = keysOf(pause);
  return pause.flatMap((p, i) =>
    p.settled !== undefined
      ? []
      : [{ ask: asSent(p, publicAsk({ ...p.ask, toolCallId: wireOf(p) })), key: keys[i]!, ...{ toolCall: toolCallOf(p) }, ...(p.runBy === "client" ? { runBy: "client" as const } : {}), ...(isUnclear(p, pause) ? { unclear: true as const } : {}), ...(mayHaveRun(p) ? { mayHaveRun: true as const } : {}) }],
  );
}

/**
 * Creates the converter from AgJSON inputs to the calls of Pi's `Agent`.
 *
 * @beta
 */
export function createPiInput<Call extends PiToolCall = PiToolCall, Reply = unknown>(setup: PiInputSetup = {}): PiInputConverter<Call, Reply> {
  const { question, editFits, models = [], thinkingLevels = [], temperature = false, maxTokens = 0, toolChoice = false, thinkingBudget = 0 } = setup;
  const withModes = usesGrantModes(setup);

  /** What an answer that fits its question does to the call. */
  function byAnswer(call: PiParkedCall, { status, reply, reason, grantModeId }: AgHitlAnswer, path: AgInputPath, notes: Notes): Settled | undefined {
    const refuse = (code: AgInputRefused["code"]): undefined => void notes.refused.push({ path: [...path, "reply"], code });
    const leaveOut = (member: string, why: string): void => void notes.notApplied.push({ path: [...path, member], reason: why });
    if (status !== "resolved") {
      if (reply !== undefined) leaveOut("reply", WHY.denied);
      return { by: "deny", text: status === "declined" && reason !== undefined && reason !== "" ? `The user declined: ${reason}` : SAY.denied };
    }
    if (reason !== undefined) leaveOut("reason", WHY.metadata);
    if (grantModeId !== undefined && !withModes) leaveOut("grantModeId", WHY.grant);
    // The model would take any text for the person's choice.
    if (call.ask.kind === "choice" && call.ask.choices !== undefined && !call.ask.choices.some(({ id }) => id === reply)) return refuse("malformed");
    // A yes alone doesn't say what the person wrote or chose, and the model would read it as the answer.
    // Nor does `null`, which a client can send for an empty field.
    const isBare = reply === undefined || reply === null;
    if (isBare && ASKS_FOR_A_VALUE.has(call.ask.kind)) return refuse("reply-not-applicable");
    if (call.ask.kind !== "approval") return { by: "result", content: [{ type: "text", text: isBare ? SAY.agreed : typeof reply === "string" ? reply : JSON.stringify(reply) }], isError: false, denied: false };
    if (reply === undefined) return { by: "run" };
    // On an approval, a reply is the call's changed arguments. Nothing in Pi asks for another value there.
    if (!isRec(reply)) return refuse("reply-not-applicable");
    const copy = structuredClone(reply);
    let fits = false;
    try {
      const said: unknown = editFits?.(structuredClone(pickCall(call.toolCall)), structuredClone(copy), (args) => isApproved(args, { input: call.input, edit: copy, written: writtenIn(call) }));
      if (said instanceof Promise) said.catch(() => undefined); // no yes, and a failure of it must not end the process
      fits = said === true;
    } catch {
      // Pi's own check throws for arguments that don't fit.
    }
    return fits ? { by: "run", edited: copy } : refuse("edit-not-applicable");
  }

  /** The result of a tool that the client ran. */
  function byResult(result: AgInputToolResult, path: AgInputPath, notes: Notes): Settled | undefined {
    if (result.outcome === "input_required" || result.willContinue === true) return void notes.refused.push({ path, code: "malformed" }); // Pi takes one result, the last
    const { outcome, errorText, structuredContent } = result;
    const isError = outcome === undefined ? result.isError === true : outcome !== "ok";
    const content = contentOf(result.content, [...path, "content"], notes.notApplied);
    if (errorText !== undefined && content.length === 0) content.push({ type: "text", text: errorText });
    else if (errorText !== undefined) notes.notApplied.push({ path: [...path, "errorText"], reason: WHY.metadata });
    // Pi never shows the model a result's data. Without a text beside it, the model would get an empty result.
    if (structuredContent !== undefined && content.length === 0) content.push({ type: "text", text: JSON.stringify(structuredContent) });
    else if (structuredContent !== undefined) notes.notApplied.push({ path: [...path, "structuredContent"], reason: WHY.data });
    for (const k of ["uiData", "sideData", "errorCode", "providerMetadata", "toolMetadata", "dynamic", "pendingInput", "scheduling", "annotations", "_meta"] as const) if (result[k] !== undefined) notes.notApplied.push({ path: [...path, k], reason: WHY.metadata });
    return { by: "result", content, isError, denied: outcome === "denied", ...(structuredContent !== undefined ? { structuredContent } : {}) };
  }

  function readAll(pause: readonly PiParkedCall[], given: readonly AgGiven[], host: AgHostWord<PiCallOutcome>): Notes & { settled: (Settled | undefined)[]; users: PiUserMessage[]; keys: string[]; missing: readonly AgPendingAsk[]; granted: readonly AgGranted[] } {
    const open = openAsksOf(pause);
    // A question that went out without modes has none here either, also where the app hands over its own copy of it.
    const byId = new Map(pause.map((one) => [one.ask.askId, one]));
    const word = isRec(host) && Array.isArray(host["asks"]) ? { ...host, asks: (host.asks as readonly AgPausedAsk[]).map((ask) => {
      const one = isRec(ask) ? byId.get(ask.askId) : undefined;
      return one === undefined ? ask : asSent(one, ask);
    }) } : host;
    const set = checkAnswerSet(open, given, word, withModes ? { toolOf: ({ key }) => ({ name: pause[keysOf(pause).indexOf(key)]!.toolCall.name }) } : undefined);
    const notes: Notes = { refused: [...set.refused], notApplied: [...set.notApplied] };
    // Core names a member that nobody knows. This one says that the person changed the arguments: as a plain yes, the call would run with the old ones.
    for (const { path } of set.notApplied) if (path.at(-1) === "editedInput") notes.refused.push({ path, code: "malformed" });
    list(isRec(host) ? host["finished"] : undefined).forEach((one, i) => {
      const outcome = isRec(one) ? one["outcome"] : undefined;
      if (!isOutcome(outcome)) notes.refused.push({ path: ["host", "finished", i], code: "malformed" });
    });
    const keys = keysOf(pause);
    const settled = keys.map((key, i): Settled | undefined => {
      const saved = pause[i]!.settled;
      if (saved !== undefined) return { by: "saved", call: saved };
      const by = set.settled.get(key);
      switch (by?.by) {
        case "answer":
          if (by.answer.status === "resolved" && isMadeFromCall(pause[i]!)) return void notes.refused.push({ path: [...by.path, "askId"], code: "not-open", reason: NEEDS_OWN_ID });
          return byAnswer(pause[i]!, by.answer, by.path, notes);
        case "result": return byResult(by.result, by.path, notes);
        case "finished": return { by: "outcome", outcome: by.outcome };
        case "started": return { by: "result", content: [{ type: "text", text: SAY.started }], isError: true, denied: false, started: true };
        case "denied": return { by: "deny", text: SAY.denied };
        case "unclear": return { by: "deny", text: SAY.repeated };
        default: return undefined;
      }
    });
    const users = list(given).flatMap((input, n) => usersOf(isRec(input) ? input["messages"] : undefined, [n, "messages"], notes).users);
    return { ...notes, settled, users, keys, missing: set.missing, granted: set.granted };
  }

  const support: AgInputSupport = {
    kinds: ["start", "send", "stop", "interject"],
    members: ["messages", "answers", "results", "run"],
    settings: [...(models.length > 0 ? ["model"] : []), ...(thinkingLevels.length > 0 ? ["reasoning"] : []), ...(temperature ? ["temperature"] : []), ...(maxTokens > 0 ? ["maxTokens"] : []), ...(toolChoice ? ["toolChoice"] : [])],
    ...{ contentTypes: ["text", "image", "file", "document"] },
    editedInput: editFits !== undefined,
    messageBesideAnswers: true,
    messageEndsAsk: true, // a new run: the model reads Pi's placeholder as the call's error
    takesBackMessage: true, // the app empties the queue and adds the others again, see the README
    tellsRunning: true,
    tellsRead: true, // the user message on Pi's stream, right before the request that has it
    messageIds: false,
  };

  return {
    support,

    messages(messages) {
      const notes: Notes = { refused: [], notApplied: [] };
      const { users, ids } = usersOf(messages, ["messages"], notes);
      if (notes.refused.length > 0) throw new AgInputRefusedError(notes.refused);
      return { native: users, notApplied: notes.notApplied, report: [], ids };
    },

    settings(run) {
      const native: PiSettings = {};
      const notApplied: AgInputLeftOut[] = [];
      for (const [name, value] of Object.entries<unknown>(isRec(run) ? run : {})) {
        if (value === undefined) continue;
        const level = name !== "reasoning" || !isRec(value) ? undefined : value["mode"] === "disabled" ? "off" : value["effort"];
        if (name === "model" && typeof value === "string" && models.includes(value)) native.model = value;
        else if (name === "temperature" && temperature && typeof value === "number" && value >= 0) native.stream = { ...native.stream, temperature: value };
        else if (name === "maxTokens" && typeof value === "number" && Number.isInteger(value) && value > 0 && value <= maxTokens) native.stream = { ...native.stream, maxTokens: value };
        else if (name === "toolChoice" && toolChoice && (value === "auto" || value === "none")) native.stream = { ...native.stream, toolChoice: value };
        else if (typeof level === "string" && thinkingLevels.includes(level)) {
          native.thinkingLevel = level;
          const budget = isRec(value) ? value["budgetTokens"] : undefined;
          if (budget === undefined) continue;
          if (HAS_BUDGET.has(level) && typeof budget === "number" && Number.isInteger(budget) && budget > 0 && budget <= thinkingBudget) native.stream = { ...native.stream, thinkingBudgets: { [level]: budget } };
          else notApplied.push({ path: ["run", name, "budgetTokens"], reason: WHY.setting });
        } else notApplied.push({ path: ["run", name], reason: WHY.setting });
      }
      return { native, notApplied, report: [] };
    },

    openAsks(pause) {
      const open = openAsksOf(pause);
      const keys = keysOf(pause);
      const at = pause.findIndex((p, i) => isMadeFromCall(p) && open.some((one) => one.key === keys[i] && one.unclear !== true && one.mayHaveRun !== true && one.runBy !== "client"));
      // The app's mistake, not the sender's. `check` still gives the keys, to say no to the question.
      if (at !== -1) throw new TypeError(`Question ${at} of this pause can't be shown. ${NEEDS_OWN_ID}`);
      return open;
    },

    paused(outcome, calls) {
      if (!isRec(outcome) || outcome["type"] !== "paused") return [];
      const { asks, openCalls = [] } = outcome as Extract<AgOutcome, { type: "paused" }>;
      const free = new Set<string>([...openCalls.map(({ toolCallId }) => toolCallId), ...asks.flatMap(({ askId, toolCallId }) => (toolCallId === undefined || calls.some((one) => one.askId === askId) ? [] : [toolCallId]))]);
      // The newest first: an id can come again in a run, and only a call of its last reply can wait.
      return [...calls].reverse().flatMap(({ toolCall, assistantMessage, askId, input, runBy }): PiParkedCall<Call, Reply>[] => {
        const call = { toolCall, assistantMessage, ...(input !== undefined ? { input } : {}), ...(runBy === "client" ? { runBy } : {}) };
        const own = askId === undefined ? undefined : asks.find((ask) => ask.askId === askId);
        if (own !== undefined) return [{ ask: own, ...call }];
        const toolCallId = runBy === "client" ? (free.has(toolCall.id) ? toolCall.id : [...free].find((wire) => isIdOf(wire, toolCall.id))) : undefined;
        if (toolCallId === undefined) return [];
        free.delete(toolCallId);
        // No client has seen a question where the turn lists the call. Its id is only for this server.
        return [{ ask: asks.find((ask) => ask.toolCallId === toolCallId) ?? { askId: crypto.randomUUID(), kind: "approval", toolCallId }, ...call }];
      }).reverse();
    },

    afterRestart(saved, messages) {
      const unusable = unusableIn(saved);
      if (unusable.length > 0) throw new AgInputRefusedError(unusable);
      return pauseIn(messages, saved);
    },

    check(pause, given, host): AgAnswerCheck {
      const unusable = unusableIn(pause);
      if (unusable.length > 0) return { missing: [], refused: unusable, notApplied: [] };
      const { missing, refused, notApplied } = readAll(pause, given, host as AgHostWord<PiCallOutcome>);
      return { missing, refused, notApplied };
    },

    answers(pause, given, host) {
      const unusable = unusableIn(pause);
      if (unusable.length > 0) throw new AgInputRefusedError(unusable);
      const read = readAll(pause, given, host);
      if (read.refused.length > 0) throw new AgInputRefusedError(read.refused);
      if (read.missing.length > 0) throw new AgInputRefusedError([{ path: [], code: "incomplete" }], read.missing);
      const settled = pause.map((call, i) => ({ call, key: read.keys[i]!, how: read.settled[i]! }));
      const isDenied = (how: Settled): boolean => how.by === "deny" || (how.by === "result" && how.denied) || (how.by === "saved" && how.call.as === "denied");
      const isStarted = (how: Settled): boolean => (how.by === "result" && how.started === true) || (how.by === "saved" && how.call.as === "started");
      // Two calls can have one id, and that id is all that a report names: the first result with it takes the report. So one
      // goes only if it is true of that call. Else a call that ran could read as refused. The results of older calls go first.
      const inOrder = [true, false].flatMap((older) => settled.filter(({ call }) => (call.older === true) === older));
      const isTrueOfFirst = (is: (how: Settled) => boolean, id: string): boolean => is(inOrder.find(({ call }) => call.toolCall.id === id)!.how);
      const report = settled.flatMap(({ call: { toolCall }, how }): PiInputReport[] => [
        ...(isDenied(how) && isTrueOfFirst(isDenied, toolCall.id) ? [{ type: PI_HOST_DENIED as typeof PI_HOST_DENIED, toolCallId: toolCall.id }] : []),
        ...(isStarted(how) && isTrueOfFirst(isStarted, toolCall.id) ? [{ type: PI_HOST_STARTED as typeof PI_HOST_STARTED, toolCallId: toolCall.id }] : []),
      ]);
      const toRun = settled.filter(({ how }) => how.by === "run");
      const approved = ({ call: { toolCall }, how }: (typeof settled)[number]) => (how.by === "run" && how.edited !== undefined ? { ...toolCall, arguments: how.edited } : toolCall);
      const timestamp = Date.now();
      /** A result for each call of the pause. */
      const resultsWith = (outcomes: readonly PiCallOutcome[]): PiToolResultMessage[] => {
        if (outcomes.length !== toRun.length) throw new RangeError("There must be one outcome for each call that was to run.");
        const odd = outcomes.findIndex((one) => !isOutcome(one));
        if (odd !== -1) throw new TypeError(`Outcome ${odd} is not what runToolCall gives: { result: { content: [] }, isError }.`);
        const next = outcomes[Symbol.iterator]();
        return settled.map((one) => resultOfCall(one, () => next.next().value as PiCallOutcome));
      };
      const resultOfCall = ({ call: { ask, toolCall, fromSession }, how }: (typeof settled)[number], outcomeOf: () => PiCallOutcome): PiToolResultMessage => {
          if (how.by === "saved") return how.call.result;
          const head = { role: "toolResult" as const, toolCallId: toolCall.id, toolName: toolCall.name, timestamp, settles: true as const, ...(fromSession !== true && ask.toolCallId !== undefined && ask.toolCallId !== toolCall.id ? { resultFor: ask.toolCallId } : {}) };
          if (how.by === "deny") return { ...head, content: [{ type: "text", text: how.text }], isError: true };
          if (how.by === "result") return { ...head, content: how.content, isError: how.isError, ...(how.structuredContent !== undefined ? { structuredContent: how.structuredContent } : {}) };
          const { result, isError, durationMs } = how.by === "outcome" ? how.outcome : outcomeOf();
          return { ...head, ...resultOf(result), isError: isError !== false, ...(durationMs !== undefined ? { durationMs } : {}) };
      };
      return {
        native: {
          pause: settled.map((one) => {
            if (one.how.by === "run") return { ...one.call, toolCall: approved(one), ...(one.how.edited !== undefined ? { edit: one.how.edited } : {}), mayHaveRun: true as const };
            const { mayHaveRun: _, ...call } = one.call;
            const result = resultOfCall(one, () => { throw new Error("only a call that runs has an outcome to come"); });
            return { ...call, settled: { result, ...(isDenied(one.how) ? { as: "denied" as const } : isStarted(one.how) ? { as: "started" as const } : {}) } };
          }),
          calls: toRun.map((one) => ({ key: one.key, toolCall: approved(one), assistantMessage: one.call.assistantMessage, beforeToolCall: checkFor(one.call, one.how.by === "run" ? one.how.edited : undefined) })),
          history: (messages, outcomes) => settleIn(messages, pause, outcomes === undefined ? undefined : resultsWith(outcomes)),
          earlier: (outcomes) => resultsWith(outcomes).flatMap((message, i) => (pause[i]!.older === true ? [{ type: "message_start" as const, message }, { type: "message_end" as const, message }] : [])),
          prompt: (outcomes) => [...resultsWith(outcomes).filter((_, i) => pause[i]!.older !== true), ...read.users],
        },
        notApplied: read.notApplied,
        report,
        ...(withModes ? { granted: read.granted } : {}),
      };
    },

    askAgain(pause, keys) {
      const unusable = unusableIn(pause);
      if (unusable.length > 0) throw new AgInputRefusedError(unusable);
      const all = keysOf(pause);
      const of = (key: string): PiParkedCall<Call, Reply> => pause[all.indexOf(key)]!;
      const open = openAsksOf(pause).map((one) => {
        // Without the sentence on what can't be shown: it is added at the end again, if it is still true.
        const { message: _, ...ask } = one.ask;
        const message = one.mayHaveRun === true ? questionFor(of(one.key), question) : withoutNotAllShown(one.ask.message);
        return { ...one, ask: publicAsk({ ...ask, ...(message !== undefined ? { message } : {}) }) };
      });
      const asks = askedAgain(open, keys, ({ key }) => of(key).mayHaveRun === true && of(key).fromSession !== true, ({ key }) => of(key).toolCall.name);
      const said = new Map([...asks].map(([key, ask]) => [key, isNotWhole(of(key)) ? withoutModes(sayAll(of(key), ask)) : ask]));
      const native = pause.map((call, i): PiParkedCall<Call, Reply> => {
        const ask = said.get(all[i]!);
        if (ask === undefined) return call;
        if (ask.askId === call.ask.askId) return { ...call, ask }; // the same question, as it is shown once more
        const { mayHaveRun: _, fromSession: __, ...rest } = call;
        return { ...rest, ask, askedAgain: true };
      });
      return { native, notApplied: [], report: [...said].map(([key, ask]) => ({ type: PI_HOST_ASK, ask, toolName: of(key).toolCall.name })) }; // it says nothing of the earlier question
    },

    stop: () => ({ native: ["clearAllQueues", "abort"], notApplied: [], report: [] }),
  };
}

/** The card shows the arguments that the model wrote, so the text names those that will run if they are others. */
function questionFor(call: PiParkedCall, question: PiInputSetup["question"]): string | undefined {
  const { ask, toolCall, assistantMessage } = call;
  const written = callsOf(assistantMessage).find((c) => c["id"] === toolCall.id)?.["arguments"];
  const isEdited = written !== undefined && JSON.stringify(written) !== JSON.stringify(toolCall.arguments);
  const before = withoutNotAllShown(ask.message);
  if (!isEdited && before !== undefined) return before;
  const own: unknown = question?.(structuredClone(pickCall(toolCall)));
  if (typeof own === "string") return own;
  if (own instanceof Promise) own.catch(() => undefined);
  // Not our own text in its place: the app writes one because the arguments are not for everybody.
  if (own !== undefined) throw new TypeError("The function `question` has to return a text at once.");
  if (!isEdited) return undefined; // core asks in its own words, with the name of the tool
  const all = JSON.stringify(toolCall.arguments);
  // Never a silent cut: the person has to know that there is more than they can read here.
  return all.length <= MOST_SHOWN ? `Run ${toolCall.name} with ${all}?` : `Run ${toolCall.name} with changed arguments? They are too long to show in full, and begin with: ${all.slice(0, MOST_SHOWN).replace(/[\ud800-\udbff]$/, "")}`;
}
/** The most characters of a call's arguments in a question. */
const MOST_SHOWN = 2_000;

/** The members of a tool's result that Pi's message has. A tool can hand on an object with others, `toolCallId` too. */
function resultOf(result: PiCallOutcome["result"]): { content: Content[] } {
  const known = ["details", "structuredContent", "usage", "nestedCalls"].filter((k) => Object.hasOwn(result, k));
  return { ...Object.fromEntries(known.map((k) => [k, (result as unknown as Rec)[k]])), content: result.content as Content[] };
}

const pickCall = ({ type, id, name, arguments: args }: PiToolCall): PiToolCall => ({ type, id, name, arguments: args });

/** A reply of the model in a session, and what stands behind it up to the next reply. */
interface Reply {
  at: number;
  message: Rec;
  calls: PiToolCall[];
  results: { at: number; id: string; isOver: boolean }[];
  /** The conversation went on: a result can't be added at its end any more. */
  goneOn: boolean;
}

function repliesOf(messages: readonly unknown[]): Reply[] {
  const replies: Reply[] = [];
  messages.forEach((m, at) => {
    const role = isRec(m) ? m["role"] : undefined;
    const last = replies.at(-1);
    if (role === "toolResult" && last !== undefined) {
      const { toolCallId, isError, settles } = m as Rec;
      return void last.results.push({ at, id: String(toolCallId), isOver: isError !== true || settles === true }); // a placeholder is an error
    }
    if (last !== undefined) last.goneOn = true;
    if (role === "assistant") replies.push({ at, message: m as Rec, calls: callsOf(m).filter((c) => typeof c["id"] === "string" && typeof c["name"] === "string") as unknown as PiToolCall[], results: [], goneOn: false });
  });
  return replies;
}

/** The reply that has a saved call: the newest with its id. Ids can repeat, so the reply's time decides if both have one. */
function replyOf({ toolCall, assistantMessage }: PiParkedCall, replies: readonly Reply[]): Reply | undefined {
  const time = isRec(assistantMessage) ? assistantMessage["timestamp"] : undefined;
  const isIt = ({ message, calls }: Reply): boolean => calls.some(({ id }) => id === toolCall.id) && (typeof time !== "number" || typeof message["timestamp"] !== "number" || time === message["timestamp"]);
  return replies.filter(isIt).at(-1);
}

const withId = (list: readonly { id: string }[], id: string): number => list.filter((one) => one.id === id).length;

/** What a session's messages say about a saved pause. Pi writes the results of one reply only when all its calls are done. */
function pauseIn<Call extends PiToolCall, Reply_>(messages: readonly unknown[], saved: readonly PiParkedCall<Call, Reply_>[]): PiParkedCall<Call, Reply_>[] {
  const replies = repliesOf(messages);
  const kept = new Map<Reply | undefined, PiParkedCall<Call, Reply_>[]>([[undefined, []]]);
  for (const { older: _, ...one } of saved) {
    const reply = replyOf(one, replies);
    const same = kept.get(reply) ?? [];
    kept.set(reply, same);
    if (reply === undefined) {
      // The session doesn't have the reply. If it holds a newer one, a question from then is over.
      if (hasStory(one) || !replies.some(({ message }) => isLater(message, one.assistantMessage))) same.push(one);
      continue;
    }
    const { id } = one.toolCall;
    const left = withId(reply.calls, id) - withId(reply.results.filter(({ isOver }) => isOver), id) - same.filter((p) => p.toolCall.id === id).length;
    if (left > 0 && (hasStory(one) || !reply.goneOn)) same.push(reply.goneOn ? { ...one, older: true } : one);
  }
  const cut = replies.flatMap((reply) => {
    const { message, calls, results, goneOn } = reply;
    // Pi runs no call of a reply that failed or was stopped.
    if (message["stopReason"] === "error" || message["stopReason"] === "aborted") return [];
    return [...new Set(calls.map(({ id }) => id))].flatMap((id) => {
      const same = calls.filter((c) => c.id === id);
      const n = same.length - Math.max(withId(results, id), (kept.get(reply) ?? []).filter((p) => p.toolCall.id === id).length);
      return (n > 0 ? same.slice(-n) : []).map((toolCall): PiParkedCall<Call, Reply_> => ({
        ask: { askId: `session:${String(message["timestamp"] ?? "")}:${id}`, kind: "approval", toolCallId: id },
        toolCall: toolCall as Call, assistantMessage: message as Reply_, mayHaveRun: true, fromSession: true, ...(goneOn ? { older: true } : {}),
      }));
    });
  });
  return [...[...kept.values()].flat(), ...cut];
}

const isLater = (one: unknown, than: unknown): boolean => {
  const [a, b] = [one, than].map((m) => (isRec(m) ? m["timestamp"] : undefined));
  return typeof a === "number" && typeof b === "number" ? a > b : true;
};

/**
 * Drops the results that Pi wrote for the waiting calls, and puts the results of older calls where the calls are. An id
 * can repeat in a reply, so only as many go as there are results too many, and of those with one id, the first errors:
 * a placeholder is always one.
 */
function settleIn<Message>(messages: readonly Message[], pause: readonly PiParkedCall[], results: readonly PiToolResultMessage[] | undefined): Message[] {
  const replies = repliesOf(messages);
  const drop = new Set<number>();
  const add = new Map<number, PiToolResultMessage[]>();
  const waiting = new Map<Reply, Map<string, number>>();
  pause.forEach((one, i) => {
    const reply = replyOf(one, replies);
    if (reply === undefined || (one.older === true && results === undefined)) return;
    const { id } = one.toolCall;
    const ids = waiting.get(reply) ?? new Map<string, number>();
    waiting.set(reply, ids.set(id, (ids.get(id) ?? 0) + 1));
    if (one.older !== true) return;
    // Right behind the call's other results, before anything else that followed.
    let end = reply.at;
    while (reply.results.some(({ at }) => at === end + 1)) end++;
    add.set(end, [...(add.get(end) ?? []), results![i]!]);
  });
  for (const [{ calls, results: has }, ids] of waiting) {
    for (const [id, n] of ids) {
      const tooMany = n - (withId(calls, id) - withId(has, id));
      has.filter((r) => r.id === id && !r.isOver).slice(0, Math.max(0, tooMany)).forEach(({ at }) => drop.add(at));
    }
  }
  return messages.flatMap((m, i) => [...(drop.has(i) ? [] : [m]), ...((add.get(i) ?? []) as Message[])]);
}
