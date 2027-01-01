/**
 * input.ts: from an AgJSON input to what the Claude Agent SDK takes. Nothing here calls the SDK,
 * stores anything or keeps state: the app does all of it. What the SDK can't take is named with its
 * place in the input, and an input that would be applied wrongly throws before anything has changed.
 */
import type { CanUseTool, EffortLevel, ElicitationRequest, ElicitationResult, HookCallback, HookJSONOutput, Options } from "@anthropic-ai/claude-agent-sdk";
import { atOnce } from "./at-once.js";
import { hasUnshowable, saysNotAllShown, withNotAllShown, withoutNotAllShown } from "./not-all-shown.js";
import { askForCall, askIdOfParked, QUESTION, questionAnswers } from "./question-form.js";
import { serverByName } from "./tool-server.js";
import {
  type AgAnswerCheck,
  AgBlock,
  type AgConverted,
  type AgGiven,
  type AgGranted,
  type AgHitlAnswer,
  type AgHostWord,
  type AgInputConverter,
  type AgInputLeftOut,
  type AgInputPath,
  type AgInputRefused,
  AgInputRefusedError,
  type AgInputToolResult,
  type AgMessage,
  type AgEvent, AgPausedAsk,
  type AgPendingAsk,
  type AgRunConfig,
  type AgSettledBy,
  askedAgain,
  checkAnswerSet,
  HOST_STARTED,
  NOT_ALL_SHOWN_TO_CLIENT,
  publicAsk,
  RESULT_UNKNOWN,
  sameArguments,
  JsonValue,
  usesGrantModes,
  toJsonValueSafe,
} from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** A part of a user's message as the SDK takes it.
 * @beta
 */
export type ClaudeInputPart =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: ClaudeImageType; data: string } | { type: "url"; url: string } }
  | { type: "document"; source: { type: "base64"; media_type: "application/pdf"; data: string } | { type: "text"; media_type: "text/plain"; data: string } | { type: "url"; url: string }; title?: string };

/** The picture formats that Claude reads.
 * @beta
 */
export type ClaudeImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** A user's message for the SDK's stream of prompts.
 * @beta
 */
export interface ClaudeInputMessage {
  type: "user";
  uuid: `${string}-${string}-${string}-${string}-${string}`;
  parent_tool_use_id: null;
  message: { role: "user"; content: ClaudeInputPart[] };
  /** The SDK's own mark for a text that did not come from the person at the terminal. Leave it on. */
  client_composed: true;
}

/** A call that waits, as the app has it.
 * @beta
 */
export interface ClaudeWaitingCall {
  toolUseID: string;
  toolName: string;
  input: { readonly [k: string]: unknown };
  /** The id that the app gave this request: a new random one each time. */
  askId: string;
  /** `permission`: the app's `canUseTool` was asked. `result`: the handler of a tool that the client runs waits for its result. */
  waitsFor: "permission" | "result";
}

/**
 * A pause, as the app saved it.
 *
 * - `parked`: a hook deferred the call, and the run has ended. `call` is `deferred_tool_use` of the SDK's result.
 * - `waiting`: the run goes on and waits in the app's process. It ends with that process.
 * - `elicitation`: an MCP server asks a person, and your `onElicitation` waits. `request` is what the SDK gave it.
 *
 * `inputIds` are the ids of the inputs whose run paused, those of its turn. An answer or a result counts only if its input
 * names one of them in `forInputId`; any other is refused as `not-open`. If the saved pause has none, nobody can tell for
 * which pause a yes was meant: it is refused the same way, and a no still counts.
 *
 * `resumedWith` is the step that you resume a parked call with. Save it in the pause BEFORE you resume, because a pause
 * without it counts as a call that never ran, and delete the
 * pause when that run has ended. After a stop of the server it is the only sign that the call was answered: the SDK's
 * pause looks the same before and after. `asked` is the question that {@link AgInputConverter.askAgain} put in place of the
 * first one.
 *
 * `question` is the `hitl.ask` that the normalizer gave for this pause, as it came. Only that one was compared with the card
 * that people see, so its words are the exact ones. Without it, the question says that not all of the call can be shown.
 *
 * @beta
 */
export type ClaudePause =
  | { type: "parked"; sessionId: string; call: { id: string; name: string; input: { readonly [k: string]: unknown } }; inputIds: readonly string[]; resumedWith?: ClaudeStep; asked?: AgPausedAsk; question?: AgEvent | undefined }
  | { type: "waiting"; calls: readonly ClaudeWaitingCall[] }
  | { type: "elicitation"; askId: string; request: ElicitationRequest };

/** An input for `answers()` and `check()`: give the client's input whole.
 * @beta
 */
export interface ClaudeGiven extends AgGiven {
  /** The input whose run paused, by the client's word. An input with answers or results and without it is refused. */
  forInputId?: string;
}

/** What `canUseTool` returns.
 * @beta
 */
export type ClaudePermission = { behavior: "allow"; updatedInput: { [k: string]: unknown } } | { behavior: "deny"; message: string };

/** What the handler of an in-process tool returns.
 * @beta
 */
export interface ClaudeToolReturn {
  [k: string]: unknown;
  content: Array<{ type: "text"; text: string } | { type: "image" | "audio"; data: string; mimeType: string }>;
  structuredContent?: { [k: string]: unknown };
  isError: boolean;
}

/**
 * How a pause goes on.
 *
 * - `parked`: resume `sessionId` without a message, and answer the one saved `call` with `hook` in the `PreToolUse`
 *   hook and with `permission` in `canUseTool`. Any other call is a new question. With `result`, the handler of the
 *   client's tool returns it.
 * - `waiting`: settle each waiting call, by its id. The run goes on by itself.
 * - `elicitation`: what `onElicitation` returns.
 *
 * @beta
 */
export type ClaudeStep =
  | {
      type: "parked";
      sessionId: string;
      call: { id: string; name: string; input: { readonly [k: string]: unknown } };
      hook: { hookEventName: "PreToolUse"; permissionDecision: "allow"; updatedInput?: { [k: string]: unknown } } | { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string };
      permission: ClaudePermission;
      result?: ClaudeToolReturn;
      /** What this step says of the call. After a stop, a stored no stays a no, and everything else may have run. */
      was: "yes" | "no" | "unknown";
    }
  | { type: "waiting"; permissions: Array<{ toolUseID: string; permission: ClaudePermission }>; results: Array<{ toolUseID: string; result: ClaudeToolReturn }> }
  | { type: "elicitation"; result: ElicitationResult };

