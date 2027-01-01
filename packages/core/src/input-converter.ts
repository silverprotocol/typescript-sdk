/**
 * input-converter.ts: the shape of every package's input converter, and the
 * check of a set of answers that all of them share.
 *
 * A package turns an input into its framework's own call, refuses what the
 * framework can't take, and hands all answers of a pause over together. It runs
 * nothing, stores nothing and remembers nothing: the host does.
 */
import { type AgGrantMode, AgHitlAnswer, AgInput, AgInputToolResult, type AgMessage, type AgPausedAsk, type AgRunConfig, type JsonValue, validateHitlAnswer } from "./agjson.js";
import { modesIn } from "./grant-modes.js";
import { withPublicWords } from "./public-ask.js";

/** Where in an input something stands, for example `["messages", 0, "content", 1]`. A path into a list of inputs
 *  begins with the place in that list.
 * @beta
 */
export type AgInputPath = readonly (string | number)[];

/**
 * Why a part of an input can't be applied.
 *
 * - `malformed`: it is no answer, or doesn't fit its question (a wrong `requestState`, a grant nobody offered; then
 *   the path ends in that member).
 * - `not-open`: no open question has this id, or two have it. Also a client's result for a call that waits for a person
 *   and that the client doesn't run, or that somebody has said no to.
 * - `incomplete`: a question has no answer yet.
 * - `twice`: another answer of the same set is for the same question.
 * - `edit-not-applicable`: a yes with changed arguments that can't be used. The original never runs instead.
 * - `reply-not-applicable`: a value where the question takes none, or no value where it needs one. Also a yes
 *   for a call that only the client's own tool can settle: there the path ends in `status`, and a no is taken.
 * - `started-missing`: the host did not say which calls had started.
 * - `message-beside-answers`: the framework can't take a new message together with answers.
 * - `role`: a message of another role than `user`.
 * - `reserved-key`: a member under a name that the package keeps for itself.
 * - `not-offered`: the framework has no way to do this.
 *
 * What a host tells the sender has fewer classes. For `not-open`, and for `twice` where the first one is accepted already,
 * it is `not-open`, without a path. For a `reply` or a
 * `grantModeId` that doesn't fit its question it is `malformed` at that member, such as `["answers", 0, "reply"]`. The path here
 * ends in the member where the converter can say it.
 *
 * @beta
 */
export type AgInputRefusal =
  | "malformed"
  | "not-open"
  | "incomplete"
  | "twice"
  | "edit-not-applicable"
  | "reply-not-applicable"
  | "started-missing"
  /** Something for the questions of two pauses. The sender is told `not-open`, for the whole input. */
  | "two-pauses"
  | "message-beside-answers"
  | "role"
  | "reserved-key"
  | "not-offered";

/** A part of an input that was refused.
 * @beta
 */
export interface AgInputRefused {
  path: AgInputPath;
  code: AgInputRefusal;
  /** What the app has to change, where the code alone doesn't say it. A fixed text, never a value of the input. */
  reason?: string;
}

/** A part of an input that was left out. `reason` is a fixed text, never a value of the input.
 * @beta
 */
export interface AgInputLeftOut {
  path: AgInputPath;
  reason: string;
}

/** An open question of a pause.
 * @beta
 */
export interface AgPendingAsk {
  ask: AgPausedAsk;
  /** Which pause the question belongs to, where several can be open at once: a person wrote on while one was open, and
   *  that run paused too. Answers go in for one pause at a time. Not there: there is only one. */
  pause?: string;
  /** Names this one request in its pause, also when two have the same id. The host uses it after a restart, so build it
   *  from ids and never from a place in a list. */
  key: string;
  /** The client runs this tool: a result settles the call, or a no. Every other question waits for a person, and no result
   *  of a client settles it. */
  runBy?: "client";
  /**
   * The call that the question is about, named as in a `tool-call` block. `input` is what the model wrote, before anybody
   * changed it; not there if it can't be read. It is for your server, for example to show a call that no event of the stream
   * shows, such as one of an agent that runs as a tool. What of it a client may see is your decision. Not there for a question
   * without a call, or when the framework doesn't say it. For a request for a sign-in the call is a means of the framework
   * and can hold credentials, so a package leaves it out.
   */
  toolCall?: { name: string; serverName?: string; input?: JsonValue };
  /** Another call has the same id and is not open, for example one of the same reply that already ran. Nobody can say
   *  which of them an answer means. */
  unclear?: true;
  /**
   * This call already had its yes and has no result: the server stopped before the framework saved one. It can only be
   * found if the state was saved after the yes went in and before the run went on, as each package's README says. Don't show it
   * to a person as a question. It doesn't run again by itself, and only the host settles it, by its key in `started` or
   * `finished`; until then the set isn't complete. If the host knows that it had not started, the person is asked again:
   * {@link AgInputConverter.askAgain}. An answer or a result of a client is refused as `not-open`.
   */
  mayHaveRun?: true;
}

