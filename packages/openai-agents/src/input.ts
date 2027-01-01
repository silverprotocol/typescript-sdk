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
  AgHitlAnswer,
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
import { parseVendorJson } from "./vendor-json.js";
import { askedArguments, askIdFor, replyOf } from "./ask-id.js";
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

/** What the app decides, not the sender. The settings of a run are closed: a sender can set only what stands here.
 * @beta
 */
export interface OpenaiInputSetup {
  /** The models a sender may choose. Left out, none. */
  models?: readonly string[];
  /** How hard the model may think, if a sender may choose. Left out, none. A sender turns thinking off only with `"none"` in it. */
  efforts?: readonly OpenaiReasoningEffort[];
  /** `true` if a sender may set the temperature. */
  temperature?: boolean;
  /** `true` if a sender may set `topP`. */
  topP?: boolean;
  /** The most tokens a sender may allow for a reply. A higher number is left out, not cut down. Left out, none. */
  maxTokens?: number;
  /** `true` if a sender may choose between `auto`, `none` and `required`. This doesn't allow it to name a tool. */
  toolChoice?: boolean;
  /** The tools that a sender may name, so that the model has to call this one. Left out, none. */
  toolChoiceNames?: readonly string[];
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

/** The agent that a run starts with, as far as it is used here: what it sets itself wins over the runner's settings.
 * @beta
 */
export interface OpenaiAgentSettings {
  readonly model?: unknown;
  readonly modelSettings?: object;
  hasExplicitModelSettings?(): boolean;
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

const SUPPORT: Omit<AgInputSupport, "settings"> = Object.freeze({
  kinds: Object.freeze(["start", "send", "interject", "stop"]),
  members: Object.freeze(["messages", "answers", "results", "run"]),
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

const NO_SOUND = "Sound and film are not handed on.";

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
      if (block.type === "audio") return leaveOut(NO_SOUND);
      if (block.type !== "image" && block.type !== "file" && block.type !== "document") return leaveOut("A user's message can't have this kind of block.");
      const { source } = block;
      if (source.type !== "base64" && !fits((one) => setup.allowSource?.(one as typeof source), source)) return leaveOut("The app does not allow this link or file id.");
      const media = source.mediaType ?? "";
      if (/^(audio|video)\//.test(media)) return leaveOut(NO_SOUND);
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

/** The call of a request, for the app's server: its name as the card has it, and what the model wrote for it. */
function callOf(rawItem: unknown): AgPendingAsk["toolCall"] {
  const tool = toolOfRequest(rawItem);
  if (tool === undefined) return undefined;
  // Text for a function and for a tool of an MCP server. A shell, patch or computer call has an action, given as its card has it.
  const own = member(rawItem, "arguments") ?? member(member(rawItem, "providerData"), "arguments");
  const wrote = typeof own === "string" ? own : askedArguments(rawItem);
  if (wrote === null) return tool;
  if (typeof wrote !== "string") return { ...tool, input: wrote };
  if (wrote === "") return { ...tool, input: {} };
  try {
    const read = parseVendorJson(wrote);
    return read.capped ? tool : { ...tool, input: read.value };
  } catch {
    return tool;
  }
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
    const ask: AgPausedAsk = { askId: newAskId ?? (toolCallId === "" ? "approval_" : askIdFor(toolCallId, item.rawItem, replyOf(pause, item.rawItem))), kind: "approval", toolCallId, ...withWarning(newAskId !== undefined ? wordsAgain(toolNameOf(item)) : undefined, warningText(warningsOn(item.rawItem), kindOf(item)?.of === "client")) };
    const toolCall = callOf(item.rawItem);
    return [{
      item,
      toolCallId,
      type: member(item.rawItem, "type"),
      arguments: typeof args === "string" ? args : "",
      open: { ask, key, ...(toolCall !== undefined ? { toolCall } : {}), ...(kindOf(item)?.of === "client" ? { runBy: "client" as const } : {}), ...(hasYes(pause, item) ? { mayHaveRun: true as const } : {}) },
    }];
  });
}

const ONLY_TEXT = "Only a text of a client's result goes to the model.";

/** A client's result as the model reads it. The SDK's own result is a text, and has no flag for a failure. `undefined`: it holds
 *  something, and nothing of that can go to the model. As an empty text it would read as a call that went well and gave nothing. */
function clientResult(result: AgInputToolResult, path: AgInputPath, notApplied: AgInputLeftOut[]): string | undefined {
  const leaveOut = (at: AgInputPath, reason: string): void => void notApplied.push({ path: [...path, ...at], reason });
  const texts = result.content.flatMap((block, i) => {
    if (block.type === "text") return [block.text];
    leaveOut(["content", i], ONLY_TEXT);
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
  if (result.structuredContent !== undefined) return JSON.stringify(result.structuredContent);
  if (result.errorText !== undefined && result.errorText !== "") return result.errorText;
  return result.content.some(({ type }) => type !== "text") ? undefined : "";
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

const NO_PLACE_ON_A_YES = "The SDK has no place for a reason on a yes.";
const UNKNOWN = "This version does not know the member.";

/**
 * A client's `reply` to a call of a tool that asks the person (`clientTool()` with `asksPerson`) is the result of that call. Gives
 * the same inputs with such an answer among the `results`, and `back`, which tells the place in what was given. Any other answer
 * stays, a yes without a reply too.
 */
function repliesAsResults(given: readonly AgGiven[], requests: readonly Request[]): { given: readonly AgGiven[]; back: (path: AgInputPath) => AgInputPath; leftOut: readonly AgInputLeftOut[] } {
  const moved = new Map<string, AgInputPath>();
  const leftOut: AgInputLeftOut[] = [];
  const callOf = (raw: unknown): string | undefined => {
    const read = AgHitlAnswer.safeParse(raw);
    if (!read.success || read.data.status !== "resolved" || read.data.reply === undefined || read.data.grantModeId !== undefined) return undefined;
    const [named, ...others] = requests.filter(({ open }) => open.ask.askId === read.data.askId);
    const kind = kindOf(named?.item);
    return others.length === 0 && kind?.of === "client" && kind.asksPerson ? named?.toolCallId : undefined;
  };
  if (!Array.isArray(given)) return { given, back: (path) => path, leftOut };
  const all = (given as readonly AgGiven[]).map((input, g): AgGiven => {
    const answers: unknown = member(input, "answers");
    const results: unknown = member(input, "results") ?? [];
    if (!Array.isArray(answers) || !Array.isArray(results)) return input;
    const stay: AgHitlAnswer[] = [];
    const more: AgInputToolResult[] = [];
    (answers as readonly AgHitlAnswer[]).forEach((answer, i) => {
      const toolCallId = callOf(answer);
      const to = toolCallId === undefined ? ["answers", stay.length] : ["results", results.length + more.length];
      moved.set(JSON.stringify([g, ...to]), [g, "answers", i]);
      if (toolCallId === undefined) stay.push(answer);
      else {
        for (const [name, value] of Object.entries(answer)) {
          const reason = name === "reason" ? NO_PLACE_ON_A_YES : Object.hasOwn(AgHitlAnswer.shape, name) ? undefined : UNKNOWN;
          if (value !== undefined && reason !== undefined) leftOut.push({ path: [g, "answers", i, name], reason });
        }
        more.push({ toolCallId, outcome: "ok", content: [{ type: "text", text: typeof answer.reply === "string" ? answer.reply : JSON.stringify(answer.reply) }] });
      }
    });
    return more.length === 0 ? input : { ...input, answers: stay, results: [...(results as readonly AgInputToolResult[]), ...more] };
  });
  return {
    given: all,
    leftOut,
    back: (path) => {
      const from = moved.get(JSON.stringify(path.slice(0, 3)));
      if (from === undefined) return path;
      const rest = path.slice(3);
      return [...from, ...(path[1] === "results" && rest[0] === "toolCallId" ? ["askId", ...rest.slice(1)] : path[1] === "results" ? [] : rest)];
    },
  };
}

/** `said`: the message is the call's result, not the reason of a no. */
type Decision = { yes: true } | { yes: false; message?: string; said?: true };

/** Reads everything that was given against what is open. Changes nothing. */
function readGiven(pause: OpenaiPause, all: readonly AgGiven[], host: OpenaiHostWord, setup: OpenaiInputSetup, usesModes: boolean) {
  const requests = readRequests(pause);
  const toolOf = (one: AgPendingAsk) => toolOfRequest(requests.find(({ open }) => open.key === one.key)?.item.rawItem);
  const others: AgInputRefused[] = [];
  const inputIds = savedInputIds(host);
  const replies = repliesAsResults(ofThisPause(all, inputIds, others), requests);
  const { given } = replies;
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
        const message = clientResult(result, path, notApplied) ?? "";
        decisions.set(request, { yes: false, ...(message !== "" ? { message } : {}) });
      } else {
        const text = clientResult(result, path, notApplied);
        if (text === undefined) {
          refused.push({ path: [...path, "content"], code: "not-offered", reason: ONLY_TEXT });
          continue;
        }
        if (result.outcome === "error" || result.isError === true) notApplied.push({ path: [...path, result.outcome === "error" ? "outcome" : "isError"], reason: "The SDK has no flag for a failure. The model reads the text." });
        decisions.set(request, { yes: true });
        brought.set(request.toolCallId, { original: request.arguments, result: text });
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
    leftOut("reason", NO_PLACE_ON_A_YES);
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
  // An app may hand this list to a client, so the call and its arguments stand only in `openAsks()`, under the same key.
  const missing = [...set.missing, ...unnamed].map(({ toolCall: _, ...open }): AgPendingAsk => open);
  const asGiven = <One extends { readonly path: AgInputPath }>(one: One): One => ({ ...one, path: replies.back(one.path) });
  return { decisions, brought, refused: refused.map(asGiven), notApplied: [...notApplied.map(asGiven), ...replies.leftOut], messages, missing, granted: set.granted };
}

/** What a client gets when it is asked again. What is to be said of the earlier question goes here too. */
const askedReport = (asks: readonly { ask: AgPausedAsk; tool?: { name: string; serverName?: string } | undefined }[]): JsonValue[] =>
  asks.map(({ ask, tool }) => JsonValue.parse({ type: HOST_ASK, ask, ...(tool !== undefined ? { toolName: tool.name, ...(tool.serverName !== undefined ? { serverName: tool.serverName } : {}) } : {}) }));

const CLOSED = "The app doesn't let a sender set this, or not so high.";
const AGENT_SETS = "The agent sets this itself.";
/** What a sender can set at all, if the app lets it. */
const CAN_SET: readonly string[] = ["model", "temperature", "topP", "maxTokens", "toolChoice", "reasoning"];
/** The SDK takes any other text as a tool's name. */
const CHOICES: readonly unknown[] = ["auto", "none", "required"];

/** Which settings the agent has itself. The SDK puts them over the runner's, member by member, also one that is written as `undefined`. */
function setByAgent(agent: OpenaiAgentSettings | undefined): (name: string) => boolean {
  const { model } = agent ?? {};
  // Without settings of its own an agent has the SDK's defaults there, and they give way.
  const own = typeof agent?.hasExplicitModelSettings === "function" && !agent.hasExplicitModelSettings() ? {} : (agent?.modelSettings ?? {});
  const thinking = member(own, "reasoning");
  return (name) => {
    if (name === "model") return model !== undefined && model !== null && model !== "";
    if (name === "reasoning" && typeof thinking === "object" && thinking !== null) return Object.hasOwn(thinking, "effort");
    return Object.hasOwn(own, name);
  };
}

/** What {@link createOpenaiInput} gives. `answers()` gives back the SDK's own `RunState` that it was given.
 * @beta
 */
export interface OpenaiInput extends AgInputConverter<OpenaiUserMessage, OpenaiRunSettings, OpenaiPause, OpenaiPause, OpenaiStop, OpenaiPause> {
  /** Give the `agent` that the run starts with: then what it sets itself is named in `notApplied`, and not given to the runner. */
  settings(run: AgRunConfig, agent?: OpenaiAgentSettings): AgConverted<OpenaiRunSettings>;
  check(pause: OpenaiPause, given: readonly OpenaiGiven[], host: OpenaiHostWord): AgAnswerCheck;
  answers<Pause extends OpenaiPause>(pause: Pause, given: readonly OpenaiGiven[], host: OpenaiHostWord): AgConverted<Pause>;
  askAgain<Pause extends OpenaiPause>(pause: Pause, keys: readonly string[]): AgConverted<Pause>;
}

/**
 * The converter from an AgJSON input to the Agents SDK's own calls:
 *
 * - `messages()` for `run(agent, [...history, ...native], { stream: true })`, and for
 *   `stream.state.addInput(native)` while a run goes on;
 * - `settings()` for `new Runner(native)`: only what `setup` lets a sender set;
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
  const { models = [], efforts = [], toolChoiceNames = [], maxTokens } = setup;
  const most = typeof maxTokens === "number" && Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : 0;
  const may = new Set([
    ...(models.length > 0 ? ["model"] : []),
    ...(setup.temperature === true ? ["temperature"] : []),
    ...(setup.topP === true ? ["topP"] : []),
    ...(most > 0 ? ["maxTokens"] : []),
    ...(setup.toolChoice === true || toolChoiceNames.length > 0 ? ["toolChoice"] : []),
    ...(efforts.length > 0 ? ["reasoning"] : []),
  ]);
  /** The choice as the SDK takes it. A tool with the name of one of the three words can't be told from the word, so it can't be named. */
  const chosenTool = (value: unknown): string | undefined => {
    const name = typeof value === "string" ? value : member(value, "name");
    if (typeof name !== "string") return undefined;
    if (CHOICES.includes(name)) return typeof value === "string" && setup.toolChoice === true ? name : undefined;
    return toolChoiceNames.includes(name) ? name : undefined;
  };
  return {
    support: Object.freeze({ ...SUPPORT, settings: Object.freeze([...may]) }),
    messages(messages) {
      const { native, refused, notApplied } = readMessages(messages, setup, ["messages"]);
      if (refused.length > 0) throw new AgInputRefusedError(refused);
      return { native, notApplied, report: [], ids: (messages ?? []).map(({ id }) => ({ id })) };
    },
    settings(given, agent) {
      const run = given ?? {}; // an input without `run` sets nothing
      const isAgents = setByAgent(agent);
      const native: OpenaiRunSettings = {};
      const notApplied: AgInputLeftOut[] = [];
      const leaveOut = (reason: string, ...path: string[]): void => void notApplied.push({ path: ["run", ...path], reason });
      const set = (more: NonNullable<OpenaiRunSettings["modelSettings"]>): void => void (native.modelSettings = { ...native.modelSettings, ...more });
      for (const [name, value] of Object.entries<unknown>(run)) {
        if (value === undefined) continue;
        if (!may.has(name)) {
          leaveOut(CAN_SET.includes(name) ? CLOSED : "The app sets this on its agent.", name);
          continue;
        }
        const isOff = name === "reasoning" && member(value, "mode") === "disabled";
        const effort = name !== "reasoning" ? undefined : isOff ? "none" : member(value, "effort");
        // The SDK has no switch for thinking of its own: off is the effort `none`, and on needs an effort.
        if (name === "reasoning" && effort === undefined) {
          leaveOut("The SDK turns thinking on by an effort only: name one.", name);
          continue;
        }
        const choice = name === "toolChoice" ? chosenTool(value) : undefined;
        const known = efforts.find((one) => one === effort);
        const isAllowed =
          (name === "model" && models.some((one) => one === value)) ||
          ((name === "temperature" || name === "topP") && typeof value === "number" && Number.isFinite(value)) ||
          (name === "maxTokens" && typeof value === "number" && Number.isInteger(value) && value > 0 && value <= most) ||
          choice !== undefined ||
          known !== undefined;
        if (!isAllowed || isAgents(name)) {
          leaveOut(isAllowed ? AGENT_SETS : CLOSED, name);
          continue;
        }
        if (name === "model" && typeof value === "string") native.model = value;
        else if (name === "temperature" && typeof value === "number") set({ temperature: value });
        else if (name === "topP" && typeof value === "number") set({ topP: value });
        else if (name === "maxTokens" && typeof value === "number") set({ maxTokens: value });
        else if (choice !== undefined) set({ toolChoice: choice });
        else if (known !== undefined) {
          set({ reasoning: { effort: known } });
          for (const [more, wish] of Object.entries(value ?? {})) if (wish !== undefined && more !== "mode" && (more !== "effort" || isOff)) leaveOut(more === "effort" ? "Thinking is turned off." : more === "summary" ? "AgJSON has no such setting." : "The SDK has no such setting.", name, more);
        }
      }
      return { native, notApplied, report: [] };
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
