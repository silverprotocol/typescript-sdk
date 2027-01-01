/**
 * An optional plugin for ADK's runner, for what ADK's own input has no place for: changed arguments of a call that
 * a person approves, the reason of a no, and a new message beside the answers. It also keeps a call from running
 * again when ADK repeats it.
 *
 * It keeps nothing for a later run: what it needs then stands in ADK's session, put there by the input converter. So runs
 * side by side can't mix, and a server that starts anew loses nothing. Within a run it also tells the normalizer which call
 * waits for a person, where ADK's own event no longer says so.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { BasePlugin, type BaseTool, type Context, type Event, type LlmRequest, type LlmResponse } from "@google/adk";
import { sameArguments } from "@silverprotocol/core";
import { isJsonObject } from "./json-guards.js";
import { APPROVAL, CHOSEN, type NotePlace, holdsNote, type NoteReader, type NoteSealer, ordered, type PluginNote, readChoice, readNote, WAITING } from "./plugin-note.js";

type Args = Record<string, unknown>;
type Contents = LlmRequest["contents"];
type Content = Contents[number];

/** A call of the model, and the arguments that a person approved in place of its own. */
interface Made {
  readonly id: string | undefined;
  readonly like: string;
  readonly mine: boolean;
  edited?: Args;
}

/** What a session says about its calls and their answers. */
interface Told {
  readonly calls: readonly Made[];
  /** ADK's questions, oldest first. */
  readonly asked: readonly NotePlace[];
  /** New messages, each with the calls that its answers were for. */
  readonly messages: readonly { readonly calls: ReadonlySet<Made>; readonly contents: readonly Content[]; readonly invocation: string }[];
}

const isContent = (value: unknown): value is Content => isJsonObject(value) && value["role"] === "user" && Array.isArray(value["parts"]);

/** By what a call is found again in what the model reads. ADK takes the ids out there that it gave itself. */
const likeOf = ({ id, name, args }: { id?: string; name?: string; args?: Args }): string => ordered([id === undefined || id.startsWith("adk-") ? null : id, name, args ?? {}]);

/** Whether the agent of this context reads the calls of an event as calls. ADK shows it another agent's as a text, and another branch's not at all. */
function readsCallsOf(context: Context, { author, branch }: Event): boolean {
  const own = context.invocationContext.branch;
  return author === context.agentName && (branch === undefined || branch === "" || own === branch || own?.startsWith(`${branch}.`) === true);
}

/** Reads the calls of a session, ADK's questions about them, and the notes of the answers. */
function toldBy(context: Context, reader: NoteReader): Told {
  const { session } = context.invocationContext;
  const calls: Made[] = [];
  const asked: NotePlace[] = [];
  const heard = new Set<string>(); // ADK's questions that had an answer
  const about = new Map<string, { place: NotePlace; call: Made | undefined }>();
  const messages: { calls: Set<Made>; contents: Content[]; invocation: string }[] = [];
  for (const event of session.events) {
    const answered = new Set<Made>();
    const contents: Content[] = [];
    for (const { functionCall, functionResponse } of event.content?.parts ?? []) {
      if (functionCall !== undefined && functionCall.name !== APPROVAL) calls.push({ id: functionCall.id, like: likeOf(functionCall), mine: readsCallsOf(context, event) });
      if (functionCall?.name === APPROVAL && functionCall.id !== undefined) {
        const original: unknown = functionCall.args?.["originalFunctionCall"];
        const id: unknown = typeof original === "object" && original !== null ? Reflect.get(original, "id") : undefined;
        if (typeof id !== "string") continue;
        const place = { session: session.id, invocation: event.invocationId, request: functionCall.id, call: id };
        asked.push(place);
        about.set(functionCall.id, { place, call: calls.filter((call) => call.id === id).at(-1) });
      }
      // Only the app writes as the user: an agent's event, also one of a remote agent, holds no answer.
      if (event.author !== "user" || functionResponse?.name !== APPROVAL || functionResponse.id === undefined) continue;
      const question = about.get(functionResponse.id);
      if (question?.call === undefined) continue;
      answered.add(question.call);
      const note = readNote(functionResponse.response?.["payload"], question.place, reader);
      if (note?.edited !== undefined) question.call.edited = { ...note.edited };
      // After a restart the app can hand ADK the same answer again: its messages came once.
      if (!heard.has(functionResponse.id)) for (const content of note?.messages ?? []) if (isContent(content)) contents.push(content);
      heard.add(functionResponse.id);
    }
    if (contents.length > 0) messages.push({ calls: answered, contents, invocation: event.invocationId });
  }
  return { calls, asked, messages };
}