/** How a run is stopped: call `interrupt()` on the query until its `still_queued` is empty, then abort the controller that the app gave as `abortController`.
 * @beta
 */
export interface ClaudeStop {
  interrupt: "query";
  then: "abortController";
}

/** What the app decides, not the sender.
 * @beta
 */
export interface ClaudeInputSetup {
  /** The models a sender may choose. Left out, none. */
  models?: readonly string[];
  /** How hard Claude may think, if a sender may choose. Left out, none. */
  efforts?: readonly EffortLevel[];
  /** Whether a sender may turn Claude's thinking off, or on without saying how hard. With some models Claude Code thinks all the same: `notApplied` says so where the sender chose one of them. */
  thinking?: boolean;
  /** Whether a sender may ask for an answer in a shape of its own (`responseFormat`). */
  responseFormat?: boolean;
  /** The names of the tools that the client runs, as Claude Code calls them (`mcp__<server>__<tool>`). Only these take a result from an input. */
  clientTools?: readonly string[];
  /**
   * `true`: the handler of each of `clientTools` returns the `result` of the step, and does nothing itself. A result from the
   * client for a paused call is taken only then: Claude Code runs the handler all the same, and what it returns is what counts.
   * With `report` in {@link ClaudeInputConverter.calls}, such a call then also goes to the client as its own, without a
   * question for an approval.
   */
  clientCalls?: boolean;
  /**
   * What the tool's own schema makes of an input; undefined when it doesn't take it. A person's edit runs only if
   * this gives exactly what the person wrote. Without this function no edit is taken.
   */
  readInput?: (toolName: string, input: { readonly [k: string]: JsonValue }) => unknown;
  /** Whether your app offers modes of a yes, by the option `grantModes` of `createClaudeNormalizer`. See core's README. */
  grantModes?: boolean;
  /** The names of your MCP servers, as you gave them to `query()`. With `grantModes`, `granted` says the server of a tool; a
   *  name such as `mcp__a__b__c` can be read in two ways, and then only this list tells. Without it, no server stands there. */
  mcpServers?: readonly string[];
  /** Whether a link in a message may go to the model. Anthropic's service opens it. Without this function every link is left out. */
  allowLink?: (url: string) => boolean;
}

/** What a sender chose, as the SDK's options for `query()`.
 * @beta
 */
export type ClaudeSettings = Pick<Options, "model" | "effort" | "thinking" | "outputFormat">;

/** From {@link createClaudeInput}.
 * @beta
 */
export interface ClaudeInputConverter extends AgInputConverter<ClaudeInputMessage, ClaudeSettings, ClaudePause, ClaudeStep, ClaudeStop, ClaudePause> {
  /**
   * The `PreToolUse` hook and the `canUseTool` of ONE run. Use them in every run, also in one that starts with a message:
   * Claude Code then asks about an old call again, and only the step of an answer may run one.
   */
  calls(run: ClaudeRun): ClaudeCalls;
  check(pause: ClaudePause, given: readonly ClaudeGiven[], host: AgHostWord): AgAnswerCheck;
  answers(pause: ClaudePause, given: readonly ClaudeGiven[], host: AgHostWord): AgConverted<ClaudeStep>;
}

/** What {@link ClaudeInputConverter.calls} needs to know of a run.
 * @beta
 */
export interface ClaudeRun {
  /**
   * Every call of this session that ever paused, also after its answer: its id, or the pause that you saved. For a copy of
   * a session, those of the original too. An old call that is missing here has no protection. If this is no such list,
   * every call is refused.
   */
  paused: readonly (string | ClaudePause)[];
  /**
   * Stores the id of a call that is about to pause, where your sessions are kept. It has to be stored when this returns.
   * If it fails, the call is refused.
   */
  remember(toolUseID: string): void | Promise<void>;
  /** The step of an answer, if this run goes on with one. Its call gets the answer, once. */
  step?: Extract<ClaudeStep, { type: "parked" }>;
  /** Your own hook for all other calls. Without it, each of them waits for a person. */
  hook?: HookCallback;
  /**
   * Your own callback. Without `hook`, every call waits for a person, so this one holds your rules: it is asked before a
   * call pauses and again before a person's yes counts, and its no wins. It must not ask a person itself. With `hook`, it
   * is asked for the calls that your hook does not pause, as Claude Code does. Without it, each of those is refused.
   */
  canUseTool?: CanUseTool;
  /** Gets a report for this run's normalizer: `(report) => void normalizer.push(report)`. Without it, a client reads that an old call was refused. */
  report?(native: JsonValue): void;
}

/** From {@link ClaudeInputConverter.calls}, for the options of `query()`.
 * @beta
 */
export interface ClaudeCalls {
  hooks: { PreToolUse: [{ hooks: [HookCallback] }] };
  canUseTool: CanUseTool;
}

/** Files that are text, whatever they are about. */
const isTextType = (media: string): boolean => /^(?:text\/|application\/(?:json|xml|yaml|x-yaml|toml|javascript|x-ndjson|x-sh|sql)(?:;|$)|[^;]+\+(?:json|xml|yaml)(?:;|$))/.test(media);
/** A file's bytes as text, by the encoding that its type names, else as UTF-8. Undefined where they are none. */
function textOfFile(data: string, media: string): string | undefined {
  try {
    const [, label] = /;\s*charset="?([^\s;"]+)/.exec(media) ?? [];
    return new TextDecoder(label ?? "utf-8", { fatal: true }).decode(Buffer.from(data, "base64"));
  } catch {
    return undefined;
  }
}

