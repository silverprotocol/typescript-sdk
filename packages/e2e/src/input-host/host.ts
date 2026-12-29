// A SAMPLE HOST for the input side of AgJSON: how a server can keep the record of inputs, answer each with a receipt,
// and hand each to a framework at most once. It is an example for tests. It has no transport and no real framework,
// and it is part of no published package.
//
// How it is built:
//   - One record for each conversation, and every step is one conditional write of it (store.ts).
//   - Every record names the server that works on it. A server touches the work of another only if that one is gone.
//   - An input is marked begun, with its turn, in one write BEFORE the framework hears of it.
//   - `faults` breaks one rule by its name. The tests use it to show that each case can fail.
import { validateHitlAnswer } from "@silverprotocol/core";
import { canonical, check, type Abilities, type Answer, type Input, type Message, type Path, type Rejection, type Result } from "./check.js";
import type { Framework, Listener, Words } from "./framework.js";
import { NAMES, type Fault, type Faults } from "./names.js";
import { Died, type Store } from "./store.js";

/** The conversation was deleted while an input was on its way: nothing goes on, and there is no receipt. */
export class Gone extends Error {}

export interface StoppedEntry {
  inputId: string;
  running?: boolean;
  [NAMES.takenBack]?: true;
}

export interface Receipt {
  inputId?: string;
  status: "accepted" | "held" | "duplicate" | "rejected";
  rejection?: Rejection;
  notApplied?: { path: Path }[];
  stopped?: StoppedEntry[];
}

/** One entry of `input.update`, the host's report on how things stand for an input. */
export interface Standing {
  inputId: string;
  [NAMES.reportNumber]: number;
  turnIds?: string[];
  running?: { id: string; toolCallId: string }[];
  [NAMES.read]?: boolean;
  /** Missing while a question waits to be sent: readers could not answer it yet. */
  asks?: { askId: string }[];
}

type InputState = "taken" | "held" | "kept" | "begun" | "applied" | "stopped";

export interface InputRecord {
  slot: string;
  inputId: string;
  kind: Input["kind"];
  submitter: string;
  body: string;
  state: InputState;
  server: string;
  order: number;
  report: number;
  turnIds: string[];
  /**
   * The id of the turn that would tell its sender that nobody knows what became of it. It is drawn with the mark
   * "begun", so that two servers that both take over write the same turn, and only one of them can.
   */
  errorTurnId?: string;
  /** The inputs that were handed over in one step with this one. */
  together?: string[];
  /** How often it was handed to the framework. */
  handOvers: number;
  /** An answer for a tool that waits while its run goes on: it opens no turn of its own. */
  during?: true;
  /** For a message into a run: how often the run had paused or ended when it was taken. */
  into?: number;
  /** The turn that was running then. */
  intoTurn?: string;
  /** It was taken, and the framework never got it. */
  notRead?: boolean;
  /** The framework said that a model has read it. */
  read?: boolean;
  names?: string;
  input?: Input;
  takenBack?: boolean;
  endedWithoutTurn?: boolean;
  runs?: string[];
  stopped?: StoppedEntry[];
}

export interface Ask {
  askId: string;
  callId: string;
  state: "pending" | "answered" | "ended";
  /** The inputs of the turn that asked it. */
  heldBy: string[];
  /** The delivery it was sent in, or waits to be sent in. The run can have a newer one by now. */
  invoke: number;
  token?: string;
  message?: string;
  reason?: string;
  /** Its tool waits for the answer while the run goes on. */
  duringRun?: true;
  grantModes?: { id: string; label: string }[];
  /** The last turn that named it. */
  shownIn?: string;
}

export interface Call {
  callId: string;
  ran: "no" | "started" | "done";
  approved?: boolean;
  /** The framework gave it a question id that another waiting call has already. */
  sharesAskId?: string;
  /** It was handed over, and then the run ended without a word about it: nobody can say whether it ran. */
  unknown?: boolean;
  /** The framework said that it starts, and this was written before it did anything. */
  begun?: true;
  /** It had its yes, and by the record it had not begun when the server stopped: the person is asked again. */
  didNotRun?: true;
  /** A person refused it before the server stopped. The framework gets that no, and nobody is asked again. */
  refused?: true;
  /** The model has been told that nobody knows whether it ran. */
  told?: true;
  /** The model has yet to be told so, in whatever the framework gets next. */
  owed?: true;
  /** The framework left it to the caller: it asked nobody, and waits for the result. */
  left?: true;
  /** What the host's client gave as its result. The framework gets that, and no yes or no. */
  result?: string;
  /** Its server died while it ran and the run waited: "yes", or "perhaps" if the framework cannot say. */
  lost?: "yes" | "perhaps";
}

export interface RunRecord {
  runId: string;
  server: string;
  state: "running" | "waiting" | "ended";
  stopped: boolean;
  /** The framework has been given what the latest turn is for. Before that it does not know the run, or still waits. */
  handed: boolean;
  /** The inputs its latest turn lists. */
  inputs: string[];
  /** Inputs whose answers wait for the other answers of the pause. */
  kept: string[];
  everyInput: string[];
  asks: Ask[];
  calls: Call[];
  /** The framework's own ids of messages, and the inputs they came with. */
  messages: { messageId: string; inputId: string; doubtful?: boolean }[];
  /**
   * The turn that is open for it, or the last one that was. The id is drawn and written in the same step as the mark
   * "begun", and again in the step in which the framework opens another turn: so after a death the host looks up this
   * one turn, and does not have to guess which of the stored turns belongs to which hand-over.
   */
  turnId: string;
  /** The turn that the latest hand-over opened. */
  firstTurnId: string;
  invoke: number;
  /** How often it has paused or ended. */
  breaks: number;
  /** No run of the framework: a question that the host asks for itself. It is a pause of its own. */
  own?: true;
  /** It has its error turn, and the framework has yet to be asked to stop it. */
  toStop?: boolean;
}

interface TurnRecord {
  turnId: string;
  inputIds: string[];
  /** Messages handed into the running turn. The turn's own list does not change. */
  joined: string[];
  state: "open" | "paused" | "closed";
}

export interface Conversation {
  threadId: string;
  inputs: InputRecord[];
  runs: RunRecord[];
  turns: TurnRecord[];
  /** Inputs of turns that were removed to shorten the conversation. */
  removed: string[];
  /** The ids of those turns. An id stays used, or a slow server would write its error turn a second time. */
  removedTurnIds: string[];
  /** What readers got, in this order. */
  events: Sent[];
  /** The delivery that is going on: it began and its turn has not closed. Nothing else may come in between. */
  delivering?: number;
  /** What waits until that delivery is over. */
  waiting: Sent[];
  /** With one run at a time: the run that has the place. */
  place?: string;
  count: number;
}

interface Sent {
  invoke: number;
  event: Record<string, unknown>;
}

export type Point = "looked" | "taken" | "judged" | "begun" | "handed over" | "drawn" | "told";

export interface HostOptions {
  store: Store<Conversation>;
  framework: Framework;
  /** The name of this server process, a new one at every start. */
  server?: string;
  /** How the platform tells that a server process is gone. */
  isGone?: (server: string) => boolean;
  /** The host's own rule for who may act on an input. */
  mayAct?: (submitter: string, owner: string) => boolean;
  oneRunAtATime?: boolean;
  tokens?: boolean;
  /** The calls that this host's client runs, by the host's own word. For these alone it takes a result where a question names the call. */
  clientCalls?: readonly string[];
  /** Whether readers get `input.update`. A host without it tells a sender by a turn what a report would have said. */
  reports?: boolean;
  settings?: string[];
  /** Whom the host tells, beside the receipt, why something is not open. It is the host's own rule, and off by default. */
  knows?: (submitter: string) => boolean;
  /** How the host serves answers of the earlier revision. Without it, it refuses them for their kind. */
  earlier?: Earlier;
  faults?: Fault[];
}

/** An answer of the earlier revision names a question and no input. */
export interface Earlier {
  /**
   * When it finds its question: each question id is open exactly once among what the sender may act on, or exactly one
   * open input has all of them open.
   */
  applies: "each id open once" | "one open input";
  /**
   * What keeps it from another question under the same id: nothing, question ids of the host's own that never come
   * twice, or a refusal of an id that more than one input, or more than one question, has had. A token is `tokens`.
   */
  guard: "none" | "own ids" | "one input ever" | "one question ever";
}

/** What a step decided, and what has to happen after it was written. */
type Verdict =
  | { rejection: Rejection }
  | { status: "held" }
  | { status: "accepted"; handOver: () => HandOver };

/** How a hand-over went. `text` is the framework's own error text. */
type HandOver = { went: "well"; turnId?: string } | { went: "nowhere" } | { went: "too late" } | { went: "wrong"; text: string };

const NOT_OPEN: Rejection = { class: "not-open" };
const NOT_NOW: Rejection = { class: NAMES.notNow };
const LOST = "the server stopped; it is not known whether this input was used";
const FAILED = "the agent failed; it is not known whether this input was used";
const GONE = "the agent no longer waits for all of these answers; none of them was handed over";
const NOT_HANDED_OVER = "the run paused or ended first; the agent did not get this message";
/** What a person reads before the words of a question that comes again. */
export const ASKED_AGAIN = "The server stopped, and by its record this call did not run. It was approved before.";
const PAUSE_ENDED = "the questions were closed before all were answered; this answer was not used";
/** The code of an error turn that the host writes itself: the input reached no framework, or nobody knows how far it came. */
const CODES: Record<string, string> = {
  [LOST]: NAMES.endUnknown,
  [FAILED]: NAMES.endUnknown,
  [GONE]: NAMES.notApplied,
  [PAUSE_ENDED]: NAMES.notApplied,
  [NOT_HANDED_OVER]: NAMES.notApplied,
};

export class Host implements Listener {
  readonly server: string;
  readonly #store: Store<Conversation>;
  readonly #framework: Framework;
  readonly #isGone: (server: string) => boolean;
  readonly #mayAct: (submitter: string, owner: string) => boolean;
  readonly #knows: (submitter: string) => boolean;
  readonly #oneRunAtATime: boolean;
  readonly #tokens: boolean;
  readonly #reports: boolean;
  readonly #clientCalls: ReadonlySet<string>;
  readonly #earlier: Earlier | undefined;
  readonly #able: Abilities;
  readonly #faults: Faults;
  /** Only for a fault: what the host leaves until after the receipt. */
  afterReceipt: (() => void) | undefined;
  /** Only for a fault: the runs that it saw open at its last look. */
  readonly #sawOpen = new Set<string>();
  /** Only for a fault: the conversations that were deleted. */
  readonly #deleted = new Map<string, Conversation>();
  /** Only for a fault: the settings of the last run. */
  #lastSettings: [string, unknown][] = [];
  /** Only for a fault: a look that is older than the step that uses it. */
  #sawFreePlace = false;