/**
 * The result that this very call has already, when ADK runs it again: on its Interactions route with streaming, ADK
 * can give one call of the model more than once. A repeat has the call's id, its arguments and the id of the same
 * answer of the model. Ids of calls can come again, so a call in another answer, or with other arguments, is a new
 * one. ADK's question for a yes is no result: the call has yet to run.
 */
function resultBefore(context: Context): Args | undefined {
  const id = context.functionCallId;
  if (id === undefined || id === "") return undefined;
  const { events } = context.invocationContext.session;
  const callIn = (event: Event | undefined): string | undefined => {
    const part = event?.content?.parts?.find(({ functionCall }) => functionCall?.id === id && functionCall.name !== APPROVAL);
    return event !== undefined && part !== undefined && typeof event.interactionId === "string" && event.interactionId !== "" ? ordered([event.interactionId, part.functionCall?.name, part.functionCall?.args ?? {}]) : undefined;
  };
  // The call that runs now is the last one with its id.
  const now = events.filter((event) => event.content?.parts?.some(({ functionCall }) => functionCall?.id === id && functionCall.name !== APPROVAL)).at(-1);
  const call = callIn(now);
  if (call === undefined) return undefined;
  const first = events.findIndex((event) => callIn(event) === call);
  for (const event of events.slice(first + 1)) {
    const result = event.content?.parts?.find(({ functionResponse }) => functionResponse?.id === id && functionResponse.name !== APPROVAL)?.functionResponse?.response;
    const asks = Object.hasOwn(event.actions?.requestedToolConfirmations ?? {}, id) || Object.hasOwn(event.actions?.requestedAuthConfigs ?? {}, id);
    if (result !== undefined && !asks) return structuredClone(result);
  }
  return undefined;
}

/**
 * The question's id when the yes that lets this call run was given to one that had a no before it: ADK takes the last answer to
 * a question, so an old yes would count again after the server has closed the question. Another question about the same
 * call, answered beside it, still counts.
 */
function closedQuestionOf(context: Context, reader: NoteReader): string | undefined {
  const id = context.functionCallId;
  if (context.toolConfirmation === undefined || id === undefined || id === "") return undefined;
  const questions = new Map(toldBy(context, reader).asked.filter(({ call }) => call === id).map((place) => [place.request, place]));
  const closed = new Set<string>();
  let last: { request: string; wasClosed: boolean }[] = []; // the yeses of the last event that answers this call
  for (const event of context.invocationContext.session.events) {
    if (event.author !== "user") continue;
    const now: typeof last = [];
    let answers = false;
    for (const { functionResponse: answer } of event.content?.parts ?? []) {
      const place = answer?.name === APPROVAL && answer.id !== undefined ? questions.get(answer.id) : undefined;
      if (answer === undefined || place === undefined) continue;
      answers = true;
      const isYes = answer.response?.["confirmed"] === true || readNote(answer.response?.["payload"], place, reader)?.edited !== undefined;
      if (isYes) now.push({ request: place.request, wasClosed: closed.has(place.request) });
      else closed.add(place.request);
    }
    if (answers) last = now;
  }
  return last.every(({ wasClosed }) => wasClosed) ? last[0]?.request : undefined;
}