const WHY = {
  unnamed: "Save the ids of the inputs whose run paused with the pause, in its inputIds. Without them nobody can tell for which pause a yes was meant.",
  block: "The Claude Agent SDK can't take this kind of content.",
  picture: "Claude reads PNG, JPEG, GIF and WebP pictures.",
  file: "Claude reads PDF, text and pictures.",
  coding: "The bytes of this file are no text in its encoding (UTF-8 if it names none).",
  link: "The app does not let links of a sender go to the model.",
  empty: "Nothing of this message is left.",
  member: "The Claude Agent SDK has no place for this.",
  setting: "The app does not let a sender set this.",
  fixed: "This package takes no such setting from a sender.",
  off: "The sender turned the thinking off.",
  thinks: "With this model Claude Code asks for thinking all the same.",
  reason: "Only a no takes its reason to the model.",
  outcome: "outcome and isError disagree, and outcome was used.",
  both: "Claude Code shows the model and the client only the data of a result that has both, so the content was used.",
  denied: "A result can't say that the client refused, so it is an error.",
} as const;
const SAY = {
  started: `${RESULT_UNKNOWN} It was not run again. Check before you call the tool again.`,
  declined: "The user declined.",
  cancelled: "The user did not answer.",
  refused: "This call was refused.",
  unclear: "This call could not be told apart from another one, so it was refused.",
  closed: "The server closed this call: by its record nobody approved it, and it did not run. Make it again if it is still needed.",
  unreadable: "The server can't read its record of earlier calls, so it lets no call run.",
  unasked: "A person has to approve this call, and nobody was asked. Make it again.",
  changed: "The server changed this call after it was approved, so it did not run.",
  ruleFailed: "The server could not check its rules for this call, so it refused it.",
  unstored: "The server could not store that this call waits for a person, so it refused it.",
  subagent: "A person has to approve this, and a subagent cannot wait for that. The main agent has to make this call.",
} as const;

const IMAGE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/** The models with which Claude Code asks for thinking although it is turned off, and says nothing of it: seen with SDK 0.3.339 and 0.3.358. */
const ALWAYS_THINKS = /^(?:opus|sonnet|haiku|fable|claude-(?:opus|sonnet|haiku)-5-5|claude-fable)(?![a-z])/;
/** The kinds of blocks that a message can have. */
const TAKEN: readonly string[] = ["text", "image", "document", "file"];
const isImageType = (v: string): v is ClaudeImageType => IMAGE_TYPES.includes(v);
const isUuid = (v: string): v is ClaudeInputMessage["uuid"] => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Whether two values are the same JSON, whatever the order of their keys. Without recursion: a client sends one of them, at any depth. */
function same(first: unknown, second: unknown): boolean {
  const left: [unknown, unknown][] = [[first, second]];
  const seen = new Map<object, object>(); // an app's own value can hold itself
  for (let pair = left.pop(); pair !== undefined; pair = left.pop()) {
    const [a, b] = pair;
    if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
      if (a !== b) return false;
      continue;
    }
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (seen.get(a) === b) continue;
    seen.set(a, b);
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length || (Array.isArray(a) && Array.isArray(b) && a.length !== b.length)) return false;
    for (const k of keys) {
      if (!Object.hasOwn(b, k)) return false;
      left.push([Reflect.get(a, k), Reflect.get(b, k)]);
    }
  }
  return true;
}

/** A question that the app saved, as it may go to a client; itself where nothing in it changes. */
function shownOf(saved: AgPausedAsk): AgPausedAsk {
  const shown = publicAsk(saved);
  return same(shown, saved) ? saved : shown;
}

/** Whether the app's saved result has the form that a handler returns. */
const isReturn = (v: unknown): v is ClaudeToolReturn => isObject(v) && Array.isArray(v["content"]) && typeof v["isError"] === "boolean";

/** What the app has to do before a client's result for a paused call is taken. */
const NEEDS_SWITCH = "Set `clientCalls: true` in createClaudeInput(), once the handler of this tool returns the step's `result`. Without it, the handler's own result would stand in place of the client's.";
/** What settles one call: a yes with what runs, a no with what the model is told, or the client's result. */
type Settled = { yes: { [k: string]: unknown }; edited: boolean } | { no: string; isUnknown?: true } | { result: ClaudeToolReturn } | { elicited: ElicitationResult };
interface Open extends AgPendingAsk {
  readonly id: string;
  readonly tool: string;
  readonly input: { readonly [k: string]: unknown };
  /** What an MCP server asks a person. */
  readonly request?: ElicitationRequest;
}

/** A call that never ran and that the server closed. The package reads it; see `calls()`. */
export const NOT_RUN_REPORT = "__host_not_run__";
/**
 * Names one call, by its id, that your client runs: `{ type: CLAUDE_CLIENT_CALL, toolCallId }`, pushed into the normalizer of
 * the run before the call's pause. The call then waits for the client's result, and nobody is asked to approve it. If its card
 * is known to hide a part, the question stays, and says so. Send it only for a call that you hand to the client. {@link ClaudeInputSetup.clientCalls} does it for you.
 *
 * @beta
 */
export const CLAUDE_CLIENT_CALL = "__host_client_call__";
/** A question that comes a second time, without a run. The package makes a turn of it; see `askAgain()`. */
export const ASKED_REPORT = "__host_asked_again__";

type Parked = Extract<ClaudePause, { type: "parked" }>;
type ParkedStep = Extract<ClaudeStep, { type: "parked" }>;
/**
 * What the step that a pause was resumed with says of its call. Only a no that belongs to this very call stays a no;
 * whatever else stands there counts as a yes, and the call may have run.
 */
function saidOf(pause: Parked): "nothing" | "no" | "mayHaveRun" {
  const step: unknown = pause.resumedWith;
  if (step === undefined || step === null) return "nothing";
  if (!isObject(step) || step["type"] !== "parked" || step["was"] !== "no" || step["sessionId"] !== pause.sessionId || !same(step["call"], pause.call)) return "mayHaveRun";
  const hook = step["hook"];
  const permission = step["permission"];
  return isObject(hook) && hook["permissionDecision"] === "deny" && isObject(permission) && permission["behavior"] === "deny" ? "no" : "mayHaveRun";
}