  constructor(options: HostOptions) {
    this.#store = options.store;
    this.#framework = options.framework;
    this.server = options.server ?? "server-1";
    this.#isGone = options.isGone ?? (() => false);
    this.#mayAct = options.mayAct ?? ((submitter, owner) => submitter === owner);
    this.#knows = options.knows ?? (() => false);
    this.#oneRunAtATime = options.oneRunAtATime ?? false;
    this.#reports = options.reports ?? true;
    this.#clientCalls = new Set(options.clientCalls);
    this.#faults = new Set(options.faults ?? []);
    const unguarded = this.#has("serves the earlier revision without a guard");
    this.#earlier = options.earlier !== undefined && unguarded ? { ...options.earlier, guard: "none" } : options.earlier;
    this.#tokens = options.tokens === true && !unguarded;
    this.#able = {
      implemented: ["messages", "answers", "run", "target", "intoInputId"],
      settings: options.settings ?? [],
      interject: !options.framework.manners.keepsMessages || this.#faults.has("hands over what it cannot take back"),
      beside: !options.framework.manners.answersAlone || this.#faults.has("hands over what the framework does not take together"),
      audio: !options.framework.manners.noAudio,
      earlier: options.earlier !== undefined,
      faults: this.#faults,
    };
    options.framework.listen(this);
  }

  // ---------------------------------------------------------------- reading

  conversation(threadId: string): Conversation | undefined {
    return this.#store.get(this.#key(threadId));
  }

  /** The run whose latest turn lists this input. An answer opens a turn of its own, and from then on names the run. */
  runOf(threadId: string, inputId: string): RunRecord | undefined {
    const conversation = this.conversation(threadId);
    return conversation === undefined ? undefined : findRun(conversation, inputId);
  }

  /** Held, running, or waiting on a question. */
  isOpen(threadId: string, inputId: string): boolean {
    const conversation = this.conversation(threadId);
    return conversation !== undefined && this.#isOpen(conversation, inputId);
  }

  // ---------------------------------------------------------------- one input

  submit(raw: unknown, submitter = "ann"): Receipt {
    const delivery = this.take(raw, submitter);
    let step = delivery.next();
    while (!step.done) step = delivery.next();
    return step.value;
  }

  /** The same, in parts: a test can leave a delivery at a point and let others overtake it. */
  *take(raw: unknown, submitter: string): Generator<Point, Receipt, void> {
    const checked = check(raw, this.#able);
    if ("rejection" in checked) {
      if (this.#has("keeps the record of a refused delivery")) this.#keepRefused(raw, submitter);
      return receipt(idOf(raw), "rejected", { rejection: checked.rejection });
    }
    const { input, notApplied } = checked;
    const threadId = input.threadId;

    if (this.#has("judges the token before the repeat") && this.#carriesUsedToken(input)) {
      return receipt(input.inputId, "rejected", { rejection: NOT_OPEN });
    }
    const stale = this.#has("reads, then writes") ? this.conversation(threadId) : undefined;
    yield "looked";
    const taken = this.#take(raw, input, submitter, stale);
    if ("status" in taken) return taken;
    yield "taken";

    const before = this.#has("reads, then closes") ? this.conversation(threadId) : undefined;
    const free = !(this.conversation(threadId)?.runs ?? []).some(isLive);
    yield "judged";
    this.#sawFreePlace = this.#has("looks for a run first") && free;
    const verdict = this.#judge(threadId, taken, before);
    if ("rejection" in verdict) {
      const why = this.#has("says why in the receipt") ? this.#why(input) : undefined;
      return receipt(input.inputId, "rejected", { rejection: { ...verdict.rejection, ...(why === undefined ? {} : { message: why }) } });
    }
    if (verdict.status === "held") {
      this.#beginHeld(threadId);
      return receipt(taken.inputId, "held", { notApplied });
    }
    yield "begun";
    const went = verdict.handOver();
    yield "handed over";
    const stopped = this.#finish(threadId, taken.inputId, went);
    this.#beginHeld(threadId);
    return receipt(taken.inputId, "accepted", { notApplied, stopped });
  }

  /**
   * Why something is not open, for a sender whom the host knows, and beside the receipt: that one is the same for
   * everybody and for every reason. Anybody else learns nothing.
   */
  explain(raw: unknown, submitter = "ann"): string | undefined {
    if (!this.#knows(submitter) && !this.#has("tells anybody why")) return undefined;
    const checked = check(raw, this.#able);
    return "input" in checked ? this.#why(checked.input) : undefined;
  }

  #why(input: Input): string {
    const conversation = this.conversation(input.threadId);
    const record = input.forInputId === undefined || conversation === undefined ? undefined : this.#find(conversation, input.forInputId);
    if (record === undefined) return "no such input";
    return conversation !== undefined && this.#isOpen(conversation, record.inputId) ? "it is somebody else's" : "it has ended";
  }

  /** Only for a fault. */
  #keepRefused(raw: unknown, submitter: string): void {
    const taken = this.#take(raw, raw as Input, submitter, undefined);
    if (!("status" in taken)) this.#step(taken.input?.threadId ?? "", (conversation) => this.#mark(conversation, taken.inputId, "applied"));
  }

  /** Step one: is this the first delivery of its id? Decided before anything else is judged, a token included. */
  #take(raw: unknown, input: Input, submitter: string, stale: Conversation | undefined): InputRecord | Receipt {
    let out: InputRecord | Receipt | undefined;
    let clears = false;
    const threadId = input.threadId;
    this.#store.change(this.#key(threadId), (row) => {
      const known = this.#has("opens a conversation per delivery") ? undefined : row;
      const conversation = known ?? newConversation(threadId);
      const seen = this.#has("reads, then writes") ? stale : conversation;
      const inputId = input.inputId ?? `host-${next(conversation)}`;
      const slot = this.#slot(threadId, inputId);
      const body = this.#body(raw);
      const old = seen?.inputs.find((record) => record.slot === slot);
      if (old !== undefined && !this.#countsAsNone(old)) {
        out = this.#repeat(old, inputId, body, submitter);
        clears = out.status === "rejected" && this.#has("clears the record of an input when it refuses a delivery of it");
        if (!clears) return undefined;
        conversation.inputs = conversation.inputs.filter((record) => record !== old);
        return conversation;
      }
      conversation.inputs = conversation.inputs.filter((record) => record.slot !== slot);
      const record: InputRecord = {
        slot,
        inputId,
        kind: input.kind,
        submitter,
        body,
        state: "taken",
        server: this.server,
        order: next(conversation),
        report: 0,
        turnIds: [],
        handOvers: 0,
        input,
      };
      const names = input.forInputId ?? input.intoInputId;
      if (names !== undefined) record.names = names;
      this.#add(conversation, record);
      out = record;
      return conversation;
    });
    if (out === undefined) throw new Gone();
    return out;
  }

  /** A delivery that a dead server never decided counts as none, or its repeats would wait for ever. */
  #countsAsNone(old: InputRecord): boolean {
    if (this.#has("keeps no record")) return true;
    if (this.#has("counts an undecided delivery of a dead server")) return false;
    return old.state === "taken" && old.server !== this.server && this.#isGone(old.server);
  }

  #repeat(old: InputRecord, inputId: string, body: string, submitter: string): Receipt {
    const sameSender = old.submitter === submitter || this.#has("trusts the sender");
    const sameBody = old.body === body || this.#has("compares ids only");
    if (!sameSender || !sameBody) return receipt(inputId, "rejected", { rejection: { class: "id-reused" } });
    // The first delivery can still be refused, so "duplicate" would not be true yet.
    if (old.state === "taken" && !this.#has("answers before the first is decided")) {
      return receipt(inputId, "rejected", { rejection: NOT_NOW });
    }
    const stopped = this.#has("forgets the list of a stop") ? undefined : old.stopped;
    return receipt(inputId, "duplicate", { stopped });
  }

  /** Step two: what becomes of the input. Judging, deciding and marking are one write. */
  #judge(threadId: string, taken: InputRecord, before: Conversation | undefined): Verdict {
    return this.#step(threadId, (now) => {
      const conversation = before ?? now;
      if (before !== undefined) Object.assign(now, before);
      const record = this.#mine(conversation, taken);
      const input = record.input;
      if (input === undefined) throw new Gone();
      const verdict = this.#decide(conversation, record, input);
      if ("rejection" in verdict && !this.#has("keeps the record of a refused delivery")) conversation.inputs = conversation.inputs.filter((other) => other !== record);
      if ("rejection" in verdict && this.#has("drops kept answers when it refuses an input")) this.#dropKept(conversation);
      return verdict;
    });
  }

  /** Only for a fault. */
  #dropKept(conversation: Conversation): void {
    for (const run of conversation.runs) {
      if (run.state !== "waiting") continue;
      for (const ask of run.asks) if (ask.state === "answered") ask.state = "pending";
      for (const call of run.calls) if (call.ran === "no") delete call.approved;
      run.kept = [];
    }
  }

  #decide(conversation: Conversation, record: InputRecord, input: Input): Verdict {
    if (input.kind === "stop") return this.#decideStop(conversation, record, input);
    if (input.earlier) return this.#decideEarlier(conversation, record, input, input.answers ?? []);
    // Only a host with a fault comes here with an answer that names no input.
    if (record.names === undefined && input.answers !== undefined) return this.#decideEarlier(conversation, record, input, input.answers);
    if (record.names === undefined) return this.#decideNew(conversation, record);
    const run = this.#named(conversation, record.names, input);
    const reaches = this.#mayReach(conversation, record.submitter, record.names) || this.#has("matches an answer by its question's id alone");
    if (run === undefined || !reaches) return { rejection: NOT_OPEN };
    if (input.kind === "interject") return this.#decideInterject(conversation, record, input, run);
    return this.#decideAnswers(conversation, record, input, run);
  }

  /**
   * The run of the input that this one names. Two runs of a conversation can ask under one question id, so the id of a
   * question says nothing about the run.
   */
  #named(conversation: Conversation, inputId: string, input: Input): RunRecord | undefined {
    const askIds = (input.answers ?? []).map((answer) => answer.askId);
    const asked = conversation.runs.filter((run) => run.asks.some((ask) => askIds.includes(ask.askId)));
    if (this.#has("matches an answer by its question's id alone")) return asked.find((run) => run.state === "waiting") ?? findRun(conversation, inputId);
    if (this.#has("takes the first run that asked under the question's id")) return asked[0] ?? findRun(conversation, inputId);
    if (this.#has("knows a turn by its first input only")) return findLast(conversation.runs, (run) => isLive(run) && run.inputs[0] === inputId);
    if (this.#has("takes any input that the run ever had")) return findLast(conversation.runs, (run) => isLive(run) && run.everyInput.includes(inputId));
    // A question of the host's own can wait beside those of a run, for the same input.
    const holds = (run: RunRecord) => openFor(run, inputId).some((ask) => askIds.includes(ask.askId));
    return findLast(conversation.runs, (run) => isLive(run) && holds(run)) ?? findRun(conversation, inputId);
  }

  // ---------------------------------------------------------------- a new message

  #decideNew(conversation: Conversation, record: InputRecord): Verdict {
    const asking = conversation.runs.some((run) => isLive(run) && hasQuestion(run));
    if (asking && !this.#has("starts beside an open question")) return { rejection: NOT_NOW };
    if (!this.#hasPlace(conversation)) {
      record.state = "held";
      this.#report(conversation, [record.inputId]);
      return { status: "held" };
    }
    return this.#begin(conversation, record);
  }

  /** One run at a time: the conversation has one place, and taking it is part of the step that begins the run. */
  #hasPlace(conversation: Conversation): boolean {
    if (!this.#oneRunAtATime || conversation.place === undefined) return true;
    return this.#sawFreePlace;
  }

  #begin(conversation: Conversation, record: InputRecord): Verdict {
    const runId = `run ${next(conversation)} of ${conversation.threadId}`;
    const input = record.input;
    const run: RunRecord = {
      runId,
      server: this.server,
      state: "running",
      stopped: false,
      handed: false,
      inputs: [],
      kept: [],
      everyInput: [],
      asks: [],
      calls: [],
      messages: [],
      turnId: "",
      firstTurnId: "",
      invoke: 0,
      breaks: 0,
    };
    conversation.runs.push(run);
    if (this.#oneRunAtATime) conversation.place = runId;
    record.server = this.server;
    if (!this.#has("marks after the hand-over")) this.#begun(conversation, record);
    this.#openForHandOver(conversation, run, [record.inputId]);
    // Only a `start` has settings. On another kind the receipt has named the member as not applied.
    const wanted = input?.kind === "start" ? Object.entries(input.run ?? {}) : [];
    const settings = wanted.filter(([name]) => this.#able.settings.includes(name) || this.#has("applies any setting"));
    // A setting holds for the runs of its input, and for no other.
    if (this.#has("keeps the settings of an earlier input")) settings.unshift(...this.#lastSettings);
    this.#lastSettings = settings;
    const owed = conversation.runs.flatMap((other) => other.calls).filter((call) => call.owed === true);
    for (const call of owed) wasTold(call);
    const messages = [...(this.#has("tells the model nothing of a call that may have run") ? [] : owed.map(statement)), ...(input?.messages ?? [])];
    const start = () => {
      this.#framework.settle(runId, this.server);
      this.#framework.start(runId, messages, Object.fromEntries(settings));
    };
    return { status: "accepted", handOver: () => this.#handOver(conversation.threadId, runId, record.inputId, start) };
  }

  /** The oldest held input begins when the place is free. Its sender was told `held` and does not send it again. */
  #beginHeld(threadId: string): void {
    if (this.#has("skips what it holds")) return;
    let begun: { record: InputRecord; verdict: Verdict } | undefined;
    this.#store.change(this.#key(threadId), (conversation) => {
      if (conversation === undefined || !this.#hasPlace(conversation)) return undefined;
      const held = conversation.inputs.filter((record) => record.state === "held").sort((a, b) => a.order - b.order);
      const record = held[0];
      if (record === undefined || conversation.runs.some(isLive)) return undefined;
      begun = { record, verdict: this.#begin(conversation, record) };
      return conversation;
    });
    if (begun === undefined || !("handOver" in begun.verdict)) return;
    this.#finish(threadId, begun.record.inputId, begun.verdict.handOver());
  }

  // ---------------------------------------------------------------- answers

  /** Answers come one by one. Each is kept, and all are handed over together when every question of the pause has one. */
  #decideAnswers(conversation: Conversation, record: InputRecord, input: Input, run: RunRecord): Verdict {
    if (run.stopped) return { rejection: NOT_OPEN };
    const answers = input.answers ?? [];
    const matches = answers.map((answer) => run.asks.filter((ask) => ask.askId === answer.askId && this.#fits(ask, answer.token)));
    // A tool's question from inside belongs to the turn that asked it, also when the run has a later turn by now.
    const isOther = (ask: Ask) => ask.duringRun === true && record.names !== undefined && !ask.heldBy.includes(record.names);
    const results = (input.results ?? []).map((result) => ({ result, waits: this.#waitsForResult(run, result.toolCallId) }));
    if (results.some(({ waits }) => waits === undefined) || new Set(results.map(({ result }) => result.toolCallId)).size < results.length) return { rejection: NOT_OPEN };
    const good = matches.every((asks) => asks.length === 1 && !asks.some(isOther));
    if (!good && !this.#has("drops a late answer silently")) return { rejection: NOT_OPEN };
    // A tool that waits inside its call waits for its own answer and for no other. It is no part of the pause, so one
    // input cannot answer both.
    const asks = matches.flat();
    const isInside = asks.some((ask) => ask.duringRun) && !this.#has("makes an answer wait that a running tool waits for");
    if (isInside && !asks.every((ask) => ask.duringRun)) return { rejection: NOT_OPEN };
    // The step can still ask more, so nobody knows yet which answers complete the pause.
    if (run.state === "running" && !isInside && !this.#has("takes an answer before the step ends")) return { rejection: NOT_NOW };
    // An answer has to fit its question. That is judged now and not at the hand-over, and one that does not fit refuses
    // the whole input: nothing of it is kept.
    const wrong = answers.findIndex((answer, index) => matches[index]?.[0] !== undefined && !fits(matches[index][0], answer));
    if (wrong >= 0 && !this.#has("checks an answer at the hand-over only")) {
      if (this.#has("keeps the good answers of an input that it refuses")) for (const [index, asks] of matches.entries()) if (index !== wrong) for (const ask of asks) Object.assign(callOf(run, ask.callId), { approved: true }) && (ask.state = "answered");
      const member = this.#has("names the answer and not its member") ? [] : [wrongMember(matches[wrong]![0]!, answers[wrong]!)];
      return { rejection: { class: "malformed", path: ["answers", wrong, ...member] } };
    }
    const waitsForPause = run.state === "waiting" && this.#has("keeps the yes for a tool that waits inside until the pause is complete");
    if (isInside && !waitsForPause) return this.#replyInside(conversation, record, input, run, asks);
    const byResult = this.#has("hands nothing over although its client gave the result") ? [] : results.map(({ waits }) => waits);
    const left: unknown[] = this.#pauseOf(conversation, run).filter((ask) => ask.state === "pending" && !ask.duringRun && !matches.some((asks) => asks.includes(ask)) && !byResult.includes(ask));
    // A call that the framework left to the caller waits like a question, but nobody has to ask about it.
    const waitsForAsk = this.#has("waits for a question before it hands over the result of an open call");
    left.push(...run.calls.filter((call) => call.left && call.result === undefined && (waitsForAsk || !results.some(({ waits }) => waits === call))));
    if (left.length > 0 && input.messages !== undefined) return { rejection: NOT_NOW };
    // Only a host with a fault comes here with a message that its framework does not take beside answers.
    if (!this.#able.beside && input.messages !== undefined) return { rejection: { class: "not-implemented", path: ["messages"] } };

    for (const [index, answer] of answers.entries()) {
      const ask = matches[index]?.[0];
      if (ask === undefined) continue;
      ask.state = "answered";
      // A decision belongs to the call, not to the question.
      const approved = answer.status === "resolved" || this.#has("takes any answer as a yes");
      callOf(run, ask.callId).approved = approved;
    }
    for (const { result, waits } of results) {
      if (waits !== undefined && "askId" in waits) waits.state = "answered";
      Object.assign(callOf(run, result.toolCallId), { approved: false, result: textOf(result) });
    }
    record.state = "kept";
    run.kept.push(record.inputId);
    if (left.length > 0 && !this.#has("goes on with some answers")) {
      this.#report(conversation, [...this.#served(run), record.inputId]);
      return { status: "held" };
    }
    return this.#goOn(conversation, record, run, input.messages);
  }

  /**
   * What a result settles: a call that the framework left to the caller, or the question that names a call which this
   * host's client runs. For any other call a result finds nothing open.
   */
  #waitsForResult(run: RunRecord, toolCallId: string): Ask | Call | undefined {
    const call = run.calls.find((other) => other.callId === toolCallId && other.left === true && other.result === undefined);
    if (call !== undefined) return call;
    if (!this.#clientCalls.has(toolCallId) && !this.#has("takes a client's result for a call that its client does not run")) return undefined;
    return run.asks.find((ask) => ask.callId === toolCallId && (ask.state === "pending" || this.#has("takes a client's result after a no")) && !ask.duringRun);
  }

  /** The questions of one pause: those that this run waits for. A question of the host's own is a pause of its own. */
  #pauseOf(conversation: Conversation, run: RunRecord): Ask[] {
    const others = conversation.runs.filter((other) => other !== run && other.state === "waiting").flatMap((other) => other.asks);
    if (this.#has("waits for every open question")) return [...run.asks, ...others];
    if (!this.#has("takes the questions that one turn names for one pause")) return run.asks;
    const shown = new Set(run.asks.map((ask) => ask.shownIn));
    return [...run.asks, ...others.filter((ask) => ask.shownIn !== undefined && shown.has(ask.shownIn))];
  }

  /**
   * The tool waits inside, also while other calls of the run wait for a person. So nothing is kept and no turn is opened:
   * the answer goes to the tool at once and joins the run's turn.
   */
  #replyInside(conversation: Conversation, record: InputRecord, input: Input, run: RunRecord, asks: Ask[]): Verdict {
    if (input.messages !== undefined) return { rejection: NOT_NOW };
    const replies = (input.answers ?? []).map((answer, index) => ({ callId: asks[index]?.callId ?? "", approved: answer.status === "resolved" }));
    for (const ask of asks) ask.state = "answered";
    for (const { callId, approved } of replies) Object.assign(callOf(run, callId), { approved, ran: "started" });
    this.#begun(conversation, record);
    record.during = true;
    record.handOvers += 1;
    conversation.turns.find((other) => other.turnId === run.turnId)?.joined.push(record.inputId);
    record.turnIds.push(run.turnId);
    this.#report(conversation, [...this.#served(run), record.inputId]);
    const give = () => {
      for (const { callId, approved } of replies) this.#framework.reply(run.runId, callId, approved);
    };
    return { status: "accepted", handOver: () => this.#handOver(conversation.threadId, run.runId, record.inputId, give) };
  }

  /** An answer of the earlier revision: the host looks for the question, because the answer names no input. */
  #decideEarlier(conversation: Conversation, record: InputRecord, input: Input, answers: Answer[]): Verdict {
    const askIds = answers.map((answer) => answer.askId);
    if (askIds.length === 0) return { rejection: NOT_OPEN };
    const everyAsk = conversation.runs.flatMap((run) => run.asks);
    for (const askId of askIds) {
      const had = everyAsk.filter((ask) => ask.askId === askId);
      if (this.#earlier?.guard === "one question ever" && had.length > 1) return { rejection: NOT_OPEN };
      if (this.#earlier?.guard === "one input ever" && new Set(had.flatMap((ask) => ask.heldBy)).size > 1) return { rejection: NOT_OPEN };
    }
    const isOpenIn = (run: RunRecord, askId: string) => run.asks.some((ask) => ask.askId === askId && ask.state === "pending");
    const reached = conversation.runs.filter(isLive).flatMap((run) => {
      return run.inputs.filter((inputId) => this.#mayReach(conversation, record.submitter, inputId)).map((inputId) => ({ run, inputId }));
    });
    const withAll = reached.filter(({ run }) => askIds.every((askId) => isOpenIn(run, askId)));
    const open = [...new Set(reached.map(({ run }) => run))];
    const once = askIds.every((askId) => open.filter((run) => isOpenIn(run, askId)).length === 1);
    const found = withAll[0];
    if (found === undefined || !(this.#earlier?.applies === "one open input" ? withAll.length === 1 : once)) return { rejection: NOT_OPEN };
    record.names = found.inputId;
    return this.#decideAnswers(conversation, record, input, found.run);
  }

  #fits(ask: Ask, token: string | undefined): boolean {
    if (ask.state !== "pending") return false;
    return ask.token === undefined || ask.token === token || this.#has("ignores the token");
  }

  /**
   * The host asks something for itself, about an input that has a turn. No run of the framework waits for the answer. The
   * question gets a paused turn of its own.
   */
  askOwn(threadId: string, inputId: string, askId: string): void {
    this.#step(threadId, (conversation) => {
      const runId = `own ${next(conversation)} of ${threadId}`;
      const run: RunRecord = {
        runId, server: this.server, state: "waiting", stopped: false, handed: true, inputs: [inputId], kept: [], everyInput: [inputId], asks: [],
        calls: [], messages: [], turnId: "", firstTurnId: "", invoke: 0, breaks: 1, own: true,
      };
      conversation.runs.push(run);
      this.#openTurn(conversation, run, [inputId]);
      this.#putAsk(conversation, run, { askId, callId: askId, state: "pending", heldBy: [inputId], invoke: run.invoke });
      this.#closeTurn(conversation, run, "paused", pausedBy(run.asks));
      this.#report(conversation, [inputId]);
    });
  }

  #goOn(conversation: Conversation, record: InputRecord, run: RunRecord, messages: Message[] | undefined): Verdict {
    if (run.own) {
      run.kept = [];
      this.#begun(conversation, record);
      record.turnIds.push(run.turnId);
      this.#endRun(conversation, run, undefined);
      this.#report(conversation, [record.inputId]);
      return { status: "accepted", handOver: () => ({ went: "well" }) };
    }
    const inputs = run.kept;
    const before = this.#served(run);
    run.kept = [];
    run.state = "running";
    run.handed = false;
    run.server = this.server;
    for (const inputId of inputs) this.#mark(conversation, inputId, "begun");
    record.together = inputs;
    // "started" is written before the framework hears of it: after a crash a call may have run, it never counts as not run.
    const decided = run.calls.filter((call) => call.approved !== undefined && call.ran === "no");
    for (const call of decided) call.ran = call.result === undefined ? "started" : "done";
    // Readers see the list without the answered questions, and right after it the turn that goes on with them.
    if (!this.#has("empties the list after the turn began")) this.#report(conversation, before);
    this.#openForHandOver(conversation, run, inputs);
    if (this.#has("empties the list after the turn began")) this.#report(conversation, before);
    const calls = structuredClone(decided);
    for (const call of decided) if (mayHaveRun(call)) wasTold(call);
    for (const call of decided) delete call.didNotRun;
    // A tool that was lost while others waited is none that the framework asks about again. Its word goes beside the answers.
    const owed = this.#able.beside ? run.calls.filter((call) => call.owed === true) : [];
    const about = this.#has("tells the model nothing of a call that may have run") ? [] : owed.map(statement);
    for (const call of owed) wasTold(call);
    const beside = messages === undefined && about.length === 0 ? undefined : [...about, ...(messages ?? [])];
    const asked = decided.map((call) => call.callId).filter((callId) => run.asks.some((ask) => ask.callId === callId && ask.state === "answered"));
    const give = () => {
      this.#framework.settle(run.runId, this.server);
      if (!this.#has("hands a message over after the answers")) {
        this.#give(run.runId, calls, beside);
        return;
      }
      this.#give(run.runId, calls);
      if (beside !== undefined) this.#framework.message(run.runId, beside);
    };
    return { status: "accepted", handOver: () => this.#handOver(conversation.threadId, run.runId, record.inputId, give, asked) };
  }

  /**
   * Everything of a pause goes to the framework. A call that may have run does not run again, and the model is told so:
   * by a result where the framework takes one, and by a text where it takes only a yes or a no.
   */
  #give(runId: string, calls: Call[], messages: Message[] = []): void {
    const { manners } = this.#framework;
    // A client's result goes first, in the same step: a framework can lose one that comes beside a yes.
    const given = calls.filter((call) => call.result !== undefined);
    for (const call of given) this.#framework.result(runId, call.callId, call.result ?? "");
    if (given.length > 0) calls = calls.filter((call) => call.result === undefined);
    const answers = calls.map((call) => ({ callId: call.callId, approved: call.approved === true }));
    const unsure = this.#has("tells the model nothing of a call that may have run") ? [] : calls.filter(mayHaveRun);
    if (manners.takesNoResult) {
      this.#framework.answers(runId, answers, [...unsure.map(statement), ...messages]);
      return;
    }
    if (this.#has("hands a result over beside a yes")) {
      const results = new Map(unsure.map((call) => [call.callId, notKnown(call)]));
      this.#framework.answers(runId, answers.map((one) => ({ ...one, ...(results.has(one.callId) ? { result: results.get(one.callId) } : {}) })), messages);
      return;
    }
    // Each in a hand-over of its own, and first: a framework can lose a result that comes beside a yes.
    for (const call of unsure) this.#framework.result(runId, call.callId, notKnown(call));
    const rest = answers.filter(({ callId }) => !unsure.some((call) => call.callId === callId));
    if (rest.length > 0) this.#framework.answers(runId, rest, messages);
  }

  /** Whether the framework's own list lacks one of these calls. If the framework cannot say, nothing speaks against it. */
  #isGoneFrom(runId: string, asked: string[]): boolean {
    const held = asked.length > 0 ? this.#ask(() => this.#framework.waiting(runId)) : undefined;
    return held !== undefined && asked.some((callId) => !held.includes(callId));
  }

  /** No answer of the pause is handed over. What the framework still holds of it was not run, and never will be. */
  #tooLate(threadId: string, runId: string): HandOver {
    const held = this.#ask(() => this.#framework.waiting(runId)) ?? [];
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run === undefined) return;
      for (const call of run.calls) if (held.includes(call.callId) && call.ran === "started") call.ran = "no";
      this.#endRun(conversation, run, { type: "turn.error", message: GONE });
    });
    this.#ask(() => this.#framework.stop(runId, this.server));
    return { went: "too late" };
  }

  /**
   * The time of a question of this run has passed: the whole pause ends, and none of its kept answers counts. A question that has
   * its answer cannot run out any more. `asked` names one question where its id came back: the delivery it was sent in.
   */
  expire(threadId: string, runId: string, askId: string, asked?: number): void {
    const ended = this.#step(threadId, (conversation) => {
      const isThis = (ask: Ask) => asked === undefined || ask.invoke === asked || this.#has("ends whatever pause has the question's id now");
      const open = (ask: Ask) => ask.askId === askId && isThis(ask) && (ask.state === "pending" || this.#has("counts the time of an answered question"));
      const anyRun = this.#has("ends the first pause with the question's id");
      const run = conversation.runs.find((other) => (anyRun || other.runId === runId) && other.state === "waiting" && other.asks.some(open));
      if (run === undefined) return undefined;
      const decided = run.calls.filter((call) => call.approved !== undefined && call.ran === "no");
      const kept = decided.map((call) => ({ callId: call.callId, approved: call.approved === true }));
      this.#endRun(conversation, run, undefined);
      return { runId: run.runId, kept };
    });
    if (ended === undefined) return;
    if (this.#has("hands a kept answer over after the pause ended")) {
      this.#framework.answers(ended.runId, ended.kept);
    }
    this.#framework.stop(ended.runId, this.server);
    this.#beginHeld(threadId);
  }

  // ---------------------------------------------------------------- a message into a running run

  #decideInterject(conversation: Conversation, record: InputRecord, input: Input, run: RunRecord): Verdict {
    const past = this.#has("hands a message past a question");
    if (run.stopped && !this.#has("takes a message into a stopped run")) return { rejection: NOT_OPEN };
    // The input is open, and only its question is in the way: the sender can send the same message again later.
    if ((run.state !== "running" || hasQuestion(run)) && !past) return { rejection: NOT_NOW };
    // Begun, but the framework does not have it yet: a message would go nowhere.
    if (!run.handed && !past && !this.#has("hands a message to a run that has not started")) return { rejection: NOT_NOW };
    const messages = input.messages ?? [];
    this.#begun(conversation, record);
    record.handOvers += 1;
    record.into = run.breaks;
    record.intoTurn = run.turnId;
    for (const message of messages) run.messages.push({ messageId: message.id, inputId: record.inputId });
    if (!this.#has("does not join a message")) {
      const turn = conversation.turns.find((other) => other.turnId === run.turnId);
      turn?.joined.push(record.inputId);
      record.turnIds.push(run.turnId);
    }
    this.#report(conversation, [record.inputId]);
    const give = () => this.#framework.message(run.runId, messages);
    return { status: "accepted", handOver: () => this.#handOver(conversation.threadId, run.runId, record.inputId, give) };
  }

  // ---------------------------------------------------------------- the hand-over

  /** The last look before the framework gets anything: a stop, an end or a question can have come in between. */
  #handOver(threadId: string, runId: string, inputId: string, give: () => void, asked: string[] = []): HandOver {
    const conversation = this.conversation(threadId);
    const run = conversation?.runs.find((other) => other.runId === runId);
    if (conversation === undefined || run === undefined) throw new Gone();
    const record = this.#find(conversation, inputId);
    // Who has the run comes first: the look below can end it, and only its own server may do that.
    const early = this.#has("looks at the framework's list before its own record");
    if (early && this.#isGoneFrom(runId, asked)) return this.#tooLate(threadId, runId);
    if (record !== undefined && record.server !== this.server) throw new Died("another server took over");
    const past = this.#has("hands a message past a question") && record?.kind === "interject";
    // After a question and its answer the run is not the one that the message was taken for, and the framework may not
    // even have the answer yet. A turn that the framework opens by itself is no such break.
    const sameTurn = record?.intoTurn === undefined || record.intoTurn === run.turnId;
    const unbroken = this.#has("takes a new turn for a pause") ? sameTurn : record?.into === undefined || record.into === run.breaks;
    const forTool = record?.during === true && isLive(run);
    const open = !run.stopped && ((run.state === "running" && unbroken) || forTool || past);
    if (!open && !this.#has("does not look again")) return { went: "nowhere" };
    // The framework's own list, read again at the last moment. If a question is gone from it, the pause is over.
    if (this.#isGoneFrom(runId, asked) && !this.#has("does not look at the framework's list again")) return this.#tooLate(threadId, runId);
    try {
      give();
      // The turn that ran when the framework got it: a moment later it can be another one.
      return { went: "well", turnId: run.turnId };
    } catch (error) {
      if (error instanceof Died || error instanceof Gone || this.#has("throws with the framework")) throw error;
      // The run gets an error turn, so nothing of it may go on. A message that failed ends only itself.
      const ends = record?.kind !== "interject" && !this.#has("gives up a run that failed without stopping it");
      if (ends) this.#ask(() => this.#framework.stop(runId, this.server));
      return { went: "wrong", text: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Step three: the input is applied. A turn that has to tell its sender of a failure is part of the same write. */
  #finish(threadId: string, inputId: string, went: HandOver): StoppedEntry[] | undefined {
    const runs = this.conversation(threadId)?.inputs.find((record) => record.inputId === inputId)?.runs ?? [];
    const active = new Map(runs.map((runId) => [runId, this.#ask(() => this.#framework.active(runId, this.server))]));
    const text = went.went === "wrong" && this.#has("passes the framework's text on") ? went.text : FAILED;
    return this.#step(threadId, (conversation) => {
      const record = this.#find(conversation, inputId);
      if (record === undefined) return undefined;
      if (record.kind === "stop") return this.#finishStop(conversation, record, active);
      if (record.kind === "interject") {
        if (went.went === "well" && went.turnId !== undefined) this.#joinNow(conversation, record, went.turnId);
        if (went.went === "well" && this.#has("says 'read' when it hands over")) {
          record.read = true;
          this.#report(conversation, [inputId]);
        }
        if (went.went === "nowhere") this.#notRead(conversation, record);
        if (went.went === "wrong") this.#tell(conversation, record, text);
      } else {
        const run = findRun(conversation, inputId);
        if (record.during && went.went !== "well") this.#tell(conversation, record, went.went === "wrong" ? text : PAUSE_ENDED);
        if (run !== undefined) run.handed = true;
        if (run !== undefined && went.went === "wrong") this.#endRun(conversation, run, { type: "turn.error", message: text, retriable: true });
        if (went.went === "wrong" && this.#has("forgets an input whose run failed")) conversation.inputs = conversation.inputs.filter((other) => other !== record);
      }
      // The turn can be gone by now, if the conversation was shortened meanwhile.
      const inTurns = this.#has("looks for the other answers in the stored turns");
      const together = (inTurns ? conversation.turns.find((turn) => turn.inputIds.includes(inputId))?.inputIds : record.together) ?? [];
      for (const other of new Set([inputId, ...together])) this.#mark(conversation, other, "applied");
      return undefined;
    });
  }

  // ---------------------------------------------------------------- stop

  #decideStop(conversation: Conversation, record: InputRecord, input: Input): Verdict {
    const byTurn = this.#has("stops the turn that the envelope names") ? conversation.runs.filter((run) => isLive(run) && run.turnId === input.turnId).flatMap((run) => run.inputs) : [];
    const everything = conversation.inputs.filter((other) => this.#isOpen(conversation, other.inputId)).map((other) => other.inputId);
    // The envelope's `turnId` names nothing here: only the target does.
    const named = [...(input.target?.type === "inputs" ? input.target.inputIds : everything), ...byTurn];
    const reached = named.filter((inputId) => this.#mayReach(conversation, record.submitter, inputId, "stops for anyone"));
    record.state = "begun";
    record.stopped = [];
    record.runs = [];

    for (const inputId of reached) {
      const other = this.#find(conversation, inputId);
      if (other?.state === "held") {
        this.#takeBack(conversation, record, other);
        continue;
      }
      const run = findRun(conversation, inputId) ?? conversation.runs.find((one) => isLive(one) && one.kept.includes(inputId));
      if (run === undefined || record.runs.includes(run.runId)) continue;
      record.runs.push(run.runId);
      run.stopped = true;
      const open = run.everyInput.filter((one) => names(run, one));
      // The questions end in the same write as the stop: from now on an answer to one finds nothing open.
      if (this.#has("replies before the question ends")) run.stopped = false;
      else endQuestions(run);
      for (const kept of run.kept.splice(0)) {
        const answer = this.#find(conversation, kept);
        if (answer === undefined) continue;
        // The stop takes back what it was asked to stop. Another sender's answer ends with the pause.
        if (reached.includes(kept)) this.#takeBack(conversation, record, answer);
        else this.#dropAnswer(conversation, answer);
      }
      // The other inputs of the turn end with its close. The receipt names what this stop was applied to.
      const listed = this.#has("lists every input of the stopped turn") ? open : open.filter((one) => reached.includes(one));
      for (const one of listed) record.stopped.push({ inputId: one });
    }
    this.#report(conversation, reached);
    const runs = [...record.runs];
    const handOver = (): HandOver => {
      for (const runId of runs) this.#ask(() => this.#stopRun(conversation.threadId, runId));
      return { went: "well" };
    };
    return { status: "accepted", handOver };
  }

  #takeBack(conversation: Conversation, stop: InputRecord, record: InputRecord): void {
    record.state = "stopped";
    record.takenBack = true;
    record.endedWithoutTurn = true;
    delete record.input;
    stop.stopped?.push({ inputId: record.inputId, [NAMES.takenBack]: true });
    this.#report(conversation, [record.inputId]);
  }

  #stopRun(threadId: string, runId: string): void {
    const run = this.conversation(threadId)?.runs.find((other) => other.runId === runId);
    if (run?.state === "waiting" && this.#has("ends a question with a run")) {
      this.#framework.answers(runId, run.asks.map((ask) => ({ callId: ask.callId, approved: false })));
    }
    if (!this.#has("forgets to take a message back")) this.#framework.withdraw(runId);
    if (!this.#has("replies before the question ends")) this.#framework.stop(runId, this.server);
  }

  #finishStop(conversation: Conversation, record: InputRecord, active: Map<string, boolean | undefined>): StoppedEntry[] {
    for (const run of conversation.runs) {
      if (!active.has(run.runId)) continue;
      const known = active.get(run.runId);
      for (const entry of record.stopped ?? []) {
        if (!run.everyInput.includes(entry.inputId)) continue;
        if (this.#has("claims an end")) entry.running = false;
        else if (known !== undefined) entry.running = known;
        else if (this.#has("takes silence for an end")) entry.running = false;
      }
      if (this.#has("replies before the question ends")) this.afterReceipt = () => this.#stopLate(conversation.threadId, run.runId);
      else if (known !== true) this.#endRun(conversation, run, { type: "turn.abort", reason: "cancelled" });
    }
    record.state = "applied";
    delete record.input;
    return record.stopped ?? [];
  }

  #stopLate(threadId: string, runId: string): void {
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run !== undefined) this.#endRun(conversation, run, { type: "turn.abort", reason: "cancelled" });
    });
    this.#framework.stop(runId, this.server);
  }

  // ---------------------------------------------------------------- what the framework reports

  /** The model's text goes to readers inside the run's own turn. */
  onText(runId: string, text: string): void {
    const threadId = this.#threadOf(runId);
    if (threadId === undefined || this.#isOver(threadId, runId)) return;
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run === undefined) return;
      const id = `text-${next(conversation)}`;
      const inMessage = { turnId: run.turnId, messageId: id };
      this.#send(conversation, run.invoke, { type: "message.start", id, role: "assistant", turnId: run.turnId, threadId });
      this.#send(conversation, run.invoke, { type: "text.start", id: `${id}-0`, ...inMessage });
      this.#send(conversation, run.invoke, { type: "text.delta", id: `${id}-0`, delta: text, ...inMessage });
      this.#send(conversation, run.invoke, { type: "text.end", id: `${id}-0`, ...inMessage });
      this.#send(conversation, run.invoke, { type: "message.end", id, turnId: run.turnId });
    });
  }

  /**
   * A run of this process is over in the record: another server counted this one as gone and told the senders, or a stop
   * ended it and the framework goes on. Readers get nothing more of it, and the framework is asked to end it here, in
   * the one process that surely holds it.
   */
  #isOver(threadId: string, runId: string): boolean {
    const run = this.conversation(threadId)?.runs.find((other) => other.runId === runId);
    if (run?.state !== "ended") {
      this.#sawOpen.add(runId);
      return false;
    }
    if (this.#has("looks at the record only now and then") && this.#sawOpen.delete(runId)) return false;
    if (this.#has("goes on with a run that got its error turn")) return false;
    this.#ask(() => this.#framework.stop(runId, this.server));
    return !this.#has("delivers what an ended run still says");
  }

  onToolStart(runId: string, callId: string): void {
    const threadId = this.#threadOf(runId);
    if (threadId === undefined) return;
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run !== undefined) callOf(run, callId).begun = true;
    });
  }

  onWaitOver(runId: string, callId: string): void {
    const threadId = this.#threadOf(runId);
    if (threadId === undefined || this.#has("takes an answer that no tool waits for any more")) return;
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run === undefined) return;
      for (const ask of run.asks) if (ask.callId === callId && ask.duringRun && ask.state === "pending") ask.state = "ended";
      callOf(run, callId).ran = "done";
      this.#report(conversation, this.#served(run));
    });
  }

  onAsk(runId: string, askId: string, callId: string, words: Words = {}): void {
    const threadId = this.#threadOf(runId);
    if (threadId === undefined || this.#isOver(threadId, runId)) return;
    const then = this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run === undefined || run.state === "ended") return "nothing";
      if (run.stopped && !this.#has("asks what comes after a stop")) return "stop";
      const call = callOf(run, callId);
      const asked = run.asks.some((ask) => ask.callId === callId && ask.state === "pending");
      if (asked && !this.#has("asks twice about one call")) return "nothing";
      // It has an answer. What becomes of it is decided at the pause, by the framework's own list.
      if (call.approved !== undefined && !this.#has("asks about every call again")) return "nothing";
      if (run.asks.some((ask) => ask.askId === askId && ask.callId !== callId && ask.state === "pending")) {
        call.sharesAskId = askId;
        return "nothing";
      }
      if (this.#has("asks about every call again")) {
        call.ran = "no";
        delete call.approved;
      }
      this.#addAsk(conversation, run, askId, callId, words);
      // No pause comes that would report it, and the turn that asked can close before the answer.
      if (words.duringRun && !this.#has("reports nothing of a question that a tool asks from inside")) this.#report(conversation, this.#served(run));
      return "nothing";
    });
    if (then === "nothing") return;
    this.#framework.stop(runId, this.server);
    if (this.#framework.active(runId, this.server) !== true) this.onEnd(runId);
  }

  onLeft(runId: string, callId: string): void {
    const threadId = this.#threadOf(runId);
    if (threadId === undefined || this.#isOver(threadId, runId)) return;
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run !== undefined && run.state !== "ended") callOf(run, callId).left = true;
    });
  }

  /** The framework did not take what the run needs to go on. */
  #fail(threadId: string, runId: string): void {
    this.#ask(() => this.#framework.stop(runId, this.server));
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run !== undefined) this.#endRun(conversation, run, { type: "turn.error", message: FAILED });
    });
    this.#beginHeld(threadId);
  }

  onPause(runId: string, waiting: string[]): void {
    const threadId = this.#threadOf(runId);
    if (threadId === undefined) return;
    const then = this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run === undefined || run.state !== "running") return "nothing";
      if (run.stopped) return "stop";
      // The framework's own list counts: it can hold a call that it did not report.
      if (!this.#has("trusts the questions it was told")) {
        const calls = this.#has("asks twice about one call") ? waiting : [...new Set(waiting)];
        const unseen = calls.filter((callId) => !run.asks.some((ask) => ask.callId === callId && ask.state === "pending") && callOf(run, callId).left !== true);
        // One that the host's client runs needs nobody's yes: the turn names it as waiting for its result.
        const isLeft = (callId: string) => this.#clientCalls.has(callId) && !this.#has("asks a person about a call that its client runs");
        for (const callId of unseen) if (isLeft(callId)) callOf(run, callId).left = true;
        const refused = this.#refuseSharedAsks(run);
        for (const callId of unseen) if (!isLeft(callId) && !refused.includes(callId)) this.#nameAgain(conversation, run, callId);
      }
      const pending = run.asks.filter((ask) => ask.state === "pending");
      // A tool that waits inside does not make the run wait. The close names its question too, because it is open.
      const left = run.calls.filter((call) => call.left && call.result === undefined).map(({ callId }) => callId);
      if (left.length === 0 && pending.every((ask) => ask.duringRun)) return run.calls.some((call) => call.approved !== undefined && call.ran === "no") ? "refuse" : "nothing";
      run.state = "waiting";
      run.breaks += 1;
      this.#closeTurn(conversation, run, "paused", pausedBy(pending, left));
      this.#report(conversation, this.#served(run));
      return "nothing";
    });
    if (then === "nothing") return;
    if (then === "refuse") {
      this.#refuse(threadId, runId);
      return;
    }
    this.#framework.stop(runId, this.server);
    this.onEnd(runId);
  }

  /**
   * Two waiting calls with one question id: an answer could not be told apart, so none can be used. The framework gets
   * a no for both, and no call runs that nobody approved.
   */
  #refuseSharedAsks(run: RunRecord): string[] {
    const refused: string[] = [];
    for (const { sharesAskId } of run.calls) {
      if (sharesAskId === undefined) continue;
      for (const ask of run.asks) {
        if (ask.askId !== sharesAskId || ask.state !== "pending") continue;
        ask.state = "ended";
        refused.push(ask.callId);
      }
    }
    for (const call of run.calls) if (call.sharesAskId !== undefined) refused.push(call.callId);
    for (const call of run.calls) {
      delete call.sharesAskId;
      if (!refused.includes(call.callId) || this.#has("leaves requests with one question id waiting")) continue;
      call.approved = false;
      call.ran = "no";
    }
    return refused;
  }

  /** The framework holds a call, and no question about it is open. */
  #nameAgain(conversation: Conversation, run: RunRecord, callId: string): void {
    const call = callOf(run, callId);
    if (call.approved !== undefined && this.#has("forgets a call that the framework still holds")) return;
    if (call.approved !== undefined && call.ran === "no" && this.#has("keeps an answer after its pause ended")) return;
    if (call.didNotRun && this.#has("lets a yes from before the stop count")) {
      call.approved = true;
      return;
    }
    if (call.refused) {
      call.ran = "no";
      if (!this.#has("asks again about what was refused")) return;
      delete call.refused;
    } else if (call.unknown || call.ran === "done") {
      // It may have run, or it did. Nobody is asked, and it is not run again: the framework gets that, with the
      // answers of this pause.
      call.approved = call.told === true && this.#has("hands the old yes over after not known");
      call.ran = "no";
      if (this.#has("reports a refusal that nobody gave")) this.#send(conversation, run.invoke, { type: "tool.done", turnId: run.turnId, toolCallId: callId, content: [], outcome: "denied" });
      return;
    }
    // It had its answer, but the framework put it back unused. The person is asked again.
    for (const ask of run.asks) if (ask.callId === callId) ask.state = "ended";
    call.ran = "no";
    delete call.approved;
    const times = run.asks.filter((ask) => ask.callId === callId).length;
    this.#addAsk(conversation, run, times === 0 ? `host-${callId}` : `host-${callId}-${times + 1}`, callId);
  }

  /** The run waits only for calls that nobody is asked about. */
  #refuse(threadId: string, runId: string): void {
    const answers = this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      const calls = (run?.calls ?? []).filter((call) => call.approved !== undefined && call.ran === "no");
      const given = structuredClone(calls);
      for (const call of calls) {
        call.ran = "started";
        if (mayHaveRun(call)) wasTold(call);
      }
      return given;
    });
    try {
      this.#give(runId, answers);
    } catch (error) {
      if (error instanceof Died) throw error;
      this.#fail(threadId, runId);
    }
  }

  onToolDone(runId: string, callId: string): void {
    const threadId = this.#threadOf(runId);
    if (threadId === undefined) return;
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run === undefined) return;
      const call = callOf(run, callId);
      call.ran = "done";
      delete call.lost;
      this.#report(conversation, this.#served(run));
    });
    // Nothing more comes from a run that was stopped, once its last tool has ended. A framework need not say so.
    const stopped = this.conversation(threadId)?.runs.find((other) => other.runId === runId)?.stopped === true;
    if (this.#isOver(threadId, runId)) return;
    if (stopped && this.#has("ends a stopped run that the framework still reports")) this.onEnd(runId);
    if (!stopped || this.#has("leaves a stopped run open after its last tool")) return;
    if (this.#ask(() => this.#framework.active(runId, this.server)) !== true) this.onEnd(runId);
  }

  /** The framework serves a message it was handed in a turn of its own. That turn lists the message's input. */
  onOwnTurn(runId: string, messageId: string): void {
    const threadId = this.#threadOf(runId);
    if (threadId === undefined) return;
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      const inputIds = run === undefined ? [] : this.#inputsOf(conversation, run, messageId);
      if (run === undefined || run.state !== "running" || inputIds.length === 0) return;
      this.#closeTurn(conversation, run, "closed", SUCCESS);
      this.#openTurn(conversation, run, inputIds);
    });
  }

  /** The only ground for `read: true`. Without this sign the host leaves the member out: nobody can tell. */
  onRead(runId: string, messageIds: string[]): void {
    const threadId = this.#threadOf(runId);
    if (threadId === undefined) return;
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run === undefined) return;
      for (const messageId of messageIds) {
        for (const inputId of this.#inputsOf(conversation, run, messageId)) {
          const record = this.#find(conversation, inputId);
          if (record === undefined) continue;
          record.read = true;
          this.#report(conversation, [inputId]);
        }
      }
    });
  }

  onEnd(runId: string): void {
    const threadId = this.#threadOf(runId);
    if (threadId === undefined) return;
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run === undefined) return;
      if (run.state === "ended") {
        // Another server took the run over and closed its turn. A slow server's own end of it is not for readers.
        if (this.#has("delivers the end that a replaced server still reports")) this.#send(conversation, run.invoke, { ...SUCCESS, turnId: run.turnId });
        return;
      }
      this.#endRun(conversation, run, run.stopped ? { type: "turn.abort", reason: "cancelled" } : SUCCESS);
    });
    this.#beginHeld(threadId);
  }

  // ---------------------------------------------------------------- after a server is gone

  /** Touches only the work of servers that are gone. A server that merely starts touches nothing. */
  recover(): void {
    for (const point of this.recoverInParts()) void point;
  }

  /** The same, in parts: a test can leave a slow server in between and let another one recover the same work. */
  *recoverInParts(): Generator<Point, void, void> {
    for (const { threadId } of this.#store.all()) {
      const stops: string[] = [];
      const again: { input: Input; submitter: string }[] = [];
      const begun: string[] = [];
      const given: string[] = [];
      const upAgain: string[] = [];
      this.#store.change(this.#key(threadId), (conversation) => {
        if (conversation === undefined) return undefined;
        const lost = conversation.runs.filter((run) => !isLive(run) && this.#isLeft(run.server) && run.calls.some((call) => call.ran === "started"));
        const unstopped = conversation.runs.filter((run) => run.toStop && this.#isLeft(run.server));
        const work = [...lost, ...unstopped, ...conversation.runs.filter(isLive), ...conversation.inputs.filter((record) => record.state !== "applied" && record.state !== "stopped")];
        if (!work.some((item) => this.#isLeft(item.server))) return undefined;
        if (this.#has("takes a pause up again that it had handed over")) {
          for (const run of conversation.runs) {
            if (run.state !== "running" || !this.#isLeft(run.server) || !run.calls.some((call) => call.ran !== "no")) continue;
            takeUpAgain(conversation, run);
            run.server = this.server;
            upAgain.push(run.runId);
          }
        }
        for (const run of conversation.runs.filter(isLive)) {
          if (!this.#isLeft(run.server)) continue;
          this.#recoverRun(conversation, run);
          for (const call of run.calls) if (call.unknown && !call.told) call.owed = true;
          if (isLive(run)) continue;
          run.server = this.server;
          // Written here, so that the next server stops it if this one dies first.
          if (!this.#has("forgets to stop a run when it dies itself")) run.toStop = true;
          given.push(run.runId);
        }
        for (const run of unstopped) {
          run.server = this.server;
          given.push(run.runId);
        }
        // These had ended before, but a tool of theirs still ran. It is gone with its server, and readers have to hear it.
        for (const run of lost) {
          run.server = this.server;
          if (!this.#has("reports nothing about an ended run after a death")) this.#report(conversation, this.#served(run));
        }
        for (const record of [...conversation.inputs]) {
          if (!this.#isLeft(record.server)) continue;
          if (record.state === "taken" && !this.#has("counts an undecided delivery of a dead server")) {
            conversation.inputs = conversation.inputs.filter((other) => other !== record);
          }
          if (record.state === "held" || record.state === "kept") record.server = this.server;
          if (record.state !== "begun") continue;
          if (record.kind === "stop") {
            record.server = this.server;
            stops.push(record.inputId);
          } else if (this.#has("hands a begun input over again") && record.input !== undefined) {
            conversation.inputs = conversation.inputs.filter((other) => other !== record);
            again.push({ input: record.input, submitter: record.submitter });
          } else begun.push(record.inputId);
        }
        return conversation;
      });
      // The server can have been only slow, and its run can still go on. It has its error turn, so it has to end.
      for (const runId of given) this.#stopLeft(threadId, runId);
      for (const runId of upAgain) this.#framework.resume(runId);
      for (const { input, submitter } of again) this.submit(input, submitter);
      for (const inputId of begun) yield* this.#conclude(threadId, inputId);
      for (const inputId of stops) this.#finishLeftStop(threadId, inputId);
      this.#beginHeld(threadId);
    }
  }

  #isLeft(server: string): boolean {
    if (server === this.server) return false;
    return this.#isGone(server) || this.#has("treats all unfinished work as dead");
  }

  #recoverRun(conversation: Conversation, run: RunRecord): void {
    if (run.state === "waiting" && !run.stopped) {
      run.server = this.server;
      if (this.#has("forgets kept answers when their server dies")) this.#dropKept(conversation);
      this.#loseTools(conversation, run);
    } else if (this.#seemsEnded(conversation, run)) this.#endRun(conversation, run, undefined);
    else if (this.#has("writes the error of a take-over under a new turn")) this.#endUnderNewTurn(conversation, run);
    // The run's own turn is open in the store, and the error closes it. No other turn is written for this hand-over.
    else this.#endRun(conversation, run, { type: "turn.error", message: this.#has("says 'not used' when nobody knows") ? "the server stopped; this input was not used" : LOST });
  }

  /** Only for a fault: the sender is told, and the turn that the run had opened stays open. */
  #endUnderNewTurn(conversation: Conversation, run: RunRecord): void {
    this.#endRun(conversation, run, undefined);
    if (conversation.delivering === run.invoke) delete conversation.delivering;
    const turnId = `turn-${next(conversation)}`;
    const invoke = next(conversation);
    conversation.turns.push({ turnId, inputIds: run.inputs, joined: [], state: "closed" });
    this.#send(conversation, invoke, { type: "turn.start", turnId, threadId: conversation.threadId, inputIds: run.inputs });
    this.#send(conversation, invoke, { type: "turn.error", turnId, message: LOST });
  }

  /** Asks the framework to stop a run that got its error turn from this server. */
  #stopLeft(threadId: string, runId: string): void {
    if (this.#has("leaves the run of a server that seemed dead")) return;
    const find = () => this.conversation(threadId)?.runs.find((other) => other.runId === runId);
    // Another server can have stopped it by now, and somebody can have gone on with it.
    const wish = find();
    if (wish === undefined || wish.server !== this.server) return;
    if (!wish.toStop && !this.#has("forgets to stop a run when it dies itself")) return;
    this.#ask(() => this.#framework.stop(runId, this.server));
    // The same can happen between that look and the stop. Then the wrong run has ended, and its sender has to hear it.
    const stopped = this.#ask(() => this.#framework.active(runId, this.server)) !== true;
    if (find() === undefined) return;
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run === undefined) return;
      delete run.toStop;
      if (!isLive(run) || !stopped || this.#has("leaves a run open that it stopped too late")) return;
      this.#endRun(conversation, run, { type: "turn.error", message: LOST });
    });
  }

  /**
   * The run goes on, but a tool that was started before can be gone: with its server, or because the framework failed.
   * From now on the run is live for another reason, so this is the last moment to ask.
   */
  #loseTools(conversation: Conversation, run: RunRecord): void {
    if (this.#has("keeps a lost tool on the list of a waiting run")) return;
    const started = run.calls.filter((call) => call.ran === "started" && !call.refused);
    const goesOn = started.length > 0 ? this.#ask(() => this.#framework.active(run.runId, this.server)) : true;
    if (goesOn === true) return;
    for (const call of started) {
      call.lost = goesOn === false ? "yes" : "perhaps";
      call.unknown = true;
      // Nothing waits for an answer to it any more.
      for (const ask of run.asks) if (ask.callId === call.callId && ask.duringRun && ask.state === "pending") ask.state = "ended";
    }
    this.#report(conversation, this.#served(run));
  }

  /** Only for two faults: ways to conclude from the stored turns that a hand-over ran to its end, when it did not. */
  #seemsEnded(conversation: Conversation, run: RunRecord): boolean {
    const closed = conversation.turns.filter((turn) => turn.state === "closed");
    if (this.#has("looks up the first turn of a hand-over only")) return closed.some((turn) => turn.turnId === run.firstTurnId);
    if (!this.#has("counts the input's stored turns")) return false;
    return run.inputs.every((inputId) => {
      const named = closed.filter((turn) => turn.inputIds.includes(inputId)).length;
      return named >= (this.#find(conversation, inputId)?.handOvers ?? 0);
    });
  }

  /**
   * A begun input of a server that is gone. It is not handed over again. First the host looks at the stored turns. If
   * none names the input, it writes the turn that tells its sender, and only then it marks the input. Each part is a
   * write of its own, as in a server that keeps turns and records in two stores.
   */
  *#conclude(threadId: string, inputId: string): Generator<Point, void, void> {
    const named = this.conversation(threadId)?.turns.some((turn) => turn.inputIds.includes(inputId)) ?? false;
    const silent = named && !this.#has("does not look at the stored turns");
    yield "looked";
    const tell = () => {
      if (silent) return;
      this.#step(threadId, (conversation) => {
        const record = this.#find(conversation, inputId);
        // The server that seemed dead was only slow, and has written by now what became of the input.
        const careless = this.#has("errs on what was reported meanwhile") || this.#has("marks, then writes the turn");
        if (record !== undefined && (record.state === "begun" || careless)) this.#tell(conversation, record, LOST);
      });
    };
    const mark = () => this.#step(threadId, (conversation) => this.#mark(conversation, inputId, "applied"));
    const parts = this.#has("marks, then writes the turn") ? [mark, tell] : [tell, mark];
    for (const part of parts) {
      part();
      if (part === tell) yield "told";
    }
  }

  #finishLeftStop(threadId: string, inputId: string): void {
    if (this.#has("forgets a stop that its server left")) return;
    const record = this.conversation(threadId)?.inputs.find((other) => other.inputId === inputId);
    for (const runId of record?.runs ?? []) this.#ask(() => this.#stopRun(threadId, runId));
    this.#finish(threadId, inputId, { went: "well" });
  }

  /** Goes on with a run whose server is gone, without a message from the person. */
  resume(threadId: string, runId: string): boolean {
    if (!this.#framework.canResume(runId) || this.#wouldRunAgain(threadId, runId)) return false;
    const resumed = this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run === undefined || run.state !== "ended" || run.stopped || conversation.runs.some(isLive)) return false;
      run.state = "running";
      run.server = this.server;
      delete run.toStop;
      this.#loseTools(conversation, run);
      if (this.#oneRunAtATime) conversation.place = runId;
      this.#openForHandOver(conversation, run, run.inputs);
      return true;
    });
    if (!resumed) return false;
    this.#framework.settle(runId, this.server);
    this.#framework.resume(runId);
    return true;
  }

  /** The framework's own way to go on would run a call that may have run. Then the host does not go on from there. */
  #wouldRunAgain(threadId: string, runId: string): boolean {
    if (!this.#framework.manners.resumeRunsYes || this.#has("resumes a run in a way that runs its old yes")) return false;
    const run = this.conversation(threadId)?.runs.find((other) => other.runId === runId);
    return run?.calls.some((call) => call.unknown === true || call.didNotRun === true) ?? false;
  }

  /** Every open question of the conversation in one turn of the host's own, also those of several runs. */
  showAll(threadId: string): void {
    this.#step(threadId, (conversation) => {
      const pending = conversation.runs.filter((run) => run.state === "waiting").flatMap((run) => run.asks.filter((ask) => ask.state === "pending"));
      const inputIds = [...new Set(pending.flatMap((ask) => ask.heldBy))];
      const turnId = `turn-${next(conversation)}`;
      const invoke = next(conversation);
      conversation.turns.push({ turnId, inputIds, joined: [], state: "paused" });
      this.#send(conversation, invoke, { type: "turn.start", turnId, threadId, inputIds });
      for (const ask of pending) {
        ask.shownIn = turnId;
        this.#send(conversation, invoke, askEvent(ask, turnId));
      }
      this.#send(conversation, invoke, { ...pausedBy(pending), turnId });
    });
  }

  /** The questions of a waiting run once more, for readers that did not get them. They are the same questions. */
  showAgain(threadId: string, runId: string): void {
    this.#step(threadId, (conversation) => {
      const run = conversation.runs.find((other) => other.runId === runId);
      if (run?.state !== "waiting") return;
      const pending = run.asks.filter((ask) => ask.state === "pending");
      const turnId = `turn-${next(conversation)}`;
      const invoke = next(conversation);
      const { threadId } = conversation;
      conversation.turns.push({ turnId, inputIds: run.inputs, joined: [], state: "paused" });
      this.#send(conversation, invoke, { type: "turn.start", turnId, threadId, inputIds: run.inputs });
      for (const ask of pending) {
        if (this.#has("draws a new id to show a question again")) ask.askId = `again-${next(conversation)}`;
        this.#send(conversation, invoke, askEvent(ask, turnId));
      }
      this.#send(conversation, invoke, { ...pausedBy(pending), turnId });
      this.#report(conversation, run.inputs);
    });
  }

  // ---------------------------------------------------------------- how long a record is kept

  /** What still holds a record, or undefined where it may go. */
  heldBy(conversation: Conversation, record: InputRecord): string | undefined {
    if (record.state !== "applied" && record.state !== "stopped") return "it is not finished";
    if (record.names !== undefined && this.#namesOpen(conversation, record.names)) return "it names an open input";
    if (conversation.turns.some((turn) => turn.inputIds.includes(record.inputId) || turn.joined.includes(record.inputId))) return "a turn names it";
    if (conversation.removed.includes(record.inputId) && !this.#has("forgets what it shortened")) return "a removed turn named it";
    if (record.kind === "stop" && !this.#has("forgets a stop")) return "it is a stop";
    // Its sender may send it again, and was told that it is over.
    if (record.notRead && !this.#has("forgets a message it did not hand over")) return "it was not handed over";
    if (record.takenBack && !this.#has("forgets what it took back")) return "it was taken back";
    return undefined;
  }

  #namesOpen(conversation: Conversation, inputId: string): boolean {
    if (!this.#has("keeps a message's record only while the run runs")) return this.#isOpen(conversation, inputId);
    return findRun(conversation, inputId)?.state === "running";
  }

  /** Drops every record that nothing holds. A host may do that at any moment, so the tests do it after every step. */
  forget(threadId: string): void {
    this.#store.change(this.#key(threadId), (conversation) => {
      if (conversation === undefined) return undefined;
      const kept = conversation.inputs.filter((record) => this.heldBy(conversation, record) !== undefined);
      if (kept.length === conversation.inputs.length) return undefined;
      conversation.inputs = kept;
      return conversation;
    });
  }

  /** Removes closed turns. The records of their inputs stay. */
  shorten(threadId: string): void {
    this.#step(threadId, (conversation) => {
      const closed = conversation.turns.filter((turn) => turn.state === "closed");
      conversation.removed.push(...closed.flatMap((turn) => [...turn.inputIds, ...turn.joined]));
      if (!this.#has("forgets the id of a removed turn")) conversation.removedTurnIds.push(...closed.map((turn) => turn.turnId));
      conversation.turns = conversation.turns.filter((turn) => turn.state !== "closed");
    });
  }

  /**
   * A message that an input brought is deleted, and what it said must not stay in the record. The id stays: the same
   * delivery again is refused, because nobody can tell any more whether it is the same.
   */
  deleteMessage(threadId: string, inputId: string): void {
    this.#step(threadId, (conversation) => {
      const record = this.#find(conversation, inputId);
      if (record === undefined) return;
      record.body = "";
      delete record.input;
      if (this.#has("forgets the input of a deleted message")) conversation.inputs = conversation.inputs.filter((other) => other !== record);
    });
  }

  deleteConversation(threadId: string): void {
    const before = this.conversation(threadId);
    const runs = before?.runs ?? [];
    this.#store.delete(this.#key(threadId));
    if (before !== undefined) this.#deleted.set(threadId, before);
    if (this.#has("keeps the inputs of a deleted conversation")) this.#store.change(this.#key(threadId), () => ({ ...newConversation(threadId), inputs: before?.inputs ?? [] }));
    for (const run of runs) this.#framework.stop(run.runId, this.server);
  }

  // ---------------------------------------------------------------- turns and reports, always part of a step

  #openForHandOver(conversation: Conversation, run: RunRecord, inputs: string[]): void {
    this.#openTurn(conversation, run, inputs);
    run.firstTurnId = run.turnId;
    for (const inputId of inputs) {
      const record = this.#find(conversation, inputId);
      if (record !== undefined) record.handOvers += 1;
    }
  }

  #openTurn(conversation: Conversation, run: RunRecord, inputs: string[]): void {
    const every = [...new Set([...run.everyInput, ...run.messages.map((message) => message.inputId), ...inputs])];
    const listed = this.#has("stamps every input on every turn") ? every : inputs;
    const turnId = `turn-${next(conversation)}`;
    run.turnId = turnId;
    run.invoke = next(conversation);
    if (this.#has("moves the question of a tool to the next turn")) for (const ask of run.asks) if (ask.duringRun) ask.heldBy = inputs;
    run.inputs = inputs;
    run.everyInput = [...new Set([...run.everyInput, ...inputs])];
    conversation.turns.push({ turnId, inputIds: listed, joined: [], state: "open" });
    for (const inputId of listed) this.#find(conversation, inputId)?.turnIds.push(turnId);
    this.#send(conversation, run.invoke, { type: "turn.start", turnId, threadId: conversation.threadId, inputIds: listed });
    this.#report(conversation, listed);
  }

  #closeTurn(conversation: Conversation, run: RunRecord, state: "paused" | "closed", event: Record<string, unknown>): void {
    const turn = conversation.turns.find((other) => other.turnId === run.turnId);
    if (turn?.state !== "open") return;
    turn.state = state;
    this.#send(conversation, run.invoke, { ...event, turnId: run.turnId });
  }

  #endRun(conversation: Conversation, run: RunRecord, event: Record<string, unknown> | undefined): void {
    if (run.state === "ended") return;
    run.state = "ended";
    run.breaks += 1;
    endQuestions(run);
    // An answer that was kept counts for its pause only. If the run goes on one day, the person is asked again.
    if (!this.#has("keeps an answer after its pause ended")) {
      for (const call of run.calls) {
        if (call.ran !== "no") continue;
        delete call.approved;
        for (const ask of run.asks) if (ask.callId === call.callId) ask.state = "ended";
      }
    }
    // After the run's end nobody can say any more whether these ran, unless the record shows it.
    for (const call of run.calls) {
      if (call.ran !== "started" || call.unknown) continue;
      if (call.approved === false) call.refused = true;
      else if (this.#framework.manners.tellsStart && !call.begun) {
        // The framework says it when a call starts, and of this one it did not.
        call.ran = "no";
        call.didNotRun = true;
        delete call.approved;
        for (const ask of run.asks) if (ask.callId === call.callId) ask.state = "ended";
      } else call.unknown = true;
    }
    if (event !== undefined) this.#closeTurn(conversation, run, "closed", event);
    const kept = run.kept.splice(0);
    for (const inputId of kept) {
      const record = this.#find(conversation, inputId);
      if (record !== undefined) this.#dropAnswer(conversation, record);
    }
    if (conversation.place === run.runId) delete conversation.place;
    this.#report(conversation, this.#served(run));
  }

  /** An answer that was kept and will never be used, because its pause ended. Its sender was told "held". */
  #dropAnswer(conversation: Conversation, record: InputRecord): void {
    if (this.#has("drops a kept answer without a word")) record.endedWithoutTurn = true;
    else this.#tell(conversation, record, PAUSE_ENDED);
    record.state = "applied";
    delete record.input;
  }

  /** A turn of its own that names an input nobody can say more about, and closes with an error in the host's words. */
  #tell(conversation: Conversation, record: InputRecord, message: string): void {
    // Nobody knows whether the framework has its messages. A turn for one of them is rather that of another input.
    for (const run of conversation.runs) {
      for (const other of run.messages) if (other.inputId === record.inputId) other.doubtful = true;
    }
    if (this.#has("does not tell the sender")) return;
    const drawn = this.#has("draws a new id for the error turn") ? undefined : record.errorTurnId;
    const turnId = drawn ?? `turn-${next(conversation)}`;
    // The store holds one turn for an id. Only the server whose write put it there sends it to readers.
    if (conversation.removedTurnIds.includes(turnId) || conversation.turns.some((turn) => turn.turnId === turnId)) return;
    const invoke = next(conversation);
    conversation.turns.push({ turnId, inputIds: [record.inputId], joined: [], state: "closed" });
    record.turnIds.push(turnId);
    this.#send(conversation, invoke, { type: "turn.start", turnId, threadId: conversation.threadId, inputIds: [record.inputId] });
    this.#send(conversation, invoke, { type: "turn.error", turnId, message });
    this.#report(conversation, [record.inputId]);
  }

  /**
   * Readers get one delivery after the other. A report joins the delivery that is going on, or is one of its own.
   * The events of another run wait until it is over, its questions too. A host that lets runs go side by side does
   * better to give each run a stream of its own; this one has a single stream.
   */
  #send(conversation: Conversation, invoke: number | undefined, given: Record<string, unknown>): void {
    const code = given["type"] === "turn.error" && !this.#has("gives its error turns no code") ? CODES[String(given["message"])] : undefined;
    const event = code === undefined ? given : { ...given, code: this.#has("says 'not applied' of every error") ? NAMES.notApplied : code };
    const { delivering } = conversation;
    if (this.#has("writes into another run's events")) {
      write(conversation, invoke ?? next(conversation), event);
      return;
    }
    if (invoke === undefined) {
      write(conversation, delivering ?? next(conversation), event);
      return;
    }
    if (delivering !== undefined && delivering !== invoke) {
      conversation.waiting.push({ invoke, event });
      return;
    }
    this.#deliver(conversation, invoke, event);
    const asked: number[] = [];
    while (conversation.delivering === undefined && conversation.waiting.length > 0) {
      const first = conversation.waiting[0]?.invoke;
      const now = conversation.waiting.filter((sent) => sent.invoke === first);
      conversation.waiting = conversation.waiting.filter((sent) => sent.invoke !== first);
      for (const sent of now) {
        this.#deliver(conversation, sent.invoke, sent.event);
        if (sent.event["type"] === "hitl.ask") asked.push(sent.invoke);
      }
    }
    // Now readers have the questions, so the reports can name them.
    for (const run of conversation.runs) if (run.asks.some((ask) => asked.includes(ask.invoke))) this.#report(conversation, run.inputs);
  }

  #deliver(conversation: Conversation, invoke: number, event: Record<string, unknown>): void {
    conversation.delivering = invoke;
    write(conversation, invoke, event);
    if (CLOSES.includes(String(event["type"]))) delete conversation.delivering;
  }

  /**
   * The inputs that a message came with. A sender who tries again uses a new input for the same message. Each input
   * counts whose message was handed over: the framework names the message, and the host cannot tell which it means.
   * One whose hand-over failed, or is not known to have been made, counts only if there is no other.
   */
  #inputsOf(conversation: Conversation, run: RunRecord, messageId: string): string[] {
    const same = run.messages.filter((message) => message.messageId === messageId);
    if (this.#has("credits a turn to an older input")) return same.slice(0, 1).map((message) => message.inputId);
    const sure = same.filter((message) => !message.doubtful || this.#has("looks at a failed hand-over like at a good one"));
    const handed = sure.filter((message) => this.#find(conversation, message.inputId)?.state === "applied");
    if (handed.length > 0) return handed.slice(this.#has("credits a turn to one of two inputs") ? -1 : 0).map((message) => message.inputId);
    return (sure.length > 0 ? sure : same).slice(-1).map((message) => message.inputId);
  }

  /** The framework opened a turn by itself while the message was on its way: the message went into that one. */
  #joinNow(conversation: Conversation, record: InputRecord, atHandOver: string): void {
    const run = conversation.runs.find((other) => other.messages.some((message) => message.inputId === record.inputId));
    const turnId = this.#has("looks for the turn after the hand-over") ? run?.turnId : atHandOver;
    if (turnId === undefined || record.intoTurn === turnId || !record.turnIds.includes(record.intoTurn ?? "")) return;
    for (const turn of conversation.turns) {
      turn.joined = turn.joined.filter((inputId) => inputId !== record.inputId);
      if (turn.turnId === turnId) turn.joined.push(record.inputId);
    }
    record.turnIds = record.turnIds.map((other) => (other === record.intoTurn ? turnId : other));
    this.#report(conversation, [record.inputId]);
  }

  /** The framework never got this message. Nothing failed, so there is no turn: the report says it. */
  #notRead(conversation: Conversation, record: InputRecord): void {
    for (const turn of conversation.turns) turn.joined = turn.joined.filter((inputId) => inputId !== record.inputId);
    if (!this.#has("credits a turn to an older input")) {
      for (const run of conversation.runs) run.messages = run.messages.filter((message) => message.inputId !== record.inputId);
    }
    record.turnIds = [];
    if (!this.#reports && !this.#has("does not tell the sender where it sends no reports")) {
      this.#tell(conversation, record, NOT_HANDED_OVER);
      return;
    }
    record.endedWithoutTurn = true;
    record.notRead = true;
    if (!this.#has("does not tell the sender")) this.#report(conversation, [record.inputId]);
  }

  #addAsk(conversation: Conversation, run: RunRecord, given: string, callId: string, words: Words = {}): void {
    if (callOf(run, callId).didNotRun) {
      this.#askAgain(conversation, run, callId);
      return;
    }
    const askId = this.#earlier?.guard === "own ids" ? `host-ask-${next(conversation)}` : given;
    // The tool asks from inside, so it has begun: if its server dies now, nobody can say what it did.
    if (words.duringRun && !this.#has("counts a tool that waits inside as not started")) Object.assign(callOf(run, callId), { ran: "started", begun: true });
    this.#putAsk(conversation, run, { askId, callId, state: "pending", heldBy: [...run.inputs], invoke: run.invoke, ...words });
  }

  /**
   * The person approved this call, the server stopped, and the call did not run. It is a new question with an id of its
   * own: the old yes does not count, and an answer to the old question finds nothing open.
   * Its message says first that it is asked again. The packages' clients write a question from the call where it has no
   * message, so without one this names the call.
   */
  #askAgain(conversation: Conversation, run: RunRecord, callId: string): void {
    if (this.#has("lets a yes from before the stop count")) return;
    const first = run.asks.find((ask) => ask.callId === callId);
    const message = first?.message === undefined ? `${ASKED_AGAIN} Should ${callId} run now?` : `${ASKED_AGAIN} ${first.message}`;
    const old = this.#has("asks again under the old question's id") ? first?.askId : undefined;
    const words: Words = this.#has("asks again in the old question's words")
      ? { ...(first?.message === undefined ? {} : { message: first.message }), reason: ASKED_AGAIN }
      : { message, ...(first?.reason === undefined ? {} : { reason: first.reason }) };
    this.#putAsk(conversation, run, { askId: old ?? `again-${next(conversation)}`, callId, state: "pending", heldBy: [...run.inputs], invoke: run.invoke, ...words });
  }

  #putAsk(conversation: Conversation, run: RunRecord, ask: Ask): void {
    const { askId, callId } = ask;
    // A token belongs to the question, not to its id: the id can come back.
    if (this.#tokens) ask.token = this.#has("mints a token for the question's id") ? `token of ${askId}` : `token-${next(conversation)}`;
    callOf(run, callId);
    run.asks.push(ask);
    this.#send(conversation, run.invoke, askEvent(ask, run.turnId));
  }

  /** The host's report. What it says and its number belong to one step, so the greater number is always the newer look. */
  #report(conversation: Conversation, inputIds: string[]): void {
    if (!this.#reports) return;
    const inputs: Standing[] = [];
    for (const inputId of new Set(inputIds)) {
      const record = this.#find(conversation, inputId);
      if (record === undefined) continue;
      record.report += 1;
      inputs.push({ ...this.#look(conversation, record), [NAMES.reportNumber]: record.report });
    }
    if (inputs.length > 0) this.#send(conversation, undefined, { type: "input.update", threadId: conversation.threadId, inputs });
  }

  #look(conversation: Conversation, record: InputRecord): Omit<Standing, typeof NAMES.reportNumber> {
    const run = findLast(conversation.runs, (other) => other.everyInput.includes(record.inputId));
    const started = (run?.calls ?? []).filter((call) => call.ran === "started" && call.approved === true);
    // The record knows what was started. After the run's end only the framework can say whether a call still goes on.
    const goesOn = run === undefined || isLive(run) || this.#has("calls a dead run's call running") || this.#ask(() => this.#framework.active(run.runId, this.server));
    const running = goesOn === false ? [] : started.filter((call) => call.lost === undefined);
    const known = this.#has("lists only what it knows of where nobody can say") || goesOn === false || started.length === 0 || (goesOn !== undefined && !started.some((call) => call.lost === "perhaps"));
    const asks = run === undefined ? [] : openFor(run, record.inputId);
    const waits = (ask: Ask) => conversation.waiting.some((sent) => sent.invoke === ask.invoke && sent.event["askId"] === ask.askId);
    const unsent = asks.some(waits);
    const sent = !unsent || this.#has("names a question that readers do not have");
    return {
      inputId: record.inputId,
      // Left out while the input is held or not begun. Empty only where it ended and no turn served it.
      ...(record.turnIds.length > 0 || record.endedWithoutTurn ? { turnIds: [...record.turnIds] } : {}),
      ...(known ? { running: running.map((call) => ({ id: call.callId, toolCallId: call.callId })) } : {}),
      ...(record.notRead ? { [NAMES.read]: false } : {}),
      ...(record.read ? { [NAMES.read]: true } : {}),
      ...(sent ? { asks: asks.map((ask) => ({ askId: ask.askId })) } : {}),
    };
  }

  /** A report on demand, in parts: a test can let another server report in between. */
  *reportNow(threadId: string, inputId: string): Generator<Point, void, void> {
    if (!this.#has("looks, then draws the number")) {
      yield "looked";
      this.#step(threadId, (conversation) => this.#report(conversation, [inputId]));
      return;
    }
    const conversation = this.conversation(threadId);
    const record = conversation === undefined ? undefined : this.#find(conversation, inputId);
    if (conversation === undefined || record === undefined) return;
    const old = this.#look(conversation, record);
    yield "looked";
    this.#step(threadId, (now) => {
      const current = this.#find(now, inputId);
      if (current === undefined) return;
      current.report += 1;
      this.#send(now, undefined, { type: "input.update", threadId, inputs: [{ ...old, [NAMES.reportNumber]: current.report }] });
    });
  }

  // ---------------------------------------------------------------- small parts

  #has(fault: Fault): boolean {
    return this.#faults.has(fault);
  }

  /** One write of one conversation. Without the conversation there is nothing to go on with. */
  #step<Out>(threadId: string, work: (conversation: Conversation) => Out): Out {
    let out: { value: Out } | undefined;
    this.#store.change(this.#key(threadId), (row) => {
      const conversation = row ?? (this.#has("brings a deleted conversation back") ? this.#deleted.get(threadId) : undefined);
      if (conversation === undefined) return undefined;
      out = { value: work(conversation) };
      return conversation;
    });
    if (out === undefined) throw new Gone();
    return out.value;
  }

  /** Asks the framework something that may fail without a meaning for the input. */
  #ask<Out>(question: () => Out): Out | undefined {
    try {
      return question();
    } catch (error) {
      if (error instanceof Died) throw error;
      return undefined;
    }
  }

  /** The inputs a change of the run matters to: each one it ever served, not only that of its latest turn. */
  #served(run: RunRecord): string[] {
    return this.#has("reports for the latest input only") ? run.inputs : run.everyInput;
  }

  #find(conversation: Conversation, inputId: string): InputRecord | undefined {
    const slot = this.#slot(conversation.threadId, inputId);
    return conversation.inputs.find((record) => record.slot === slot);
  }

  /** The record this delivery took, if it is still this delivery's. */
  #mine(conversation: Conversation, taken: InputRecord): InputRecord {
    const record = conversation.inputs.find((other) => other.slot === taken.slot && other.order === taken.order);
    if (record === undefined) throw new Gone();
    return record;
  }

  #mark(conversation: Conversation, inputId: string, state: InputState): void {
    const record = this.#find(conversation, inputId);
    if (record === undefined || record.kind === "stop") return;
    if (state === "begun") this.#begun(conversation, record);
    record.state = state;
    record.server = this.server;
    if (state === "applied") delete record.input;
  }

  #begun(conversation: Conversation, record: InputRecord): void {
    record.state = "begun";
    record.errorTurnId = `turn-${next(conversation)}`;
  }

  #isOpen(conversation: Conversation, inputId: string): boolean {
    const state = this.#find(conversation, inputId)?.state;
    if (state === "held" || state === "kept") return true;
    if (this.#has("takes any input that the run ever had")) return conversation.runs.some((run) => isLive(run) && run.everyInput.includes(inputId));
    return findRun(conversation, inputId) !== undefined;
  }

  #mayReach(conversation: Conversation, submitter: string, inputId: string, fault: Fault = "trusts the sender"): boolean {
    if (!this.#isOpen(conversation, inputId)) return false;
    if (this.#has(fault)) return true;
    const owner = this.#find(conversation, inputId)?.submitter;
    return owner !== undefined && this.#mayAct(submitter, owner);
  }

  #carriesUsedToken(input: Input): boolean {
    const used = (this.conversation(input.threadId)?.runs ?? []).flatMap((run) => run.asks).filter((ask) => ask.state !== "pending");
    return (input.answers ?? []).some((answer) => used.some((ask) => ask.token !== undefined && ask.token === answer.token));
  }

  #threadOf(runId: string): string | undefined {
    return this.#store.all().find((conversation) => conversation.runs.some((run) => run.runId === runId))?.threadId;
  }

  /** What two deliveries are compared by: every member but the envelope's `metadata`. */
  #body(raw: unknown): string {
    const { metadata, version, ...rest } = raw as Record<string, unknown>;
    const counted: Record<string, unknown> = { ...rest };
    if (!this.#has("leaves the version out")) counted["version"] = version;
    if (this.#has("compares metadata too")) counted["metadata"] = metadata;
    return canonical(counted);
  }

  #key(threadId: string): string {
    return this.#has("one key for two pairs") ? "" : threadId;
  }

  #slot(threadId: string, inputId: string): string {
    return this.#has("one key for two pairs") ? threadId + inputId : inputId;
  }

  #add(conversation: Conversation, record: InputRecord): void {
    if (this.#has("keeps records as object members")) {
      const members: Record<string, InputRecord> = {};
      members[record.inputId] = record;
      if (!Object.hasOwn(members, record.inputId)) return;
    }
    conversation.inputs.push(record);
  }
}