/** What the model reads for a call whose arguments are not those of the yes. */
const CHANGED = "The call was changed after it was approved, so the tool did not run.";

/** The arguments in ADK's last question about the call that is about to run. */
function askedAbout({ functionCallId, invocationContext: { session } }: Context): unknown {
  const questions = session.events.flatMap((event) => event.content?.parts ?? []).flatMap(({ functionCall }) => (functionCall?.name === APPROVAL ? [functionCall.args?.["originalFunctionCall"]] : []));
  const call: unknown = questions.filter((one) => typeof one === "object" && one !== null && Reflect.get(one, "id") === functionCallId).at(-1);
  return typeof call === "object" && call !== null ? (Reflect.get(call, "args") ?? {}) : undefined;
}
/** A copy that nobody changes later. What can't be copied is compared with nothing, so the call doesn't run. */
function copyOf(args: unknown): unknown {
  try {
    return structuredClone(args);
  } catch {
    return undefined;
  }
}

/** What the model reads for a call that did not run because of its arguments. */
const NOT_WHOLE = "The tool did not run: the arguments of this call are not complete.";

/** Whether ADK's own event says that more of the call was to come. Nothing is guessed from the arguments: a call can have none. */
function isUnfinished(context: Context): boolean {
  const id = context.functionCallId;
  if (id === undefined || id === "") return false;
  // An id can come again: the call that runs now is the last one with it.
  const call = context.invocationContext.session.events.flatMap((event) => event.content?.parts ?? []).filter(({ functionCall }) => functionCall?.id === id && functionCall.name !== APPROVAL).at(-1)?.functionCall;
  return call !== undefined && (call.willContinue === true || Array.isArray(call.partialArgs));
}

/** Puts what a sender chose into the request, for the agent at the top of the tree or those that the app named. */
function applyChosen(context: Context, request: LlmRequest, reader: NoteReader): void {
  const { runConfig, agent } = context.invocationContext;
  const chosen = runConfig === undefined ? undefined : readChoice(Reflect.get(runConfig, CHOSEN), reader);
  if (chosen === undefined) return;
  const { model, effort, agents } = chosen;
  if (!(agents !== undefined ? agents.includes(context.agentName) : agent !== undefined && context.agentName === agent.rootAgent?.name)) return;
  if (model !== undefined) request.model = model;
  if (effort === undefined) return;
  // Gemini takes a level or a budget, not both.
  const { thinkingBudget: _budget, ...thinking } = request.config?.thinkingConfig ?? {};
  request.config = { ...request.config, thinkingConfig: Object.assign(thinking, { thinkingLevel: effort.toUpperCase() }) };
}

/** The plugins of a run, in their order; undefined when ADK doesn't show them. */
function pluginsOf(context: Context): readonly unknown[] | undefined {
  const manager: unknown = context.invocationContext.pluginManager;
  const held: unknown = typeof manager === "object" && manager !== null ? Reflect.get(manager, "plugins") : undefined;
  return held instanceof Set || Array.isArray(held) ? [...held] : undefined;
}

class AdkInputPlugin extends BasePlugin implements AdkPlugin, NoteReader {
  readonly #secret: string;
  /** The reason of a no, by the call it is for, from before the tool until after it. */
  readonly #reasons = new WeakMap<Context, string>();
  /** The calls of a run in which the tool asked for a yes, by the run's session, until the event with their results. */
  readonly #waiting = new WeakMap<object, Set<string>>();
  constructor(secret: string) {
    super("silverprotocol_input");
    this.#secret = secret;
  }