/** See {@link ClaudeInputConverter.calls}. It lets no old call run, and what it can't read is refused. */
function callsOf({ paused, remember, step, hook, canUseTool, report }: ClaudeRun, isClients: (tool: string) => boolean): ClaudeCalls {
  const list: unknown = paused;
  /** The old calls by their ids, and whether each may have run. An id alone doesn't say it. */
  const old = new Map<string, boolean>();
  let isReadable = Array.isArray(list);
  if (Array.isArray(list)) for (const one of list) {
    const call: unknown = isObject(one) ? one["call"] : undefined;
    const id: unknown = typeof one === "string" ? one : isObject(call) ? call["id"] : undefined;
    if (isObject(one) && (one["type"] === "waiting" || one["type"] === "elicitation")) continue; // it ended with its process
    if (typeof id !== "string" || id === "") isReadable = false;
    else old.set(id, old.get(id) === true || typeof one === "string" || saidOf(one) === "mayHaveRun");
  }
  if (step !== undefined) old.set(step.call.id, step.was !== "no");
  let hookAnswered = false;
  let promptAnswered = false;
  const isStep = (id: string, tool: string, input: unknown): boolean => step !== undefined && id === step.call.id && tool === step.call.name && same(input, step.call.input);

  /** Why this call must not run, whoever asks; undefined for a new one. */
  const refusal = (id: string): string | undefined => {
    const mayHaveRun = old.get(id);
    if (mayHaveRun === undefined) return undefined;
    try {
      atOnce<unknown>(report?.({ type: mayHaveRun ? HOST_STARTED : NOT_RUN_REPORT, toolCallId: id }));
    } catch {
      // The call is refused all the same. A client then reads that it was refused, and not why.
    }
    return mayHaveRun ? SAY.started : SAY.closed;
  };
  const deny = (permissionDecisionReason: string): HookJSONOutput => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason } });

  /** Why the app's own rules refuse a call that a person decides, if they do. What runs after a yes is what the person approved:
   *  rules that give other arguments back refuse it. */
  const noByRules = async (tool: string, input: Record<string, unknown>, id: string, signal: AbortSignal, isApproved: boolean): Promise<string | undefined> => {
    if (canUseTool === undefined || hook !== undefined) return undefined;
    try {
      // A copy: the app's function can write into what it gets.
      const said = await canUseTool(tool, structuredClone(input), { signal, toolUseID: id, requestId: id });
      if (said?.behavior === "allow") return isApproved && said.updatedInput !== undefined && !sameArguments(said.updatedInput, input) ? SAY.changed : undefined;
      return said?.behavior === "deny" && said.message !== "" ? said.message : SAY.refused;
    } catch {
      return SAY.ruleFailed;
    }
  };
  /** The arguments that the answered call was let go with. */
  const given: unknown = step !== undefined && "updatedInput" in step.hook ? step.hook.updatedInput : undefined;
  let refusedByRules: string | undefined;
  const signalOf = (options: unknown): AbortSignal => (isObject(options) && options["signal"] instanceof AbortSignal ? options["signal"] : new AbortController().signal);
  const inputOf = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});
  const onHook: HookCallback = async (event, ...rest) => {
    if (event.hook_event_name !== "PreToolUse") return hook?.(event, ...rest) ?? {};
    const id = event.tool_use_id;
    // The step's call too: without the record nobody knows whether it has already run.
    if (!isReadable) return deny(SAY.unreadable);
    if (step !== undefined && !hookAnswered && !promptAnswered && isStep(id, event.tool_name, event.tool_input)) {
      hookAnswered = true;
      if (step.hook.permissionDecision !== "allow") return { hookSpecificOutput: step.hook };
      refusedByRules = await noByRules(event.tool_name, inputOf(given ?? event.tool_input), id, signalOf(rest[1]), true);
      return refusedByRules !== undefined ? deny(refusedByRules) : { hookSpecificOutput: step.hook };
    }
    const why = refusal(id);
    if (why !== undefined) return deny(why);
    const said: HookJSONOutput = hook !== undefined ? await hook(event, ...rest) : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } };
    const output = "hookSpecificOutput" in said ? said.hookSpecificOutput : undefined;
    if (output?.hookEventName !== "PreToolUse" || output.permissionDecision !== "defer") return said;
    // Its pause can be reported, but no resume runs the call.
    if (event.agent_id !== undefined) return deny(SAY.subagent);
    const no = await noByRules(event.tool_name, inputOf(event.tool_input), id, signalOf(rest[1]), false);
    if (no !== undefined) return deny(no);
    try {
      await remember(id); // before the call pauses: the server can stop before the result comes
    } catch {
      return deny(SAY.unstored);
    }
    old.set(id, false); // these callbacks can be asked again before the app reads its list anew
    // Only here is the call handed to the client: nothing above has refused it.
    if (isClients(event.tool_name)) {
      try {
        atOnce<unknown>(report?.({ type: CLAUDE_CLIENT_CALL, toolCallId: id }));
      } catch {
        // The client then reads a question for an approval, and its result settles the call all the same.
      }
    }
    return said;
  };
  const onPrompt: CanUseTool = async (tool, input, options) => {
    const id = options.toolUseID;
    if (!isReadable) return { behavior: "deny", message: SAY.unreadable };
    // Asked if the hook was not, or by an "ask" rule after the hook's yes, then with the arguments that the yes had changed.
    const isAnswered = step !== undefined && !promptAnswered && (isStep(id, tool, input) || (id === step.call.id && tool === step.call.name && given !== undefined && same(input, given)));
    if (step !== undefined && isAnswered) {
      promptAnswered = true;
      if (refusedByRules !== undefined) return { behavior: "deny", message: refusedByRules };
      if (hookAnswered || step.permission.behavior !== "allow") return hookAnswered && step.permission.behavior === "allow" ? { ...step.permission, updatedInput: input } : step.permission;
      const no = await noByRules(tool, inputOf(step.permission.updatedInput ?? input), id, options.signal, true);
      return no !== undefined ? { behavior: "deny", message: no } : step.permission;
    }
    const why = refusal(id);
    if (why !== undefined) return { behavior: "deny", message: why };
    // Not known to happen: the hook defers every new call first. A pause is not possible here, so it is refused.
    if (hook === undefined || canUseTool === undefined) return { behavior: "deny", message: hook === undefined ? SAY.unasked : SAY.refused };
    try {
      return await canUseTool(tool, input, options);
    } catch {
      return { behavior: "deny", message: SAY.ruleFailed };
    }
  };
  return { hooks: { PreToolUse: [{ hooks: [onHook] }] }, canUseTool: onPrompt };
}

/** The ids that the app saved with the pause; undefined if it saved none, or something else. */
function savedInputIds(pause: Parked): readonly string[] | undefined {
  const ids: unknown = pause.inputIds;
  return Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === "string" && id !== "") ? ids : undefined;
}