const CLOSES = ["turn.done", "turn.error", "turn.abort"];
const SUCCESS = { type: "turn.done", finishReason: "stop", outcome: { type: "success" } };

function receipt(inputId: string | undefined, status: Receipt["status"], more: Partial<Receipt>): Receipt {
  const out: Receipt = { status };
  if (inputId !== undefined) out.inputId = inputId;
  if (more.rejection !== undefined) out.rejection = more.rejection;
  if (more.notApplied !== undefined && more.notApplied.length > 0) out.notApplied = more.notApplied;
  if (more.stopped !== undefined) out.stopped = more.stopped;
  return out;
}

function idOf(raw: unknown): string | undefined {
  const id = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>)["inputId"] : undefined;
  return typeof id === "string" ? id : undefined;
}

function newConversation(threadId: string): Conversation {
  return { threadId, inputs: [], runs: [], turns: [], removed: [], removedTurnIds: [], events: [], waiting: [], count: 0 };
}

function next(conversation: Conversation): number {
  conversation.count += 1;
  return conversation.count;
}

function isLive(run: RunRecord): boolean {
  return run.state !== "ended";
}

function findRun(conversation: Conversation, inputId: string): RunRecord | undefined {
  return findLast(conversation.runs, (run) => isLive(run) && names(run, inputId));
}

