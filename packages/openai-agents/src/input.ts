/**
 * From an AgJSON input to what the Agents SDK's own calls take. Nothing here starts a run or stores
 * anything: the app does both. What can't be applied is named with its place in the input, and a set
 * of answers goes into the SDK's saved run whole or not at all.
 */
import {
  type AgAnswerCheck,
  type AgConverted,
  type AgGiven,
  type AgHostWord,
  type AgInputConverter,
  type AgInputLeftOut,
  type AgInputPath,
  type AgInputRefused,
  AgInputRefusedError,
  type AgInputSupport,
  type AgInputToolResult,
  AgMessage,
  askedAgain,
  type AgPausedAsk,
  type AgPendingAsk,
  type AgRunConfig,
  type AgSettledBy,
  type AgSource,
  checkAnswerSet,
  HOST_ASK,
  HOST_DENIED,
  JsonValue,
  usesGrantModes,
} from "@silverprotocol/core";
import { bring, type Brought, canBring, hasNo, hasYes, keepsItsYes, kindOf, messageOfNo, toolNameOf, toolOfRequest } from "./input-tools.js";
import { asReason, asResult, askIdIn, isRefusal, markFor, PLAIN_NO, UNKNOWN_RESULT_TEXT } from "./server-words.js";
import { warningsOn, warningText, withWarning } from "./warnings.js";

export { UNKNOWN_RESULT_TEXT };

/** A user message as `run()` and `state.addInput()` take it.
 * @beta
 */
export interface OpenaiUserMessage {
  role: "user";
  content: (
    | { type: "input_text"; text: string }
    | { type: "input_image"; image: string | { id: string } }
    | { type: "input_file"; file: { id: string } | { url: string } | string; filename?: string }
  )[];
}

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** @beta */
export type OpenaiReasoningEffort = (typeof EFFORTS)[number];

/** Settings as a `Runner` takes them: `new Runner(native)`.
 * @beta
 */
export interface OpenaiRunSettings {
  model?: string;
  modelSettings?: {
    temperature?: number;
    topP?: number;
    maxTokens?: number;
    toolChoice?: string;
    reasoning?: { effort: OpenaiReasoningEffort };
  };
}

/** What the app decides, not the sender.
 * @beta
 */
export interface OpenaiInputSetup {
  /**
   * Whether this sender may use this link or file id. OpenAI's servers fetch a link, and a file id can
   * name another person's file in your account. Without it, both are left out.
   */
  allowSource?: (source: Exclude<AgSource, { type: "base64" }>) => boolean;
  /**
   * `true` if the normalizer has the option `grantModes`. Then give `answers()` the paused turn's `asks`, from your store and
   * never from the client, as `host.asks`: a yes without its stored question is refused. The chosen modes come back in
   * `granted`.
   */
  grantModes?: boolean;
}

/** An input for `answers()`: give the client's input whole.
 * @beta
 */
export interface OpenaiGiven extends AgGiven {
  /** The input whose run paused, by the client's word. One with answers or results and without it is refused. */
  forInputId?: string;
}

/** What the app itself says about a pause of this SDK.
 * @beta
 */
export interface OpenaiHostWord extends AgHostWord {
  /**
   * The ids of the inputs whose run paused, those of its turn. Save them with the state: the SDK's own text has no place
   * for them. An answer or a client's result counts only if its input names one of them in `forInputId`; any other is
   * refused as `not-open`. Without them nobody can tell for which pause a yes was meant, so a yes is refused the same way,
   * and a no still counts.
   */
  inputIds?: readonly string[];
}

/** The SDK's `RunState`, as far as it is used here.
 * @beta
 */
export interface OpenaiPause {
  getInterruptions(): readonly { readonly rawItem: unknown }[];
  // `never`: only what `getInterruptions()` gave goes back, whatever the SDK's own type of it is.
  approve(item: never): void;
  reject(item: never, options?: { message?: string }): void;
  addInput(input: OpenaiUserMessage[]): void;
}

/** How to stop a run: call `abort()` on the `AbortController` whose `signal` you gave to `run()`, then
 *  push `push` to the run's normalizer. While a question waits, no run is active: delete the saved state.
 * @beta
 */
export interface OpenaiStop {
  abort: true;
  push: { type: "__host_cancelled__" };
}