/** The inputs without what doesn't count for this pause: each answer and result has to name an input whose run paused. */
function ofThisPause(pause: ClaudePause, given: readonly ClaudeGiven[], refused: AgInputRefused[]): readonly AgGiven[] {
  if (pause.type !== "parked" || !Array.isArray(given)) return given;
  const ids = savedInputIds(pause);
  const holds = (v: unknown): boolean => v !== undefined && !(Array.isArray(v) && v.length === 0);
  return given.map((input: ClaudeGiven, g) => {
    if (!isObject(input) || !(holds(input["answers"]) || holds(input["results"]))) return input;
    const { answers, results, ...rest } = input;
    const refuse = (code: "malformed" | "not-open", reason?: string): void => void refused.push({ path: [g, "forInputId"], code, ...(reason !== undefined ? { reason } : {}) });
    const named: unknown = input["forInputId"];
    if (ids !== undefined && typeof named === "string" && ids.includes(named)) return input;
    if (typeof named !== "string" || named === "" || ids !== undefined) {
      refuse(typeof named !== "string" || named === "" ? "malformed" : "not-open");
      return rest;
    }
    // Nobody can tell for which pause this was meant. A no does no harm.
    const isNo = (one: unknown): boolean => isObject(one) && (one["status"] === "declined" || one["status"] === "cancelled");
    if (!holds(results) && Array.isArray(answers) && answers.every(isNo)) return input;
    refuse("not-open", WHY.unnamed);
    return rest;
  });
}

/**
 * Turns the inputs of a client into the Claude Agent SDK's own calls, for SDK 0.3.339 and later. It runs
 * nothing, stores nothing and remembers nothing. See "Taking input from a client" in the README.
 *
 * @beta
 */