/**
 * Whether an input names this run now: one that its latest turn lists, or one of the turn in which a tool asked from inside.
 * That question stays open when the run goes on after a pause, and it belongs to the turn that asked it.
 */
function names(run: RunRecord, inputId: string): boolean {
  return run.inputs.includes(inputId) || run.asks.some((ask) => ask.duringRun && ask.state === "pending" && ask.heldBy.includes(inputId));
}

/** The open questions of a run that this input names. */
function openFor(run: RunRecord, inputId: string): Ask[] {
  return run.asks.filter((ask) => ask.state === "pending" && (ask.duringRun ? ask.heldBy : run.inputs).includes(inputId));
}

function findLast<Item>(items: Item[], test: (item: Item) => boolean): Item | undefined {
  return [...items].reverse().find(test);
}

function callOf(run: RunRecord, callId: string): Call {
  const known = run.calls.find((call) => call.callId === callId);
  if (known !== undefined) return known;
  const call: Call = { callId, ran: "no" };
  run.calls.push(call);
  return call;
}

function hasQuestion(run: RunRecord): boolean {
  return run.asks.some((ask) => ask.state === "pending");
}

function endQuestions(run: RunRecord): void {
  for (const ask of run.asks) if (ask.state === "pending") ask.state = "ended";
}