const SUPPORT: AgInputSupport = Object.freeze({
  kinds: Object.freeze(["start", "send", "interject", "stop"]),
  members: Object.freeze(["messages", "answers", "results", "run"]),
  settings: Object.freeze(["model", "temperature", "topP", "maxTokens", "toolChoice", "reasoning"]),
  editedInput: true, // for a tool made with `editable()`
  messageBesideAnswers: true,
  messageEndsAsk: false,
  takesBackMessage: false,
  tellsRunning: false,
  tellsRead: false,
  messageIds: false,
});

const base64Url = (source: Extract<AgSource, { type: "base64" }>): string => `data:${source.mediaType};base64,${source.data}`;

const member = (from: unknown, key: string): unknown => (typeof from === "object" && from !== null ? Reflect.get(from, key) : undefined);

/** The app's own check. One that throws, or gives a promise, is no yes. A promise that fails later would end
 *  the program if nobody listened. */
const fits = (check: (input: unknown) => unknown, input: unknown): boolean => {
  try {
    const answer: unknown = check(input);
    if (typeof answer === "object" && answer !== null) Promise.resolve(answer).catch(() => {});
    return answer === true;
  } catch {
    return false;
  }
};

/** The user's messages, with what was refused and left out. Only what a person wrote or attached goes
 *  in: never an id, a role or metadata of the sender's. */