export function createClaudeInput(setup: ClaudeInputSetup = {}): ClaudeInputConverter {
  const clientTools = new Set(setup.clientTools ?? []);
  const handsOver = setup.clientCalls === true;
  const usesModes = usesGrantModes(setup);
  const toolOf = (one: Open | undefined): { name: string; serverName?: string } | undefined => {
    if (one === undefined || one.request !== undefined) return undefined;
    const serverName = serverByName(one.tool, setup.mcpServers ?? []);
    return { name: one.tool, ...(serverName !== undefined ? { serverName } : {}) };
  };

  /** The call as a `tool-call` block names it. An app can save a pause whose input isn't there any more. */
  function calledIn(name: string, input: unknown): { name: string; serverName?: string; input?: JsonValue } {
    const serverName = serverByName(name, setup.mcpServers ?? []);
    return { name, ...(serverName !== undefined ? { serverName } : {}), ...(isObject(input) ? { input: toJsonValueSafe(input) } : {}) };
  }

  /** The question for a call that waits in the process. The app has its arguments there, so it says only what no card can show. */
  const askWith = (call: Parameters<typeof askForCall>[0]): AgPausedAsk => withNotAllShown(askForCall(call), hasUnshowable(call.input));

  const isHandedOver = (tool: string): boolean => handsOver && clientTools.has(tool);
  /**
   * Whether not all of a paused call was shown. Only the question that went out can say no. An older version saved none, also where
   * it asked again. A call that went to the client as its own had no question, since nothing of it was known to be hidden.
   */
  function hidesPart(pause: Parked): boolean {
    const saved: unknown = pause.question;
    const { id, name, input } = pause.call;
    if (!isObject(saved) || saved["askId"] !== askIdOfParked(pause.sessionId, { id, name, input: toJsonValueSafe(input) })) return !isHandedOver(name) || hasUnshowable(input);
    return hasUnshowable(input) || (typeof saved["message"] === "string" && saysNotAllShown(saved["message"]));
  }

  /** Which of the two sentences the question of a paused call has: the one that went out, or the one for how this app is set up. */
  function isForClient(pause: Parked): boolean {
    const saved: unknown = pause.question;
    const words = isObject(saved) && typeof saved["message"] === "string" ? saved["message"] : "";
    return saysNotAllShown(words) ? words.endsWith(NOT_ALL_SHOWN_TO_CLIENT) : isHandedOver(pause.call.name);
  }

  function openOf(pause: ClaudePause): Open[] {
    if (pause.type === "parked") {
      const { id, name, input } = pause.call;
      const isClient = clientTools.has(name);
      const said = saidOf(pause);
      if (said === "no") return [];
      // The second question has its own id, so an answer to the first one finds nothing.
      const { asked } = pause;
      const isReadable = asked === undefined || (AgPausedAsk.safeParse(asked).success && asked.askId !== "" && asked.toolCallId === id);
      const ask: AgPausedAsk = asked !== undefined && isReadable ? withNotAllShown(shownOf(asked), hidesPart(pause), isForClient(pause)) : withNotAllShown(askForCall({ id, name, input, askId: askIdOfParked(pause.sessionId, { id, name, input: toJsonValueSafe(input) }) }), hidesPart(pause), isForClient(pause));
      const of = `${pause.sessionId}/${JSON.stringify(savedInputIds(pause) ?? [])}/${id}`;
      const key = asked === undefined ? of : `${of}/${ask.askId}`;
      return [{ id, tool: name, input, key, ask, ...(isClient ? { runBy: "client" } : {}), ...(isReadable ? {} : { unclear: true }), ...(said === "mayHaveRun" ? { mayHaveRun: true } : {}) }];
    }
    if (pause.type === "elicitation") {
      const { askId, request } = pause;
      const byLink = request.mode === "url" || request.url !== undefined;
      const read = JsonValue.safeParse(request.requestedSchema);
      const ask = publicAsk<AgPausedAsk>({ askId, kind: byLink ? "url" : "form", message: request.message, duringRun: true, ...(byLink && request.url !== undefined ? { url: request.url } : {}), ...(!byLink && read.success ? { schema: read.data } : {}) });
      return [{ id: askId, tool: request.serverName, input: {}, key: askId, ask, request }];
    }
    const seen = new Map<string, number>();
    return pause.calls.map(({ toolUseID, toolName, input, askId, waitsFor }): Open => {
      const isResult = waitsFor === "result";
      const key = `${toolUseID}/${askId}`;
      const before = seen.get(key) ?? 0;
      seen.set(key, before + 1);
      return { id: toolUseID, tool: toolName, input, key: before === 0 ? key : `${key}/${before}`, ask: { ...(isResult ? { askId, kind: "form" as const, toolCallId: toolUseID } : askWith({ id: toolUseID, name: toolName, input, askId })), duringRun: true }, ...(isResult ? { runBy: "client" } : {}) };
    });
  }

  /** What an answer makes of an MCP server's question. The server gets a yes with the filled form, a no, or "cancel" for a dismissal. */
  function byElicitation(request: ElicitationRequest, ask: AgPausedAsk, answer: AgHitlAnswer, path: AgInputPath, refused: AgInputRefused[], notApplied: AgInputLeftOut[]): Settled | undefined {
    for (const member of ["reason", "token"] as const) if (answer[member] !== undefined) notApplied.push({ path: [...path, member], reason: WHY.member });
    if (answer.status !== "resolved") return { elicited: { action: answer.status === "declined" ? "decline" : "cancel" } };
    const { reply } = answer;
    if (ask.kind === "url") {
      if (reply !== undefined) notApplied.push({ path: [...path, "reply"], reason: WHY.member });
      return { elicited: { action: "accept" } };
    }
    const content: { [k: string]: string | number | boolean | string[] } = {};
    const entries = isObject(reply) ? Object.entries(reply) : [];
    for (const [name, v] of entries) {
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") content[name] = v;
      else if (Array.isArray(v)) content[name] = v.flatMap((x) => (typeof x === "string" ? [x] : []));
    }
    // A question without fields asks for a mere yes, so a client has nothing to send with it.
    const isWhole = (isObject(reply) || reply === undefined) && entries.every(([name, v]) => name !== "__proto__" && Object.hasOwn(content, name) && (!Array.isArray(v) || v.every((x) => typeof x === "string")));
    const needed = request.requestedSchema?.["required"];
    const hasAll = !Array.isArray(needed) || needed.every((name) => typeof name === "string" && Object.hasOwn(content, name));
    if (!isWhole || !hasAll) return void refused.push({ path: [...path, "reply"], code: "reply-not-applicable" });
    return { elicited: { action: "accept", content } };
  }

  /** What an answer makes of its call. A value or an edit that can't be used is refused: the original never runs instead. */
  function byAnswer(one: Open, answer: AgHitlAnswer, path: AgInputPath, refused: AgInputRefused[], notApplied: AgInputLeftOut[]): Settled | undefined {
    if (one.request !== undefined) return byElicitation(one.request, one.ask, answer, path, refused, notApplied);
    if (answer.status !== "declined" && answer.reason !== undefined) notApplied.push({ path: [...path, "reason"], reason: WHY.reason });
    if (answer.token !== undefined) notApplied.push({ path: [...path, "token"], reason: WHY.member });
    if (answer.status === "declined") return { no: answer.reason !== undefined && answer.reason.trim() !== "" ? answer.reason : SAY.declined };
    if (answer.status === "cancelled") return { no: SAY.cancelled };
    const { reply } = answer;
    if (one.tool === QUESTION) {
      // Claude Code reads a yes without answers as "the user did not answer", so it is a yes to nothing.
      const answers = questionAnswers(one.input, reply);
      if (answers === undefined) return void refused.push({ path: [...path, "reply"], code: "reply-not-applicable" });
      return { yes: { ...one.input, answers }, edited: true };
    }
    if (reply === undefined || same(reply, one.input)) return { yes: { ...one.input }, edited: false };
    // A live prompt takes an empty object as "no edit" and runs the original.
    if (!isObject(reply) || Object.keys(reply).length === 0 || setup.readInput === undefined || !same(atOnce(setup.readInput(one.tool, reply)), reply)) {
      return void refused.push({ path: [...path, "reply"], code: "edit-not-applicable" });
    }
    return { yes: { ...reply }, edited: true };
  }

  /** Only the members that are known here: one that is passed on whole could pose as something else. */
  function byResult(given: AgInputToolResult, path: AgInputPath, refused: AgInputRefused[], notApplied: AgInputLeftOut[]): Settled | undefined {
    if (given.willContinue === true || given.pendingInput !== undefined || given.outcome === "input_required") return void refused.push({ path, code: "reply-not-applicable" });
    for (const member of ["uiData", "sideData", "errorCode", "providerMetadata", "toolMetadata", "dynamic", "scheduling", "annotations", "_meta"] as const) if (given[member] !== undefined) notApplied.push({ path: [...path, member], reason: WHY.member });
    const content = given.content.flatMap((block, i): ClaudeToolReturn["content"] => {
      if (block.type === "text") return [{ type: "text", text: block.text }];
      if ((block.type === "image" || block.type === "audio") && block.source.type === "base64") return [{ type: block.type, data: block.source.data, mimeType: block.source.mediaType }];
      return void notApplied.push({ path: [...path, "content", i], reason: WHY.block }), [];
    });
    const failed = given.outcome !== undefined ? given.outcome !== "ok" : given.isError === true;
    if (given.outcome !== undefined && given.isError !== undefined && given.isError !== failed) notApplied.push({ path: [...path, "isError"], reason: WHY.outcome });
    if (given.outcome === "denied") notApplied.push({ path: [...path, "outcome"], reason: WHY.denied });
    if (content.length === 0 && given.errorText !== undefined) content.push({ type: "text", text: given.errorText });
    else if (given.errorText !== undefined) notApplied.push({ path: [...path, "errorText"], reason: WHY.member });
    const { structuredContent } = given;
    const takesData = isObject(structuredContent) && content.length === 0;
    if (structuredContent !== undefined && !takesData) notApplied.push({ path: [...path, "structuredContent"], reason: isObject(structuredContent) ? WHY.both : WHY.member });
    return { result: { content, ...(takesData ? { structuredContent: { ...structuredContent } } : {}), isError: failed } };
  }

  function plan(pause: ClaudePause, given: readonly ClaudeGiven[], host: AgHostWord): { check: AgAnswerCheck; settled: ReadonlyMap<string, Settled>; started: string[]; open: Open[]; granted: { granted?: readonly AgGranted[] } } {
    const open = openOf(pause);
    const others: AgInputRefused[] = [];
    const common = checkAnswerSet(open, ofThisPause(pause, given, others), host, usesModes ? { toolOf: ({ key }) => toolOf(open.find((one) => one.key === key)) } : undefined);
    const refused = [...others, ...common.refused];
    const notApplied = [...common.notApplied];
    if (Array.isArray(given)) given.forEach((input, g) => {
      if (isObject(input) && Array.isArray(input["messages"]) && input["messages"].length > 0) refused.push({ path: [g, "messages"], code: "message-beside-answers" });
    });
    const settled = new Map<string, Settled>();
    const started: string[] = [];
    const read = (one: Open, by: AgSettledBy): Settled | undefined => {
      switch (by.by) {
        case "answer":
          return byAnswer(one, by.answer, by.path, refused, notApplied);
        case "result":
          // Claude Code runs the tool's handler, and its own result would stand there in place of the client's.
          if (pause.type === "parked" && !handsOver) return void refused.push({ path: by.path, code: "not-offered", reason: NEEDS_SWITCH });
          return byResult(by.result, by.path, refused, notApplied);
        case "started":
          started.push(one.id);
          return { no: SAY.started, isUnknown: true };
        case "finished":
          // Only the handler of a client's tool gives back a result that is there already. Claude Code would run any other tool again.
          if (clientTools.has(one.tool) && !handsOver) return void refused.push({ path: ["host", "finished"], code: "not-offered", reason: NEEDS_SWITCH });
          if (!clientTools.has(one.tool) || !isReturn(by.outcome)) return void refused.push({ path: ["host", "finished"], code: "not-offered" });
          return { result: by.outcome };
        case "denied":
          return { no: SAY.refused };
        case "unclear":
          return { no: SAY.unclear };
      }
    };
    for (const one of open) {
      const by = common.settled.get(one.key);
      const what = by === undefined ? undefined : read(one, by);
      if (what !== undefined) settled.set(one.key, what);
    }
    return { check: { missing: common.missing, refused, notApplied }, settled, started, open, granted: usesModes ? { granted: common.granted } : {} };
  }

  const permissionOf = (what: Settled, one: Open): ClaudePermission => ("no" in what ? { behavior: "deny", message: what.no } : { behavior: "allow", updatedInput: "yes" in what ? what.yes : { ...one.input } });
  const returnOf = (what: Settled): ClaudeToolReturn => ("result" in what ? what.result : { content: [{ type: "text", text: "no" in what ? what.no : SAY.refused }], isError: true });

  function partsOf(content: readonly unknown[], path: AgInputPath, refused: AgInputRefused[], notApplied: AgInputLeftOut[]): ClaudeInputPart[] {
    return content.flatMap((given, i): ClaudeInputPart[] => {
      const leave = (reason: string): [] => (notApplied.push({ path: [...path, i], reason }), []);
      const kind = isObject(given) ? given["type"] : undefined;
      if (typeof kind === "string" && !TAKEN.includes(kind)) return leave(WHY.block);
      const read = AgBlock.safeParse(given);
      if (!read.success) return void refused.push({ path: [...path, i], code: "malformed" }), [];
      const block = read.data;
      if (block.type === "text") return block.text.trim() === "" ? leave(WHY.empty) : [{ type: "text", text: block.text }];
      if (block.type !== "image" && block.type !== "document" && block.type !== "file") return leave(WHY.block);
      const { source } = block;
      if (source.type === "url") {
        if (block.type === "file") return leave(WHY.block);
        if (atOnce(setup.allowLink?.(source.url)) !== true) return leave(WHY.link);
        return [{ type: block.type, source: { type: "url", url: source.url } }];
      }
      if (source.type !== "base64") return leave(WHY.block);
      const media = source.mediaType.toLowerCase();
      if (block.type === "image" || (block.type === "file" && isImageType(media))) return isImageType(media) ? [{ type: "image", source: { type: "base64", media_type: media, data: source.data } }] : leave(WHY.picture);
      const title = block.type === "document" ? block.title : block.type === "file" ? block.filename : undefined;
      const named = title !== undefined ? { title } : {};
      if (isTextType(media)) {
        const data = textOfFile(source.data, media);
        if (data === undefined) return leave(WHY.coding);
        return data.trim() === "" ? leave(WHY.empty) : [{ type: "document", source: { type: "text", media_type: "text/plain", data }, ...named }];
      }
      if (media !== "application/pdf") return leave(WHY.file);
      return [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: source.data }, ...named }];
    });
  }

  return {
    support: {
      kinds: ["start", "send", "interject", "stop"],
      members: ["messages", "answers", "results", "run"],
      contentTypes: TAKEN,
      settings: [...((setup.models?.length ?? 0) > 0 ? ["model"] : []), ...((setup.efforts?.length ?? 0) > 0 || setup.thinking === true ? ["reasoning"] : []), ...(setup.responseFormat === true ? ["responseFormat"] : [])],
      editedInput: setup.readInput !== undefined,
      messageBesideAnswers: false,
      messageEndsAsk: true,
      takesBackMessage: false, // Claude Code can, but the SDK's types name no call for it
      tellsRunning: true,
      tellsRead: true,
      messageIds: true,
    },
    messages(messages: readonly AgMessage[]) {
      const refused: AgInputRefused[] = [];
      const notApplied: AgInputLeftOut[] = [];
      const content: ClaudeInputPart[] = [];
      const used: string[] = [];
      const list: unknown = messages;
      if (!Array.isArray(list)) throw new AgInputRefusedError([{ path: ["messages"], code: "malformed" }]);
      messages.forEach((message, i) => {
        if (!isObject(message) || !Array.isArray(message.content) || typeof message.id !== "string") return void refused.push({ path: ["messages", i], code: "malformed" });
        if (message.role !== "user") return void refused.push({ path: ["messages", i, "role"], code: "role" });
        for (const member of ["metadata", "messageMetadata"] as const) if (message[member] !== undefined) notApplied.push({ path: ["messages", i, member], reason: WHY.member });
        const parts = partsOf(message.content, ["messages", i, "content"], refused, notApplied);
        if (parts.length === 0) return void notApplied.push({ path: ["messages", i], reason: WHY.empty });
        content.push(...parts);
        used.push(message.id);
      });
      if (refused.length > 0) throw new AgInputRefusedError(refused);
      // One message for all of them: Claude Code answers each message of its own in a turn of its own.
      const [only] = used;
      const uuid = used.length === 1 && only !== undefined && isUuid(only) ? only : crypto.randomUUID();
      return {
        native: content.length === 0 ? [] : [{ type: "user" as const, uuid, parent_tool_use_id: null, message: { role: "user" as const, content }, client_composed: true as const }],
        ids: used.map((id) => ({ id, nativeId: uuid })),
        notApplied,
        report: [],
      };
    },
    settings(run: AgRunConfig) {
      const notApplied: AgInputLeftOut[] = [];
      const model = run.model !== undefined && setup.models?.includes(run.model) === true ? run.model : undefined;
      const { reasoning, responseFormat } = run;
      const effort = reasoning?.mode === "enabled" ? setup.efforts?.find((known) => known === reasoning.effort) : undefined;
      const cannotStop = setup.thinking === true && reasoning?.mode === "disabled" && model !== undefined && ALWAYS_THINKS.test(model);
      // Without an effort, Claude decides itself how hard it thinks.
      const thinking = setup.thinking !== true || cannotStop ? undefined : reasoning?.mode === "disabled" ? { type: "disabled" as const } : reasoning?.mode === "enabled" && reasoning.effort === undefined ? { type: "adaptive" as const } : undefined;
      const schema = setup.responseFormat === true && responseFormat?.type === "json_schema" && isObject(responseFormat.schema) ? responseFormat.schema : undefined;
      const used = { model, reasoning: effort ?? thinking, responseFormat: schema };
      // What the app could allow, in the form that this package takes. Any other setting it couldn't.
      const couldAllow = (member: string): boolean => member === "model" || member === "reasoning" || (member === "responseFormat" && setup.responseFormat !== true);
      for (const [member, value] of Object.entries(run)) if (value !== undefined && !(Object.hasOwn(used, member) && Reflect.get(used, member) !== undefined)) notApplied.push({ path: ["run", member], reason: member === "reasoning" && cannotStop ? WHY.thinks : couldAllow(member) ? WHY.setting : WHY.fixed });
      if (used.reasoning !== undefined && reasoning?.budgetTokens !== undefined) notApplied.push({ path: ["run", "reasoning", "budgetTokens"], reason: WHY.fixed });
      if (thinking !== undefined && reasoning?.effort !== undefined) notApplied.push({ path: ["run", "reasoning", "effort"], reason: WHY.off });
      if (schema !== undefined) for (const member of ["name", "strict"] as const) if (responseFormat?.[member] !== undefined) notApplied.push({ path: ["run", "responseFormat", member], reason: WHY.member });
      return { native: { ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}), ...(thinking !== undefined ? { thinking } : {}), ...(schema !== undefined ? { outputFormat: { type: "json_schema" as const, schema: { ...schema } } } : {}) }, notApplied, report: [] };
    },
    openAsks: (pause) => openOf(pause).map(({ ask, key, runBy, mayHaveRun, unclear, tool, input, request }) => ({ ask, key, ...(request === undefined ? { toolCall: calledIn(tool, input) } : {}), ...(runBy !== undefined ? { runBy } : {}), ...(unclear !== undefined ? { unclear } : {}), ...(mayHaveRun !== undefined ? { mayHaveRun } : {}) })),
    check: (pause, given, host) => plan(pause, given, host).check,
    answers(pause, given, host): AgConverted<ClaudeStep> {
      const { check, settled, started, open, granted } = plan(pause, given, host);
      // The person had said no before the server stopped: the run goes on with that.
      if (pause.type === "parked" && check.refused.length === 0 && saidOf(pause) === "no" && pause.resumedWith !== undefined) {
        return { native: pause.resumedWith, notApplied: check.notApplied, report: [] };
      }
      const isIncomplete = check.missing.length > 0 || (check.refused.length === 0 && settled.size !== open.length) || open.length === 0;
      if (check.refused.length > 0 || isIncomplete) throw new AgInputRefusedError([...check.refused, ...(isIncomplete ? [{ path: [], code: "incomplete" as const }] : [])], check.missing);
      const all = open.flatMap((one) => {
        const what = settled.get(one.key);
        return what === undefined ? [] : [{ one, what }];
      });
      const report: JsonValue[] = started.map((toolCallId) => ({ type: HOST_STARTED, toolCallId }));
      const [first] = all;
      if (pause.type === "parked" && first !== undefined) {
        const { one, what } = first;
        const hook = "no" in what ? { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: what.no } : { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const, ...("yes" in what && what.edited ? { updatedInput: what.yes } : {}) };
        return { native: { type: "parked", sessionId: pause.sessionId, call: pause.call, hook, permission: permissionOf(what, one), ...("result" in what ? { result: what.result } : {}), was: "no" in what ? (what.isUnknown === true ? "unknown" : "no") : "yes" }, notApplied: check.notApplied, report, ...granted };
      }
      if (pause.type === "elicitation") return { native: { type: "elicitation", result: first !== undefined && "elicited" in first.what ? first.what.elicited : { action: "decline" } }, notApplied: check.notApplied, report };
      return {
        native: {
          type: "waiting",
          permissions: all.flatMap(({ one, what }) => (one.runBy === "client" ? [] : [{ toolUseID: one.id, permission: permissionOf(what, one) }])),
          results: all.flatMap(({ one, what }) => (one.runBy === "client" ? [{ toolUseID: one.id, result: returnOf(what) }] : [])),
        },
        notApplied: check.notApplied,
        report,
        ...granted,
      };
    },
    askAgain(pause, keys): AgConverted<ClaudePause> {
      // A call that waited in the process ended with it, and Claude Code itself closes it.
      if (pause.type !== "parked") throw new AgInputRefusedError([{ path: ["keys"], code: "not-offered" }]);
      const before: unknown = pause.resumedWith;
      const hadYes = isObject(before) && before["was"] === "yes" && same(before["call"], pause.call);
      // The words of the old question are taken without the sentence, and it stands at the end of the new one.
      const open = openOf(pause).map((one) => (one.ask === pause.asked ? one : { ...one, ask: withoutNotAllShown(one.ask) }));
      const [again] = askedAgain(open, keys, () => hadYes, () => pause.call.name).values();
      const ask = again === undefined || again === pause.asked ? again : withNotAllShown(again, hidesPart(pause), isForClient(pause));
      if (ask === undefined) throw new AgInputRefusedError([{ path: ["keys"], code: "incomplete" }]);
      // The old yes stood in `resumedWith` alone, so it is gone. What it had changed in the arguments goes with it.
      const { type, sessionId, call, inputIds, question } = pause;
      const report = [{ type: ASKED_REPORT, sessionId, ask: JsonValue.parse(ask) }];
      // The same question once more: the server had stopped before a client got it.
      if (ask === pause.asked) return { native: pause, notApplied: [], report };
      return { native: { type, sessionId, call, inputIds, asked: ask, ...(question !== undefined ? { question } : {}) }, notApplied: [], report };
    },
    calls: (run) => callsOf(run, isHandedOver),
    stop: () => ({ native: { interrupt: "query", then: "abortController" }, notApplied: [], report: [] }),
  };
}