/** What came with one input: the sender's part of a set.
 * @beta
 */
export interface AgGiven {
  answers?: readonly unknown[];
  results?: readonly unknown[];
  messages?: readonly AgMessage[];
}

/**
 * What the host itself says about a pause, by the keys of {@link AgPendingAsk}.
 * Never build it from an input. It wins over an answer to the same question,
 * which is then left out and named.
 *
 * @beta
 */
export interface AgHostWord<Outcome = unknown> {
  /**
   * Calls that already had their yes and may have run, because the server
   * stopped while one ran. Such a call never runs again, and the model is told
   * that its result is not known ({@link RESULT_UNKNOWN}). Only the host can
   * know it, so the list has to be there. An empty list settles nothing: a call
   * that the package marks with {@link AgPendingAsk.mayHaveRun} stays open. Of
   * a call that a package can't mark, by its README, the empty list is your
   * word that it had not started.
   */
  started: readonly string[];
  /** Results that the host saved of such calls. For packages whose app runs the calls itself. */
  finished?: readonly { key: string; outcome: Outcome }[];
  /** Questions that the host says no to. A call that may have run is told to the model as such, also here. If you know
   *  that it had not started and want a plain no, ask again first and say no to the new question. */
  deny?: readonly string[];
  /**
   * From your store, and never from a client: the `asks` of the paused turn that is being answered, as your fold has them.
   * They say which modes the person was offered, and a client that could send its own list would choose its own modes.
   *
   * Only for a converter made with `grantModes: true`. That one refuses a yes to an approval whose stored question isn't
   * here, since a yes has to name one of the modes if there were any. A stored question without modes says that there were
   * none. A no needs nothing.
   *
   * Give the questions of this one pause, not of the whole conversation: a later question can have the same id.
   */
  asks?: readonly AgPausedAsk[];
}

/** A mode that a person chose with a yes, for the app to remember. The package itself remembers nothing, and doesn't know
 *  what a mode means.
 * @beta
 */
export interface AgGranted {
  /** {@link AgPendingAsk.key} of the question. */
  key: string;
  askId: string;
  toolName: string;
  /** The tool's MCP server, where the framework names it. Without it, two tools of one name can't be told apart. */
  serverName?: string;
  /** The call that the yes was given for. */
  toolCallId?: string;
  /** As the person was offered it. Look its `id` up in your own table of modes, and store nothing for one that you don't
   *  know there. Never read a rule out of `label` or `description`. */
  mode: AgGrantMode;
}

/** What a function of a converter gives.
 * @beta
 */
export interface AgConverted<Native> {
  /** What the framework's own call takes. */
  native: Native;
  /** Everything that was left out. */
  notApplied: readonly AgInputLeftOut[];
  /** Push each of these to the next run's normalizer, before that run's own events. */
  report: readonly JsonValue[];
  /** From `answers()` of a converter made with `grantModes: true`: the modes that were chosen. Store your rule after the
   *  framework has taken the answers. */
  granted?: readonly AgGranted[];
}

/** What a set of answers would do. Nothing has changed.
 * @beta
 */
export interface AgAnswerCheck {
  /** The questions that still have no answer, of every pause, without their `toolCall`: an app may give the list to a client. */
  missing: readonly AgPendingAsk[];
  /** Those of them that the set still needs. None: it is complete, and can go in. Without it, `missing` says so. */
  waiting?: readonly AgPendingAsk[];
  refused: readonly AgInputRefused[];
  notApplied: readonly AgInputLeftOut[];
}

/** What a converter can apply in the setup it was made with.
 * @beta
 */