function readMessages(messages: unknown, setup: OpenaiInputSetup, at: AgInputPath): { native: OpenaiUserMessage[]; refused: AgInputRefused[]; notApplied: AgInputLeftOut[] } {
  const native: OpenaiUserMessage[] = [];
  const refused: AgInputRefused[] = [];
  const notApplied: AgInputLeftOut[] = [];
  if (messages !== undefined && !Array.isArray(messages)) refused.push({ path: at, code: "malformed" });
  (Array.isArray(messages) ? messages : []).forEach((raw: unknown, i) => {
    const role = member(raw, "role");
    if (typeof role === "string" && role !== "user") return void refused.push({ path: [...at, i, "role"], code: "role" });
    const parsed = AgMessage.safeParse(raw);
    if (!parsed.success) return void refused.push({ path: [...at, i], code: "malformed" });
    const message = parsed.data;
    const content: OpenaiUserMessage["content"] = [];
    message.content.forEach((block, j) => {
      const leaveOut = (reason: string): void => void notApplied.push({ path: [...at, i, "content", j], reason });
      if (block.type === "text") {
        content.push({ type: "input_text", text: block.text });
        return;
      }
      if (block.type !== "image" && block.type !== "file" && block.type !== "document") return leaveOut("A user's message can't have this kind of block.");
      const { source } = block;
      if (source.type !== "base64" && !fits((one) => setup.allowSource?.(one as typeof source), source)) return leaveOut("The app does not allow this link or file id.");
      const media = source.mediaType ?? "";
      if (/^(audio|video)\//.test(media)) return leaveOut("Sound and film are not handed on.");
      if (block.type === "image" || media.startsWith("image/")) {
        content.push({ type: "input_image", image: source.type === "base64" ? base64Url(source) : source.type === "url" ? source.url : { id: source.fileId } });
        return;
      }
      const name = block.type === "document" ? block.title : block.type === "file" ? block.filename : undefined;
      const filename = name !== undefined && name !== "" ? { filename: name } : {};
      content.push({ type: "input_file", file: source.type === "base64" ? base64Url(source) : source.type === "url" ? { url: source.url } : { id: source.fileId }, ...filename });
    });
    if (content.length > 0) native.push({ role: "user", content });
  });
  return { native, refused, notApplied };
}

/** The id of a request. A run that was saved and restored has the id of a hosted MCP request only in `providerData`. */
function requestId(rawItem: unknown): string {
  const id = member(rawItem, "callId") ?? member(rawItem, "id") ?? member(member(rawItem, "providerData"), "id");
  return typeof id === "string" ? id : "";
}

type Request = { item: { readonly rawItem: unknown }; toolCallId: string; type: unknown; arguments: string; open: AgPendingAsk };

/** What a question says that is asked again: core's words. The SDK's state keeps only its id, so they are made anew. */
function wordsAgain(toolName: string | undefined): string {
  const mock: AgPendingAsk = { key: "k", ask: { askId: "k", kind: "approval" }, mayHaveRun: true };
  return askedAgain([mock], ["k"], () => true, () => toolName).get("k")?.message ?? "";
}

/** The requests that the SDK lists and that nobody has refused, under the ids that this package uses. */
function readRequests(pause: Pick<OpenaiPause, "getInterruptions">): Request[] {
  const keys = new Set<string>();
  return pause.getInterruptions().flatMap((item): Request[] => {
    // The SDK lists a request also after its no. A no stays a no, unless it only keeps a new question.
    const newAskId = askIdIn(hasNo(pause, item) ? messageOfNo(pause, item) : undefined);
    if (hasNo(pause, item) && newAskId === undefined) return [];
    const toolCallId = requestId(item.rawItem);
    // A key is made of the id, never of the place in the list: the app uses it again after a restart.
    let key = newAskId ?? toolCallId;
    for (let n = 2; keys.has(key); n++) key = `${newAskId ?? toolCallId}#${n}`;
    keys.add(key);
    const args = member(item.rawItem, "arguments");
    const ask: AgPausedAsk = { askId: newAskId ?? `approval_${toolCallId}`, kind: "approval", toolCallId, ...withWarning(newAskId !== undefined ? wordsAgain(toolNameOf(item)) : undefined, warningText(warningsOn(item.rawItem))) };
    return [{
      item,
      toolCallId,
      type: member(item.rawItem, "type"),
      arguments: typeof args === "string" ? args : "",
      open: { ask, key, ...(kindOf(item)?.of === "client" ? { runBy: "client" as const } : {}), ...(hasYes(pause, item) ? { mayHaveRun: true as const } : {}) },
    }];
  });
}

/** A client's result as the model reads it. The SDK's own result is a text, and has no flag for a failure. */
function clientResult(result: AgInputToolResult, path: AgInputPath, notApplied: AgInputLeftOut[]): string {
  const leaveOut = (at: AgInputPath, reason: string): void => void notApplied.push({ path: [...path, ...at], reason });
  const texts = result.content.flatMap((block, i) => {
    if (block.type === "text") return [block.text];
    leaveOut(["content", i], "Only a text of a client's result goes to the model.");
    return [];
  });
  for (const name of ["uiData", "sideData", "_meta", "providerMetadata", "toolMetadata", "annotations"] as const) {
    if (result[name] !== undefined) leaveOut([name], "It is not for the model. The app keeps it.");
  }
  const text = texts.join("\n");
  if (text !== "") {
    if (result.structuredContent !== undefined) leaveOut(["structuredContent"], "The model reads the text of the result.");
    return text;
  }
  return result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : (result.errorText ?? "");
}

/** A result that the app has saved, as the SDK would have given it to the model. */
const savedResult = (outcome: unknown): string => (typeof outcome === "string" ? outcome : (JSON.stringify(outcome) ?? ""));

/** Where a request was settled. */
function placeOf(request: Request, how: AgSettledBy | undefined, host: AgHostWord): AgInputPath {
  if (how?.by === "answer" || how?.by === "result") return how.path;
  if (how?.by === "started") return ["host", "started", host.started.indexOf(request.open.key)];
  if (how?.by === "denied") return ["host", "deny", (host.deny ?? []).indexOf(request.open.key)];
  if (how?.by === "finished") return ["host", "finished", (host.finished ?? []).findIndex(({ key }) => key === request.open.key)];
  return [];
}

const NO_INPUT_IDS = "Save the ids of the inputs whose run paused with its state, and give them in host.inputIds. Without them nobody can tell for which pause a yes was meant.";

/** The ids that the app saved with the pause, or nothing if it saved none. */
function savedInputIds(host: OpenaiHostWord): readonly string[] | undefined {
  const ids: unknown = member(host, "inputIds");
  const read = Array.isArray(ids) ? (ids as readonly unknown[]).filter((id): id is string => typeof id === "string" && id !== "") : [];
  return read.length > 0 ? read : undefined;
}

/** A list that is left out or empty answers nothing, so its input needs to name none. */
const isNothing = (list: unknown): boolean => list === undefined || (Array.isArray(list) && list.length === 0);

/** The inputs without the answers and the results of one that names no input, or another than those whose run paused. */
function ofThisPause(given: readonly AgGiven[], inputIds: readonly string[] | undefined, refused: AgInputRefused[]): readonly AgGiven[] {
  if (!Array.isArray(given)) return given;
  return (given as readonly AgGiven[]).map((input, g) => {
    if (typeof input !== "object" || input === null || (isNothing(input.answers) && isNothing(input.results))) return input;
    const named = member(input, "forInputId");
    const isName = typeof named === "string" && named !== "";
    if (isName && inputIds?.includes(named) !== false) return input;
    refused.push({ path: [g, "forInputId"], code: isName ? "not-open" : "malformed" });
    return input.messages !== undefined ? { messages: input.messages } : {};
  });
}

/** `said`: the message is the call's result, not the reason of a no. */
type Decision = { yes: true } | { yes: false; message?: string; said?: true };

/** Reads everything that was given against what is open. Changes nothing. */
function readGiven(pause: OpenaiPause, all: readonly AgGiven[], host: OpenaiHostWord, setup: OpenaiInputSetup, usesModes: boolean) {
  const requests = readRequests(pause);
  const toolOf = (one: AgPendingAsk) => toolOfRequest(requests.find(({ open }) => open.key === one.key)?.item.rawItem);
  const others: AgInputRefused[] = [];
  const inputIds = savedInputIds(host);
  const given = ofThisPause(all, inputIds, others);
  const set = checkAnswerSet(requests.map(({ open }) => open), given, host, usesModes ? { toolOf } : undefined);
  const refused = [...others, ...set.refused];
  const notApplied = [...set.notApplied];
  const unnamed: AgPendingAsk[] = [];
  const inputsWithYes = new Set<string | number>();
  const decisions = new Map<Request, Decision>();
  const brought = new Map<string, Brought>();
  for (const request of requests) {
    const how = set.settled.get(request.open.key);
    if (how === undefined) continue;
    if (how.by === "unclear" || how.by === "denied") {
      decisions.set(request, { yes: false });
      continue;
    }
    if (how.by === "started") {
      // The SDK, or the provider for a hosted tool, would run it again.
      decisions.set(request, { yes: false, message: UNKNOWN_RESULT_TEXT, said: true });
      continue;
    }
    if (how.by === "finished") {
      // Only a function call has a result that is a text.
      if (request.type === "function_call") decisions.set(request, { yes: false, message: asResult(savedResult(how.outcome)), said: true });
      else refused.push({ path: placeOf(request, how, host), code: "not-offered" });
      continue;
    }
    if (inputIds === undefined && (how.by === "result" || how.answer.status === "resolved")) {
      unnamed.push(request.open);
      inputsWithYes.add(how.path[0] ?? 0);
      continue;
    }
    const kind = kindOf(request.item);
    if (how.by === "result") {
      const { result, path } = how;
      if (!canBring(pause)) refused.push({ path, code: "not-offered" });
      else if (result.outcome === "input_required" || result.willContinue === true) refused.push({ path, code: "not-offered" });
      else if (result.outcome === "denied") {
        const message = clientResult(result, path, notApplied);
        decisions.set(request, { yes: false, ...(message !== "" ? { message } : {}) });
      } else {
        if (result.outcome === "error" || result.isError === true) notApplied.push({ path: [...path, result.outcome === "error" ? "outcome" : "isError"], reason: "The SDK has no flag for a failure. The model reads the text." });
        decisions.set(request, { yes: true });
        brought.set(request.toolCallId, { original: request.arguments, result: clientResult(result, path, notApplied) });
      }
      continue;
    }
    const { answer, path } = how;
    const leftOut = (name: "reason" | "reply", reason: string): void => void (answer[name] !== undefined && notApplied.push({ path: [...path, name], reason }));
    if (answer.status !== "resolved") {
      leftOut("reply", "A refused call takes no reply.");
      if (answer.status === "cancelled") leftOut("reason", "Nobody said no: the question was dismissed.");
      const message = answer.status === "declined" && answer.reason !== undefined && answer.reason !== "" ? { message: answer.reason } : {};
      decisions.set(request, { yes: false, ...message });
      continue;
    }
    if (answer.reply !== undefined) {
      // Changed arguments. If they can't run, the original must not run in their place.
      const { reply } = answer;
      const usable = kind?.of === "editable" && canBring(pause) && typeof reply === "object" && reply !== null && !Array.isArray(reply) && fits(kind.fits, reply);
      if (!usable) {
        refused.push({ path: [...path, "reply"], code: "edit-not-applicable" });
        continue;
      }
      brought.set(request.toolCallId, { original: request.arguments, input: JSON.stringify(reply) });
    } else if (kind?.of === "editable") {
      // A plain yes is brought too, so that the tool can tell it from a yes to other arguments.
      if (!canBring(pause)) {
        refused.push({ path, code: "not-offered" });
        continue;
      }
      brought.set(request.toolCallId, { original: request.arguments, input: request.arguments });
    }
    leftOut("reason", "The SDK has no place for a reason on a yes.");
    decisions.set(request, { yes: true });
  }
  for (const g of inputsWithYes) refused.push({ path: [g, "forInputId"], code: "not-open", reason: NO_INPUT_IDS });
  // Before anything has changed: a no that would not hold must not look like one.
  for (const [request, decision] of decisions) {
    if (!decision.yes && keepsItsYes(pause, request.item)) refused.push({ path: placeOf(request, set.settled.get(request.open.key), host), code: "not-offered" });
  }
  const messages = (Array.isArray(given) ? (given as readonly unknown[]) : []).flatMap((input, g) => {
    const read = readMessages(member(input, "messages"), setup, [g, "messages"]);
    refused.push(...read.refused);
    notApplied.push(...read.notApplied);
    return read.native;
  });
  return { decisions, brought, refused, notApplied, messages, missing: [...set.missing, ...unnamed], granted: set.granted };
}

/** What a client gets when it is asked again. What is to be said of the earlier question goes here too. */
const askedReport = (asks: readonly { ask: AgPausedAsk; tool?: { name: string; serverName?: string } | undefined }[]): JsonValue[] =>
  asks.map(({ ask, tool }) => JsonValue.parse({ type: HOST_ASK, ask, ...(tool !== undefined ? { toolName: tool.name, ...(tool.serverName !== undefined ? { serverName: tool.serverName } : {}) } : {}) }));

/** What {@link createOpenaiInput} gives. `answers()` gives back the SDK's own `RunState` that it was given.
 * @beta
 */
export interface OpenaiInput extends AgInputConverter<OpenaiUserMessage, OpenaiRunSettings, OpenaiPause, OpenaiPause, OpenaiStop, OpenaiPause> {
  check(pause: OpenaiPause, given: readonly OpenaiGiven[], host: OpenaiHostWord): AgAnswerCheck;
  answers<Pause extends OpenaiPause>(pause: Pause, given: readonly OpenaiGiven[], host: OpenaiHostWord): AgConverted<Pause>;
  askAgain<Pause extends OpenaiPause>(pause: Pause, keys: readonly string[]): AgConverted<Pause>;
}

/**
 * The converter from an AgJSON input to the Agents SDK's own calls:
 *
 * - `messages()` for `run(agent, [...history, ...native], { stream: true })`, and for
 *   `stream.state.addInput(native)` while a run goes on;
 * - `settings()` for `new Runner(native)`. Say first which of them this sender may set;
 * - `answers()` for a pause: it puts all answers, and a new message beside them, into the SDK's saved
 *   run. Then resume it once with `run(agent, native, { stream: true })`.
 *
 * What is open is what the SDK lists, also what its stream didn't show. `answers()` throws an
 * {@link AgInputRefusedError} while a question has no answer, because the SDK runs an approved call
 * as soon as the run is resumed. It throws before anything has changed.
 *
 * @beta
 */
export function createOpenaiInput(setup: OpenaiInputSetup = {}): OpenaiInput {
  const usesModes = usesGrantModes(setup);
  return {
    support: SUPPORT,
    messages(messages) {
      const { native, refused, notApplied } = readMessages(messages, setup, ["messages"]);
      if (refused.length > 0) throw new AgInputRefusedError(refused);
      return { native, notApplied, report: [], ids: (messages ?? []).map(({ id }) => ({ id })) };
    },
    settings(given) {
      const run = given ?? {}; // an input without `run` sets nothing
      const { model, temperature, topP, maxTokens, toolChoice, reasoning, ...others } = run;
      const notApplied = Object.entries(others).flatMap(([member, value]): AgInputLeftOut[] => (value === undefined ? [] : [{ path: ["run", member], reason: "The app sets this on its agent." }]));
      // The SDK has no switch for thinking of its own: off is the effort `none`, and on needs an effort.
      const isOff = reasoning?.mode === "disabled";
      const wanted = EFFORTS.find((known) => known === reasoning?.effort);
      const effort = isOff ? "none" : wanted;
      const modelSettings = {
        ...(temperature !== undefined ? { temperature } : {}),
        ...(topP !== undefined ? { topP } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(toolChoice !== undefined ? { toolChoice: typeof toolChoice === "string" ? toolChoice : toolChoice.name } : {}),
        ...(effort !== undefined ? { reasoning: { effort } } : {}),
      };
      for (const [member, value] of Object.entries(reasoning ?? {})) {
        if (value === undefined || (member === "mode" && effort !== undefined) || (member === "effort" && effort !== undefined && wanted === effort)) continue;
        const reason = member === "mode" ? "The SDK turns thinking on by an effort only: name one." : member === "effort" && isOff ? "Thinking is turned off." : "The SDK has no such setting.";
        notApplied.push({ path: ["run", "reasoning", member], reason });
      }
      return { native: { ...(model !== undefined ? { model } : {}), ...(Object.keys(modelSettings).length > 0 ? { modelSettings } : {}) }, notApplied, report: [] };
    },
    openAsks: (pause) => readRequests(pause).map(({ open }) => open),
    check(pause: OpenaiPause, given: readonly OpenaiGiven[], host: OpenaiHostWord): AgAnswerCheck {
      const { missing, refused, notApplied } = readGiven(pause, given, host, setup, usesModes);
      return { missing, refused, notApplied };
    },
    answers<Pause extends OpenaiPause>(pause: Pause, given: readonly OpenaiGiven[], host: OpenaiHostWord): AgConverted<Pause> {
      const { decisions, brought, missing, refused, notApplied, messages, granted } = readGiven(pause, given, host, setup, usesModes);
      if (refused.length > 0 || missing.length > 0) throw new AgInputRefusedError([...refused, ...(missing.length > 0 ? [{ path: [], code: "incomplete" as const }] : [])], missing);
      // Refused before, and saved: the resumed run tells the model so only now.
      const report: JsonValue[] = pause.getInterruptions().flatMap((item) => (requestId(item.rawItem) !== "" && hasNo(pause, item) && isRefusal(messageOfNo(pause, item)) ? [{ type: HOST_DENIED, toolCallId: requestId(item.rawItem) }] : []));
      if (canBring(pause)) bring(pause, brought);
      for (const [request, decision] of decisions) {
        if (decision.yes) {
          pause.approve(request.item as never);
          continue;
        }
        // The no that kept a new question has a message, and the SDK would leave it there.
        const message = decision.message ?? (hasNo(pause, request.item) ? PLAIN_NO : undefined);
        const text = message === undefined || message === PLAIN_NO ? message : decision.said === true ? message : asReason(message);
        pause.reject(request.item as never, text !== undefined ? { message: text } : undefined);
        // One that ran, or may have run, was not refused.
        if (request.toolCallId !== "" && decision.said !== true) report.push({ type: HOST_DENIED, toolCallId: request.toolCallId });
      }
      if (messages.length > 0) pause.addInput(messages);
      return { native: pause, notApplied, report, ...(usesModes ? { granted } : {}) };
    },
    askAgain<Pause extends OpenaiPause>(pause: Pause, keys: readonly string[]): AgConverted<Pause> {
      const requests = readRequests(pause);
      const asks = askedAgain(requests.map(({ open }) => open), keys, () => true, (one) => toolNameOf(requests.find(({ open }) => open.key === one.key)?.item)); // the SDK's own yes is what marks a call
      const named = requests.flatMap((request) => {
        const ask = asks.get(request.open.key);
        return ask !== undefined ? [{ item: request.item, key: request.open.key, ask }] : [];
      });
      // Before anything has changed: a yes that would stay must not look like a question.
      const kept = named.filter(({ item }) => keepsItsYes(pause, item));
      if (kept.length > 0) throw new AgInputRefusedError(kept.map(({ key }) => ({ path: ["keys", keys.indexOf(key)], code: "not-offered" })));
      // One that nobody has answered yet is saved already, and stays as it is.
      for (const { item, key, ask } of named) if (ask.askId !== key) pause.reject(item as never, { message: markFor(ask.askId) });
      return { native: pause, notApplied: [], report: askedReport(named.map(({ ask, item }) => ({ ask, tool: usesModes ? toolOfRequest(item.rawItem) : undefined }))) };
    },
    stop: () => ({ native: { abort: true, push: { type: "__host_cancelled__" } }, notApplied: [], report: [] }),
  };
}