  seal(text: string): string {
    return createHmac("sha256", this.#secret).update(text).digest("base64url");
  }

  sealed(text: string, seal: unknown): boolean {
    if (typeof seal !== "string") return false;
    const [real, given] = [Buffer.from(this.seal(text)), Buffer.from(seal)];
    return real.length === given.length && timingSafeEqual(real, given);
  }

  /** The note for the call that is about to run. It goes out of the confirmation here: the tool and the plugins after this
   *  one could keep it or show it. The session has it still, for the model's next reading. */
  #takeNote(context: Context): PluginNote | undefined {
    const confirmation = context.toolConfirmation;
    if (confirmation === undefined || !holdsNote(confirmation.payload)) return undefined;
    const place = toldBy(context, this).asked.filter(({ call }) => call === context.functionCallId).at(-1);
    const note = place === undefined ? undefined : readNote(confirmation.payload, place, this);
    // A copy: ADK can share the object with the session.
    context.toolConfirmation = Object.assign(Object.create(Object.getPrototypeOf(confirmation)), confirmation, { payload: note?.value });
    return note;
  }

  /** A yes with changed arguments reaches ADK as a no, so that nothing runs when this plugin is missing. Nor when
   *  another stands before it: that one judged the model's arguments. */
  override async beforeToolCallback({ toolArgs, toolContext }: { tool: BaseTool; toolArgs: Args; toolContext: Context }): Promise<Args | undefined> {
    const note = this.#takeNote(toolContext);
    if (note?.reason !== undefined) this.#reasons.set(toolContext, note.reason);
    if (isUnfinished(toolContext)) return { error: NOT_WHOLE };
    const before = resultBefore(toolContext);
    if (before !== undefined) return before;
    // Thrown, and no refusal as the call's result: with a result, the person's answer to the new question would run nothing.
    const closed = closedQuestionOf(toolContext, this);
    if (closed !== undefined) throw new Error(`The tool did not run: the question ${closed} already had a no, so a yes to it no longer counts. Ask a new question, or answer the one that is open.`);
    const edited = note?.edited;
    if (edited !== undefined && toolContext.toolConfirmation !== undefined && pluginsOf(toolContext)?.[0] === this) {
      for (const name of Object.keys(toolArgs)) delete toolArgs[name];
      Object.assign(toolArgs, structuredClone(edited));
      toolContext.toolConfirmation.confirmed = true;
      this.#compare(toolArgs, toolContext, edited);
    } else this.#compare(toolArgs, toolContext, askedAbout(toolContext));
    return undefined;
  }

  /** ADK's tools read the yes after every callback, directly before they run. It counts for the arguments that the person was shown
   *  or wrote, and for no others. */
  #compare(toolArgs: Args, toolContext: Context, approved: unknown): void {
    let given = toolContext.toolConfirmation;
    if (given?.confirmed !== true) return;
    const shown = copyOf(approved);
    Object.defineProperty(toolContext, "toolConfirmation", {
      configurable: true,
      enumerable: true,
      get: () => {
        if (this.#reasons.get(toolContext) === CHANGED) this.#reasons.delete(toolContext);
        if (given?.confirmed !== true || sameArguments(toolArgs, shown)) return given;
        this.#reasons.set(toolContext, CHANGED);
        return Object.assign(Object.create(Object.getPrototypeOf(given)), given, { confirmed: false });
      },
      set: (next: Context["toolConfirmation"]) => (given = next),
    });
  }