/** What a question says, on its event and on the close that names it. */
function askOf({ askId, callId, token, message, reason, duringRun, grantModes }: Ask): Record<string, unknown> {
  const said = Object.entries({ token, message, reason, duringRun, grantModes }).filter(([, value]) => value !== undefined);
  return { askId, kind: "approval", toolCallId: callId, ...Object.fromEntries(said) };
}

/** Whether an answer fits its question: the kind of yes that it names, and a value only where one is asked for. */
function fits(ask: Ask, answer: Answer): boolean {
  return validateHitlAnswer({ ...askOf(ask), askId: ask.askId, kind: "approval" }, answer).ok && answer.reply === undefined;
}

/** The member of an answer that its question doesn't allow. This host asks for approvals alone, and they take no reply. */
function wrongMember(ask: Ask, answer: Answer): "grantModeId" | "reply" {
  const { reply: _, ...bare } = answer;
  return fits(ask, bare) ? "reply" : "grantModeId";
}

function askEvent(ask: Ask, turnId: string): Record<string, unknown> {
  return { type: "hitl.ask", turnId, ...askOf(ask) };
}

function pausedBy(asks: Ask[], left: string[] = []): Record<string, unknown> {
  const openCalls = left.length > 0 ? { openCalls: left.map((toolCallId) => ({ toolCallId })) } : {};
  return { type: "turn.done", finishReason: "paused", outcome: { type: "paused", asks: asks.map(askOf), ...openCalls } };
}