export interface AgInputSupport {
  /** The kinds of input that it serves: `start`, `send`, `interject`, `stop`. */
  kinds: readonly string[];
  /** The members of those inputs that it serves: `messages`, `answers`, `results`, `run`. */
  members: readonly string[];
  /** The members of `run` that it can apply in this setup, such as `model` or `reasoning`. */
  settings: readonly string[];
  /** The types of content blocks that a new message may hold, such as `text` or `image`. Not there: the converter names no
   *  list, and says in `notApplied` or `refused` what it couldn't take. */
  contentTypes?: readonly string[];
  /** Changed arguments of a call can be applied. */
  editedInput: boolean;
  /** A new message can go beside the answers to a pause. */
  messageBesideAnswers: boolean;
  /** A message alone, while a question is open, destroys the question: use `answers()` for both. */
  messageEndsAsk: boolean;
  /**
   * The framework lets an app take back a message that waits in a run. The converter has no function for it: the app
   * keeps the list of what waits, and the package's README says how.
   */
  takesBackMessage: boolean;
  /** The framework says whether something still runs. */
  tellsRunning: boolean;
  /** The framework says when a message was read. */
  tellsRead: boolean;
  /** A message keeps its id in the framework. */
  messageIds: boolean;
}

/**
 * An input that can't be applied. Nothing has changed when it is thrown, and it
 * holds no value of the input.
 *
 * @beta
 */
export class AgInputRefusedError extends Error {
  override readonly name = "AgInputRefusedError";
  constructor(
    readonly refused: readonly AgInputRefused[],
    /** The questions that still have no answer, without their `toolCall`: an app may give the list to a client. */
    readonly missing: readonly AgPendingAsk[] = [],
  ) {
    super(`The input can't be applied: ${[...new Set(refused.map(({ code }) => code))].join(", ")}`);
    this.missing = missing.map(inPublic);
  }
}
/** An open question as anybody may see it: the members that {@link AgPendingAsk} names, but for `toolCall`, which the server has
 *  from `openAsks()`. An app can have stored it with words that hold a key. A package can have more on its own objects, such as what the
 *  model wrote. */
const inPublic = ({ ask, key, pause, runBy, unclear, mayHaveRun }: AgPendingAsk): AgPendingAsk => ({
  ask: withPublicWords(ask),
  key,
  ...(pause !== undefined ? { pause } : {}),
  ...(runBy !== undefined ? { runBy } : {}),
  ...(unclear !== undefined ? { unclear } : {}),
  ...(mayHaveRun !== undefined ? { mayHaveRun } : {}),
});

/**
 * A package's input converter.
 *
 * @beta
 */
export interface AgInputConverter<Message, Settings, Pause, Step, Stop = unknown, Asked = unknown> {
  readonly support: AgInputSupport;
  /** The new messages of an input. `ids` pairs each with the id that the framework gave it, where it has one. */
  messages(messages: readonly AgMessage[]): AgConverted<readonly Message[]> & { ids: readonly { id: string; nativeId?: string }[] };
  settings(run: AgRunConfig): AgConverted<Settings>;
  /** Every question that is open now, by the framework's own list where it has one. */
  openAsks(pause: Pause): readonly AgPendingAsk[];
  /** What these inputs would do, also before the set is complete. Never throws, and changes nothing. */
  check(pause: Pause, given: readonly AgGiven[], host: AgHostWord): AgAnswerCheck;
  /** All answers of a pause as one step. Throws an {@link AgInputRefusedError} before anything has changed. */
  answers(pause: Pause, given: readonly AgGiven[], host: AgHostWord): AgConverted<Step>;
  /**
   * For calls that had their yes and that the server's stop kept from starting: the person is asked again, and the old
   * yes is not used. `keys` names calls with {@link AgPendingAsk.mayHaveRun}, and only those of which your own record
   * says that they had not started, or that the run which was to carry the yes had not: a call that did run would run a
   * second time after the new yes.
   *
   * No run starts. Save `native` as the package's README says, before you show anything. Give `report` to a normalizer and
   * then call its `flush()`: the client gets the new question. After that, {@link openAsks} lists the call as an ordinary
   * question with a new `key` and a new `askId`, and {@link answers} takes the person's answer. Throws an
   * {@link AgInputRefusedError} before anything has changed.
   *
   * If the server stops between the two, the new question is saved and no client has it. Then name its new key here:
   * it stays the same question, nothing has to be saved, and `report` shows it again.
   */
  askAgain(pause: Pause, keys: readonly string[]): AgConverted<Asked>;
  /** What the app has to call to stop a run. The package stops nothing itself. */
  stop(): AgConverted<Stop>;
}