  #noteWaiting({ functionCallId, actions, invocationContext: { session } }: Context): void {
    if (functionCallId === undefined || !Object.hasOwn(actions.requestedToolConfirmations, functionCallId)) return;
    this.#waiting.set(session, (this.#waiting.get(session) ?? new Set()).add(functionCallId));
  }

  override async onToolErrorCallback({ toolContext }: { tool: BaseTool; toolArgs: Args; toolContext: Context; error: Error }): Promise<undefined> {
    this.#noteWaiting(toolContext);
  }

  /** The mark goes onto the event itself: with an event returned here, ADK asks no plugin after this one. */
  override async onEventCallback({ invocationContext, event }: { invocationContext: Context["invocationContext"]; event: Event }): Promise<undefined> {
    const noted = this.#waiting.get(invocationContext.session);
    if (noted === undefined) return;
    const waiting = (event.content?.parts ?? []).flatMap(({ functionResponse }) => (functionResponse?.id !== undefined && noted.delete(functionResponse.id) ? [functionResponse.id] : []));
    if (waiting.length > 0) event.customMetadata = { ...event.customMetadata, [WAITING]: waiting };
  }

  override async afterToolCallback({ toolContext, result }: { tool: BaseTool; toolArgs: Args; toolContext: Context; result: Args }): Promise<Args | undefined> {
    this.#noteWaiting(toolContext);
    const reason = this.#reasons.get(toolContext);
    return reason === undefined ? undefined : { ...result, reason };
  }

  /** The model reads the arguments that ran, and the new messages after the results they came with. */
  override async beforeModelCallback({ callbackContext, llmRequest }: { callbackContext: Context; llmRequest: LlmRequest }): Promise<LlmResponse | undefined> {
    applyChosen(callbackContext, llmRequest, this);
    const { calls, messages } = toldBy(callbackContext, this);
    if (messages.length === 0 && calls.every(({ edited }) => edited === undefined)) return undefined;
    // ADK can leave out the start of a long chat, so equal calls are counted from its end.
    const left = new Map<string, Made[]>();
    for (const call of calls) if (call.mine) left.set(call.like, [...(left.get(call.like) ?? []), call]);
    const at = new Map<Made, number>();
    const contents: Contents = [...llmRequest.contents];
    for (let i = contents.length - 1; i >= 0; i--) {
      const content = contents[i];
      if (content?.parts === undefined) continue;
      const parts = [...content.parts];
      for (let p = parts.length - 1; p >= 0; p--) {
        const part = parts[p];
        if (part?.functionCall === undefined) continue;
        const call = left.get(likeOf(part.functionCall))?.pop();
        if (call === undefined) continue;
        at.set(call, i);
        if (call.edited !== undefined) parts[p] = { ...part, functionCall: { ...part.functionCall, args: structuredClone(call.edited) } };
      }
      contents[i] = { ...content, parts };
    }
    // From the last to the first, so that a place found before stays right.
    const places = messages.map((message) => {
      let place = Math.max(-1, ...[...message.calls].map((call) => at.get(call) ?? -1));
      // Its calls stand there as another agent's text: then the message comes last, in the run it was sent with.
      if (place === -1) return { message, place: message.invocation === callbackContext.invocationId ? contents.length : -1 };
      do place++;
      while (contents[place]?.parts?.some(({ functionResponse }) => functionResponse !== undefined) === true);
      return { message, place };
    });
    for (const { message, place } of places.reverse().sort((a, b) => b.place - a.place)) if (place !== -1) contents.splice(place, 0, ...structuredClone([...message.contents]));
    llmRequest.contents = contents;
    return undefined;
  }
}

/** The plugin, for the runner's `plugins` and for `createAdkInput({ plugin })`.
 * @beta
 */
export interface AdkPlugin extends BasePlugin, NoteSealer {}

/** Settings of {@link createAdkPlugin}.
 * @beta
 */
export interface AdkPluginOptions {
  /**
   * A secret of your app, at least 32 characters, the same on each of your servers. The converter seals with it what it
   * hands to the plugin through ADK's session, and the plugin takes nothing that has no such seal. It is never sent or stored.
   */
  secret: string;
}

/**
 * The plugin for ADK's runner that `createAdkInput({ plugin })` needs. Put it FIRST into the runner's `plugins`: with
 * another one before it, a call with changed arguments does not run.
 *
 * @beta
 */
export function createAdkPlugin({ secret }: AdkPluginOptions): AdkPlugin {
  if (typeof secret !== "string" || secret.length < 32) throw new TypeError("createAdkPlugin needs a secret of at least 32 characters");
  return new AdkInputPlugin(secret);
}