function textOf({ content }: Result): string {
  return content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function wasTold(call: Call): void {
  call.told = true;
  delete call.owed;
}

/** It had its yes, and nobody can say that it did not run. */
function mayHaveRun(call: Call): boolean {
  return call.approved === false && call.result === undefined && (call.unknown === true || call.ran === "done");
}

/** What the model reads about such a call. Nobody refused it, so it does not say that anybody did. */
export function notKnown({ callId }: { callId: string }): string {
  return `It is not known whether the call ${callId} ran. It was not run again.`;
}

function statement(call: Call): Message {
  return { id: `about-${call.callId}`, role: "user", content: [{ type: "text", text: notKnown(call) }] };
}

/** Only for a fault: the pause is put back to where it was before its answers. */
function takeUpAgain(conversation: Conversation, run: RunRecord): void {
  const answers = run.inputs;
  run.state = "waiting";
  for (const call of run.calls) {
    call.ran = "no";
    for (const member of ["approved", "unknown", "owed", "result"] as const) delete call[member];
  }
  for (const ask of run.asks) {
    ask.state = "pending";
    run.inputs = ask.heldBy;
  }
  conversation.inputs = conversation.inputs.filter((record) => !answers.includes(record.inputId));
}

function write(conversation: Conversation, invoke: number, event: Record<string, unknown>): void {
  const seq = conversation.events.filter((other) => other.invoke === invoke).length;
  conversation.events.push({ invoke, event: { ...event, seq } });
}