/** What settles one open question of a set.
 * @beta
 */
export type AgSettledBy<Outcome = unknown> =
  | { by: "answer"; answer: AgHitlAnswer; path: AgInputPath }
  /** A client ran the tool of this call. */
  | { by: "result"; result: AgInputToolResult; path: AgInputPath }
  | { by: "started" }
  | { by: "finished"; outcome: Outcome }
  | { by: "denied" }
  /** Its id is empty, or another request has the same one: nobody can say which of them an answer means. It gets a no:
   *  its tool never runs, and its result is `denied`, without an `errorText`. */
  | { by: "unclear" };

/** What a person reads when a question comes a second time, at the beginning of its `message`. Each is true of its case.
 * @beta
 */
export const ASKED_AGAIN = "This was approved before, but the server stopped, and it reports that the call did not run.";
/** The same for a call of which nobody was asked before.
 * @beta
 */
export const NOT_RUN = "The server stopped, and it reports that this call did not run.";

const UNKNOWN = "This version does not know the member.";
/** What an input can have beside its answers, results and messages. It is not for a pause, and no loss there. */
const OF_AN_INPUT: ReadonlySet<string> = new Set((AgInput.options as readonly { shape: object }[]).flatMap(({ shape }) => Object.keys(shape)));
const HOST_WINS = "The host itself has settled this call.";
const UNCLEAR = "Two requests share this id, or it is empty, so each of them gets a no.";

const NO_STORED_ASK = "Give the question as your store has it, in host.asks. Without it nobody knows which modes the person was offered.";
const TWO_STORED_ASKS = "Two stored questions fit this answer and offer different modes. Give those of the answered pause alone.";
const MODES_ARE_OFF = "Make the converter with grantModes: true. Without it, stored questions are not read.";
const NO_TOOL_NAME = "The tool of this call isn't known, so no rule can be made of the mode. The yes itself counts.";

/** What the app stored of a question: its modes, or why they can't be told, or nothing. Only the modes are taken from it. */
function storedModes(stored: unknown, { askId, toolCallId }: AgPausedAsk): { modes: AgGrantMode[] } | { refused: AgInputRefused } | undefined {
  let found: { modes: AgGrantMode[]; as: string } | undefined;
  if (stored !== undefined && !Array.isArray(stored)) return { refused: { path: ["host", "asks"], code: "malformed", reason: NO_STORED_ASK } };
  for (const [i, raw] of ((stored ?? []) as unknown[]).entries()) {
    let modes: AgGrantMode[] | undefined;
    try {
      const one = (raw ?? {}) as Partial<AgPausedAsk>;
      if (one.askId !== askId || one.toolCallId !== toolCallId) continue;
      modes = one.grantModes === undefined ? [] : modesIn(one.grantModes, false);
    } catch {
      // An object of the app's that throws when it is read. This check never throws.
    }
    // One whose modes can't be read is no proof that there were none.
    if (modes === undefined) return { refused: { path: ["host", "asks", i, "grantModes"], code: "malformed" } };
    const as = JSON.stringify([...modes].sort((a, b) => (a.id < b.id ? -1 : 1)));
    if (found !== undefined && found.as !== as) return { refused: { path: ["host", "asks", i], code: "malformed", reason: TWO_STORED_ASKS } };
    found ??= { modes, as };
  }
  return found;
}

/** An own id that is empty or that two calls of a pause share names none of them. The same for a key that two of them have: what
 *  settles one would settle both. */
const unclearIn = (open: readonly AgPendingAsk[]): ((one: AgPendingAsk) => boolean) => {
  const count = (read: (one: AgPendingAsk) => string | undefined): Map<string, number> => {
    const seen = new Map<string, number>();
    for (const one of open) seen.set(read(one) ?? "", (seen.get(read(one) ?? "") ?? 0) + 1);
    return seen;
  };
  const [asks, calls, keys] = [count(({ ask }) => ask.askId), count(({ ask }) => ask.toolCallId), count(({ key }) => key)];
  return ({ ask, key, unclear }) => unclear === true || keys.get(key) !== 1 || ask.askId === "" || asks.get(ask.askId) !== 1 || ask.toolCallId === "" || (ask.toolCallId !== undefined && calls.get(ask.toolCallId) !== 1);
};
// Doubt lands on the safe side: whatever a package or a store made of the mark, only its absence or `false` is none.
const mayHaveRun = ({ mayHaveRun: mark }: AgPendingAsk): boolean => mark !== undefined && (mark as boolean) !== false;

/**
 * The new questions for {@link AgInputConverter.askAgain}, by the keys of the old ones, for every package the same. Each has
 * an `askId` that was never used, so an answer to the old one finds nothing. Its `message` begins with
 * {@link ASKED_AGAIN} or {@link NOT_RUN}, and the old one follows. If the old one had none, the message names the call and
 * asks, since a client that writes the question itself would not show what else is new. The package puts the question into
 * what the app saves and into its report, and changes no word of it.
 *
 * `hadYes` says of a call whether somebody is known to have approved it: a package that finds a call only by its missing
 * result can't know that, and a person must not read of a yes that nobody gave. `nameOf` gives the name of the tool, for a
 * question that had no `message`. A question whose `message` shows the arguments has to show those that will run, so give it so in `open`.
 * A question that this function made and that nobody has answered comes back as it is: only the report is still owed.
 *
 * Only a mark that is exactly `true` counts here. Elsewhere any odd one does, because there the doubt keeps a call from
 * running; here it would tell a person of a yes. It needs the global `crypto`, as Node and the browsers have it.
 *
 * @beta
 */
export function askedAgain(open: readonly AgPendingAsk[], keys: readonly string[], hadYes: (one: AgPendingAsk) => boolean, nameOf?: (one: AgPendingAsk) => string | undefined): ReadonlyMap<string, AgPausedAsk> {
  const refused: AgInputRefused[] = [];
  const asks = new Map<string, AgPausedAsk>();
  const isUnclear = unclearIn(open);
  const named: unknown = keys;
  if (!Array.isArray(named)) refused.push({ path: ["keys"], code: "malformed" });
  else if (named.length === 0) refused.push({ path: ["keys"], code: "incomplete" });
  else
    named.forEach((key: string, i) => {
      const path = ["keys", i];
      const one = open.find((it) => it.key === key);
      if (one === undefined) return void refused.push({ path, code: "not-open" });
      if (asks.has(key)) return void refused.push({ path, code: "twice" });
      if (!mayHaveRun(one) && !isUnclear(one) && AGAIN.test(one.ask.askId)) return void asks.set(key, one.ask);
      if (one.mayHaveRun !== true) return void refused.push({ path, code: "reply-not-applicable" });
      // An answer names a call too, so a new question would not make clear which of the two it means.
      if (isUnclear(one)) return void refused.push({ path, code: "not-offered" });
      // The old deadline was for the old question, and no run waits for an answer any more.
      const { expiresAt: _, duringRun: __, message, ...ask } = one.ask;
      // Asked a third time, it says why once, and only what is true now.
      const said = typeof message === "string" ? message : "";
      const old = [ASKED_AGAIN, NOT_RUN].find((why) => AGAIN.test(one.ask.askId) && said.startsWith(why));
      const before = said.slice(old?.length ?? 0).trim();
      const why = one.ask.kind === "approval" && hadYes(one) ? ASKED_AGAIN : NOT_RUN;
      asks.set(key, { ...ask, askId: `again-${newId()}`, message: `${why} ${before === "" ? questionFor(one.ask.kind, nameOf?.(one)) : before}` });
    });
  // The person answers what comes in one report as one step, and a step is for one pause.
  if (new Set(open.filter(({ key }) => asks.has(key)).map(({ pause }) => pause)).size > 1) refused.push({ path: ["keys"], code: "two-pauses" });
  if (refused.length > 0) throw new AgInputRefusedError(refused);
  return asks;
}
const AGAIN = /^again-[0-9a-f]{32}$/;
/** For a question that had no words of its own: a client wrote it from the call. */
const questionFor = (kind: AgPausedAsk["kind"], toolName: string | undefined): string => {
  const name = typeof toolName === "string" && toolName.trim() !== "" ? toolName.trim() : undefined;
  if (kind !== "approval") return name === undefined ? "What is your answer now?" : `What is your answer for ${name} now?`;
  return name === undefined ? "Do you want this call to run now?" : `Do you want ${name} to run now?`;
};
/** `randomUUID()` is not there on every page, and a counter could begin again when an older state is loaded. */
const newId = (): string => [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * Reads a set of answers against the open questions, for every package the
 * same: what settles each of them, what is missing, refused and left out. It
 * changes nothing and remembers nothing.
 *
 * A set is complete when each question of one pause has something and nothing
 * is there for another pause: `waiting` is empty then, `pause` names it, and
 * `settled` holds that pause alone. A set for two is refused.
 *
 * **Run nothing while `refused` has an entry.** `settled` still holds the good answers beside a refused one, so that a
 * package can say what it understood; whether all of them go in or none is its caller's to keep, and the answer is none.
 *
 * An answer or a result to a question that is not open, or that two share, is
 * no yes to anything. It never throws, whatever stands in an input. Whether a value or changed arguments fit is the package's
 * to say, and so are the messages.
 *
 * `modes` is there for a converter made with `grantModes: true` ({@link usesGrantModes}) and gives the tool of a question.
 * The answers are then checked against {@link AgHostWord.asks}, and `granted` holds the chosen modes. A package returns
 * that from `answers()` alone, when the whole set goes in.
 *
 * @beta
 */
export function checkAnswerSet<Outcome = unknown>(
  open: readonly AgPendingAsk[],
  given: readonly AgGiven[],
  host: AgHostWord<Outcome>,
  modes?: { toolOf(one: AgPendingAsk): { readonly name: string; readonly serverName?: string | undefined } | undefined },
): Required<AgAnswerCheck> & { settled: ReadonlyMap<string, AgSettledBy<Outcome>>; granted: readonly AgGranted[]; pause?: string } {
  const settled = new Map<string, AgSettledBy<Outcome>>();
  const refused: AgInputRefused[] = [];
  const notApplied: AgInputLeftOut[] = [];
  const started: unknown = (host as AgHostWord | undefined)?.started;
  if (!Array.isArray(started)) refused.push({ path: ["host", "started"], code: "started-missing" });
  if (modes === undefined && host?.asks !== undefined) refused.push({ path: ["host", "asks"], code: "malformed", reason: MODES_ARE_OFF });
  const chosen = new Map<string, AgGranted>();
  /** What a sender or an app wrote where a list belongs. Never a throw: a check can stand in front of everything. */
  const list = (v: unknown, path: AgInputPath): readonly unknown[] => {
    if (v !== undefined && !Array.isArray(v)) refused.push({ path, code: "malformed" });
    return Array.isArray(v) ? v : [];
  };

  const isUnclear = unclearIn(open);
  const byKey = new Map(open.map((one) => [one.key, one]));
  const say = (key: string, path: AgInputPath, what: AgSettledBy<Outcome>): void => {
    if (!byKey.has(key)) refused.push({ path, code: "not-open" });
    // A no says that the tool never ran. Of a call that may have run, nobody can say that.
    else if (!settled.has(key)) settled.set(key, what.by === "denied" && mayHaveRun(byKey.get(key)!) ? { by: "started" } : what);
  };
  list(host?.finished, ["host", "finished"]).forEach((one, i) => {
    const { key, outcome } = (one ?? {}) as { key: string; outcome: Outcome };
    say(key, ["host", "finished", i], { by: "finished", outcome });
  });
  if (Array.isArray(started)) started.forEach((key: string, i) => say(key, ["host", "started", i], { by: "started" }));
  list(host?.deny, ["host", "deny"]).forEach((key, i) => say(key as string, ["host", "deny", i], { by: "denied" }));
  for (const one of open) if (!settled.has(one.key) && !mayHaveRun(one) && isUnclear(one)) settled.set(one.key, { by: "unclear" });

  const take = (path: AgInputPath, named: readonly AgPendingAsk[], what: AgSettledBy<Outcome>, member: string): void => {
    const [one] = named;
    if (one === undefined) return void refused.push({ path: [...path, member], code: "not-open" });
    const before = settled.get(one.key);
    if (named.length > 1 || before?.by === "unclear") return void notApplied.push({ path, reason: UNCLEAR });
    // After a no the call takes no result any more, whether both came together or the no was kept.
    if (what.by === "result" && before?.by === "answer" && before.answer.status !== "resolved") return void refused.push({ path: [...path, member], code: "not-open" });
    if (before?.by === "answer" || before?.by === "result") return void refused.push({ path: [...path, member], code: "twice" });
    if (before !== undefined) return void notApplied.push({ path, reason: HOST_WINS });
    if (mayHaveRun(one)) return void refused.push({ path: [...path, member], code: "not-open" });
    if (what.by === "result" && one.runBy !== "client") return void refused.push({ path: [...path, member], code: "not-open" });
    if (what.by === "answer" && one.runBy === "client" && what.answer.status === "resolved") return void refused.push({ path: [...path, "status"], code: "reply-not-applicable" });
    settled.set(one.key, what);
  };
  list(given, []).forEach((one, g) => {
    if (typeof one !== "object" || one === null || Array.isArray(one)) return void refused.push({ path: [g], code: "malformed" });
    const input = one as AgGiven;
    for (const member of Object.keys(input)) if (!OF_AN_INPUT.has(member)) notApplied.push({ path: [g, member], reason: UNKNOWN });
    list(input.answers, [g, "answers"]).forEach((raw, i) => {
      const path = [g, "answers", i];
      const read = AgHitlAnswer.safeParse(raw);
      if (!read.success) {
        const onANo = read.error.issues.every(({ code, path: at }) => code === "custom" && at.length === 0); // the schema's one rule across members
        return void refused.push({ path: onANo ? [...path, "grantModeId"] : path, code: "malformed" });
      }
      const named = open.filter(({ ask }) => ask.askId === read.data.askId);
      const [one] = named;
      if (one !== undefined && named.length === 1) {
        let { ask } = one;
        let answer = read.data;
        if (modes !== undefined) {
          // An answer that `take` won't use needs no stored question, and a no never does.
          const counts = answer.status === "resolved" && !settled.has(one.key) && !mayHaveRun(one) && one.runBy !== "client";
          const stored = counts ? storedModes(host?.asks, ask) : { modes: [] };
          if (stored !== undefined && "refused" in stored) return void refused.push(stored.refused);
          if (stored === undefined && ask.kind === "approval") return void refused.push({ path, code: "malformed", reason: NO_STORED_ASK });
          const offered = stored?.modes ?? ask.grantModes ?? [];
          ask = { ...ask, grantModes: offered };
          if (!counts) {
            const { grantModeId: _, ...rest } = answer;
            answer = rest;
          }
          const mode = offered.find(({ id }) => id === answer.grantModeId);
          if (mode !== undefined) {
            const tool = modes.toolOf(one);
            if (tool === undefined) notApplied.push({ path: [...path, "grantModeId"], reason: NO_TOOL_NAME });
            else chosen.set(one.key, { key: one.key, askId: ask.askId, toolName: tool.name, ...(tool.serverName !== undefined ? { serverName: tool.serverName } : {}), ...(ask.toolCallId !== undefined ? { toolCallId: ask.toolCallId } : {}), mode: { ...mode } });
          }
        }
        const fits = validateHitlAnswer(ask, answer);
        if (!fits.ok) {
          const member = fits.code.startsWith("grant-mode-") ? ["grantModeId"] : fits.code === "request-state-mismatch" ? ["requestState"] : [];
          return void refused.push({ path: [...path, ...member], code: "malformed" });
        }
      }
      // Such a member can change what a yes means, so the host hears of it.
      for (const member of Object.keys(raw as object)) if (!Object.hasOwn(AgHitlAnswer.shape, member)) notApplied.push({ path: [...path, member], reason: UNKNOWN });
      take(path, named, { by: "answer", answer: read.data, path }, "askId");
    });
    list(input.results, [g, "results"]).forEach((raw, i) => {
      const path = [g, "results", i];
      const read = AgInputToolResult.safeParse(raw);
      if (!read.success) return void refused.push({ path, code: "malformed" });
      take(path, open.filter(({ ask }) => ask.toolCallId === read.data.toolCallId), { by: "result", result: read.data, path }, "toolCallId");
    });
  });
  // The no to an unclear question comes by itself, so it says nothing of which pause is meant.
  const meant = new Set(open.filter(({ key }) => settled.has(key) && settled.get(key)!.by !== "unclear").map(({ pause }) => pause));
  if (meant.size > 1) refused.push({ path: [], code: "two-pauses" });
  const [pause] = meant;
  if (meant.size === 1) for (const one of open) if (one.pause !== pause) settled.delete(one.key);
  const missing = open.filter(({ key }) => !settled.has(key)).map(inPublic);
  const granted = [...chosen.values()].filter(({ key }) => settled.get(key)?.by === "answer");
  return { settled, refused, notApplied, missing, granted, waiting: meant.size === 1 ? missing.filter((one) => one.pause === pause) : missing, ...(meant.size === 1 && pause !== undefined ? { pause } : {}) };
}
