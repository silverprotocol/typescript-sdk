// Every short sequence of what a person, a framework, a second server and a crash can do, on a host that drops a
// record at the first moment it may. After each step it looks whether anything went wrong.
//
// A sequence that comes to a state seen before is not followed further, so the state has to hold everything that decides
// how it goes on. A delivery that was left half-way remembers what it had read: that belongs to the state too.
import { answer, interject, send, stop, text, THREAD, World, type Options } from "./cases.js";
import type { Manners } from "./framework.js";
import { Gone, type Conversation, type Host, type Point, type Receipt, type RunRecord } from "./host.js";
import { NAMES, type Fault } from "./names.js";
import { Died } from "./store.js";

export interface Setting {
  name: string;
  manners?: Manners;
  options?: Options;
  /** The calls the run asks about in one pause. */
  calls: string[];
}

export const SETTINGS: Setting[] = [
  { name: "plain", calls: ["c1"] },
  { name: "two questions in one pause", calls: ["c1", "c2"] },
  { name: "one run at a time", calls: ["c1"], options: { oneRunAtATime: true } },
  { name: "slow tools, and a framework that cannot say what runs", calls: ["c1"], manners: { slowTools: true, silent: true } },
  { name: "a framework that ignores a stop and lets messages wait", calls: ["c1"], manners: { deaf: true, queues: true, tellsRead: true } },
  { name: "a tool that asks something new, and the other call waits again", calls: ["c1", "c2"], manners: { asksInTool: "c1" } },
  { name: "the same with slow tools", calls: ["c1", "c2"], manners: { asksInTool: "c1", slowTools: true } },
  { name: "the same, and ended runs can go on", calls: ["c1", "c2"], manners: { asksInTool: "c1", resumesEnded: true } },
  { name: "slow tools, nobody can say what runs, and ended runs can go on", calls: ["c1", "c2"], manners: { slowTools: true, silent: true, resumesEnded: true } },
  { name: "it ignores a stop, slow tools, a tool that asks something new", calls: ["c1", "c2"], manners: { deaf: true, slowTools: true, asksInTool: "c1" }, options: { oneRunAtATime: true } },
  { name: "slow tools, it says when a call starts, and takes no result", calls: ["c1", "c2"], manners: { slowTools: true, tellsStart: true, takesNoResult: true, resumesEnded: true } },
  { name: "slow tools, and its own way to go on runs an old yes", calls: ["c1", "c2"], manners: { slowTools: true, resumeRunsYes: true, losesResultBesideYes: true } },
];

const INPUTS: Record<string, Record<string, unknown>> = {
  R: send("R"),
  N: send("N"),
  M: interject("M", "R"),
  // The same message id under a new input. The other text only tells the two apart in what the model read.
  "M again, as a new input": { ...interject("M2", "R"), messages: [{ ...text("M2"), id: "m-M" }] },
  yes: answer("Y", "R", "ask-c1"),
  no: answer("Z", "R", "ask-c1", "declined"),
  other: answer("B", "R", "ask-c2"),
  "yes to the new questions": answer("E", "Y", "ask-c1-more", "resolved", {
    answers: [{ askId: "ask-c1-more", status: "resolved" }, { askId: "host-c2-2", status: "resolved" }],
  }),
  "no and yes in one": answer("W", "R", "ask-c1", "declined", {
    answers: [{ askId: "ask-c1", status: "declined" }, { askId: "ask-c1", status: "resolved" }],
  }),
  "yes to a second question": answer("V", "R", "ask-c1-twice"),
  "yes to the tool inside": answer("I", "R", "ask-i1"),
  stop: stop("S", "R"),
  "stop all": stop("A"),
};

/** Deliveries that stop half-way until "go". */
const HALF: [string, Point][] = [
  ["R", "taken"],
  ["R", "begun"],
  ["M", "judged"],
  ["M", "begun"],
  ["yes", "judged"],
  ["yes", "begun"],
  ["stop all", "begun"],
  ["stop all", "handed over"],
];

type Step = { name: string; run: (play: Play) => void };

function steps(setting: Setting): Step[] {
  const inputs = Object.keys(INPUTS).filter((name) => (name !== "other" || setting.calls.length > 1) && (name !== "yes to the new questions" || setting.manners?.asksInTool !== undefined));
  return [
    ...inputs.map((name) => ({ name, run: (play: Play) => play.deliver(name, play.world.host) })),
    ...["R", "M", "yes"].map((name) => ({ name: `${name} at the second server`, run: (play: Play) => play.deliver(name, play.secondServer()) })),
    ...HALF.map(([name, point]) => ({ name: `${name}, left at "${point}"`, run: (play: Play) => play.leave(name, point) })),
    { name: "go", run: (play) => play.go() },
    { name: "ask", run: (play) => play.withRun((runId) => play.ask(runId)) },
    { name: "ask, and go on", run: (play) => play.withRun((runId) => play.world.framework.ask(runId, "c1")) },
    { name: "a tool asks from inside", run: (play) => play.withRun((runId) => play.world.framework.askInside(runId, "i1")) },
    { name: "the step ends", run: (play) => play.withRun((runId) => play.world.framework.pause(runId)) },
    { name: "ask, and report the call twice", run: (play) => play.withRun((runId) => play.ask(runId, true)) },
    { name: "ask about two calls under one id", run: (play) => play.withRun((runId) => play.askShared(runId)) },
    { name: "finish", run: (play) => play.withRun((runId) => play.world.framework.finish(runId)) },
    { name: "a turn of the framework's own for M", run: (play) => play.withRun((runId) => play.world.framework.ownTurn(runId, "m-M")) },
    { name: "tools end", run: (play) => play.withRun((runId) => play.world.framework.toolsEnd(runId)) },
    { name: "next model call", run: (play) => play.withRun((runId) => play.world.framework.nextModelCall(runId)) },
    { name: "the framework will fail", run: (play) => void (play.world.framework.failNext = true) },
    { name: "a second server starts", run: (play) => play.startSecond() },
    { name: "the first server dies", run: (play) => play.die("first") },
    { name: "the second server dies", run: (play) => play.die("second") },
    { name: "the time of the first question passes", run: (play) => play.expire("c1") },
    { name: "the time of the second question passes", run: (play) => play.expire("c2") },
    { name: "the first server dies, and a slow one begins to recover", run: (play) => play.recoverSlowly() },
    { name: "M at the second server, left at \"begun\"", run: (play) => play.leave("M", "begun", play.secondServer()) },
    { name: "the second server only seems dead, and a slow one begins to recover", run: (play) => play.secondSeemsDead() },
    { name: "the slow one goes on", run: (play) => play.slowGoesOn() },
    { name: "the framework drops the first question", run: (play) => play.withRun((runId) => play.world.framework.drop(runId, "c1")) },
    { name: "go on with the run", run: (play) => play.withRun((runId) => void play.world.host.resume(THREAD, runId)) },
    { name: "shorten", run: (play) => play.shorten() },
  ];
}

interface Left {
  name: string;
  point: Point;
  host: Host;
  read: string;
  end: () => Receipt;
}

class Play {
  readonly world: World;
  #second: Host | undefined;
  #left: Left[] = [];
  /** A server that looked at the work of a dead one and has done nothing yet, and what it saw. */
  #slow: { rest: Generator<Point, void, void>; saw: string } | undefined;
  readonly #taken = new Set<string>();
  readonly #answered = new Set<string>();
  #stoppedAll = false;
  /** What had happened when the first receipt of a stop of R was written. */
  #quiet: { read: number; ran: number } | undefined;
  /** The answer for the tool that waits inside was taken. */
  #yesInside = false;
  harm: string | undefined;

  constructor(readonly setting: Setting, faults: Fault[]) {
    this.world = new World(faults, setting.manners, setting.options);
  }

  secondServer(): Host {
    this.#second ??= this.world.start();
    return this.#second;
  }

  /** It recovers what dead servers left. The runs of living ones are not its business. */
  startSecond(): void {
    const living = () => (this.#conversation()?.runs ?? []).filter((run) => run.state !== "ended" && !this.world.gone.has(run.server)).length;
    const before = living();
    this.secondServer().recover();
    if (living() < before) this.harm = "a server that only started ended the run of a living one";
  }

  withRun(act: (runId: string) => void): void {
    const run = this.#conversation()?.runs.find((other) => other.everyInput.includes("R"));
    if (run !== undefined) act(run.runId);
  }

  ask(runId: string, twice = false): void {
    for (const callId of this.setting.calls) this.world.framework.ask(runId, callId);
    if (twice) this.world.framework.ask(runId, "c1", "ask-c1-twice");
    this.world.framework.pause(runId);
  }

  askShared(runId: string): void {
    for (const callId of ["d1", "d2"]) this.world.framework.ask(runId, callId, "ask-c1");
    this.world.framework.pause(runId);
  }

  deliver(name: string, host: Host): void {
    const open = ["R", "N"].filter((inputId) => host.isOpen(THREAD, inputId));
    const repeated = this.#stoppedAll;
    const receipt = host.submit(INPUTS[name]);
    this.#note(name, receipt);
    if (name !== "stop all") return;
    if (receipt.status === "accepted") this.#stoppedAll = true;
    if (!repeated) return;
    const still = open.filter((inputId) => host.isOpen(THREAD, inputId));
    if (still.length < open.length) this.harm = "a repeated stop ended something that came after it";
  }

  leave(name: string, point: Point, host = this.world.host): void {
    const raw = INPUTS[name];
    if (raw === undefined) return;
    const read = this.world.store.all();
    const delivery = host.take(raw, "ann");
    let step = delivery.next();
    while (!step.done && step.value !== point) step = delivery.next();
    if (step.done) {
      this.#note(name, step.value);
      return;
    }
    const end = (): Receipt => {
      let rest = delivery.next();
      while (!rest.done) rest = delivery.next();
      return rest.value;
    };
    this.#left.push({ name, point, host, read: strip(read), end });
  }

  go(): void {
    const left = this.#left.shift();
    if (left !== undefined) this.#note(left.name, left.end());
  }

  die(which: "first" | "second"): void {
    if (which === "second" && this.#second === undefined) return;
    const dead = which === "first" ? this.world.host : this.secondServer();
    const heir = which === "first" ? (this.#second ?? this.world.start()) : this.world.host;
    this.#second = undefined;
    this.#left = this.#left.filter((left) => left.host !== dead);
    this.world.gone.add(dead.server);
    this.world.framework.crash([dead.server]);
    this.world.host = heir;
    this.listen();
    heir.recover();
  }

  /** The time of the latest question about this call passes. */
  expire(callId: string): void {
    const run = this.#conversation()?.runs.find((other) => other.state === "waiting");
    const ask = run?.asks.filter((other) => other.callId === callId).at(-1);
    if (run === undefined || ask === undefined || ask.state === "ended") return;
    this.world.host.expire(THREAD, run.runId, ask.askId);
    if (this.#conversation()?.runs.some((other) => other.state === "waiting")) return;
    if (ask.state !== "pending") this.harm = "a kept answer was dropped, and its question had not run out";
    // The pause is over, and its answers are gone. If the question comes again, it gets a new answer.
    this.#answered.clear();
  }

  recoverSlowly(): void {
    if (this.#slow !== undefined) return;
    const dead = this.world.host;
    const slow = this.world.start();
    const next = this.world.start();
    this.#left = this.#left.filter((left) => left.host !== dead);
    this.world.gone.add(dead.server);
    this.world.framework.crash([dead.server]);
    this.world.host = next;
    this.listen();
    this.#beginSlowly(slow);
  }

  /** The platform is wrong about it: what it had begun still goes on. */
  secondSeemsDead(): void {
    if (this.#slow !== undefined || this.#second === undefined) return;
    this.world.gone.add(this.#second.server);
    this.#second = undefined;
    this.#beginSlowly(this.world.start());
  }

  #beginSlowly(slow: Host): void {
    const rest = slow.recoverInParts();
    const saw = strip(this.world.store.all());
    // Without anything to conclude it is done at once.
    if (!rest.next().done) this.#slow = { rest, saw };
  }

  slowGoesOn(): void {
    const slow = this.#slow;
    this.#slow = undefined;
    if (slow === undefined) return;
    const known = ["M", "M2"].filter((inputId) => this.#conversation()?.inputs.some((record) => record.inputId === inputId && record.state === "applied"));
    const turns = (inputId: string) => this.#conversation()?.turns.filter((turn) => turn.inputIds.includes(inputId)).length ?? 0;
    const before = known.map(turns);
    for (const point of slow.rest) void point;
    if (known.some((inputId, index) => turns(inputId) > (before[index] ?? 0))) this.harm = "a sender heard 'nobody knows' of a message that is accounted for";
  }

  get #busy(): boolean {
    return this.#left.length > 0 || this.#slow !== undefined;
  }

  shorten(): void {
    if (this.#conversation() !== undefined) this.world.host.shorten(THREAD);
  }

  listen(): void {
    this.world.framework.listen(this.world.host);
  }

  /** Everything that decides how it goes on. The names of servers do not. */
  state(): string {
    // A server that only seems dead can still act: its name decides whose work a record is.
    const servers = [this.world.host.server, this.#second?.server ?? "none", ...this.#left.map((delivery) => delivery.host.server)];
    const left = this.#left.map(({ name, point, host, read }) => [name, point, host.server, read]);
    const seen = [[...this.#taken].sort(), [...this.#answered].sort(), this.#yesInside, this.#quiet, this.#stoppedAll, this.#slow?.saw, this.world.questions];
    let text = JSON.stringify([strip(this.world.store.all()), this.world.framework.state(), left, seen, servers.map((_, index) => index)]);
    for (const [index, server] of servers.entries()) text = text.replaceAll(`"${server}"`, `"live ${index}"`).replaceAll(`\\"${server}\\"`, `\\"live ${index}\\"`);
    return text.replace(/server-\d+/g, "gone") + (this.#second === undefined ? "" : "+");
  }

  /** Takes one step. If a tool ran in it, no question from before may still be open. */
  take(step: Step): void {
    const before = this.#openQuestions();
    // A tool that waits inside is no part of a pause: it runs on its own answer, and the pause does not wait for it.
    const inPause = () => this.world.framework.ran.filter((callId) => callId !== "i1").length;
    const ran = inPause();
    try {
      step.run(this);
    } catch (error) {
      if (!(error instanceof Died) && !(error instanceof Gone)) this.harm = "the host throws, and the sender gets nothing";
    }
    this.listen();
    const still = this.#openQuestions().filter((askId) => before.includes(askId));
    if (inPause() > ran && still.length > 0) this.harm ??= "a tool ran before every question was answered";
    this.world.host.forget(THREAD);
  }

  #openQuestions(): string[] {
    const asks = this.#conversation()?.runs.flatMap((run) => run.asks) ?? [];
    return asks.filter((ask) => ask.state === "pending" && !ask.duringRun).map((ask) => ask.askId);
  }

  look(): string | undefined {
    if (this.harm !== undefined) return this.harm;
    const { world } = this;
    for (const inputId of ["R", "N", "M", "M2"]) if (world.timesRead(inputId) > 1) return `${inputId} was read twice`;
    if (new Set(world.framework.ran).size < world.framework.ran.length) return "a tool ran twice";
    if (world.framework.lost.length > 0) return "the framework lost a message";
    if (this.#yesInside && !world.framework.ran.includes("i1")) return "a yes for a tool that waits inside was taken, and the tool never got it";
    if (this.#answered.has("no and yes in one")) return "two answers to one question were taken";
    if (this.#answered.size > 1) return "two answers to one question counted";
    if (this.#quiet !== undefined && world.timesRead("M") > this.#quiet.read) return "a message was read after the stop's receipt";
    if (this.#quiet !== undefined && world.framework.ran.length > this.#quiet.ran) return "a tool started after the stop's receipt";
    const conversation = this.#conversation();
    if (conversation === undefined) return undefined;
    return this.#lookAtRecord(conversation) ?? (world.fold().needsResync ? "a reader asks for a reload" : undefined);
  }

  #lookAtRecord(conversation: Conversation): string | undefined {
    for (const run of conversation.runs) {
      // A stopped run waits for its last tool, and for nothing else.
      if (run.state !== "waiting" || this.#busy || (run.stopped && this.world.framework.reallyActive(run.runId))) continue;
      const asked = run.asks.filter((ask) => ask.state === "pending").map((ask) => ask.callId);
      const kept = run.calls.filter((call) => call.approved !== undefined && call.ran === "no").map((call) => call.callId);
      const named = [...asked, ...kept];
      if (!run.asks.some((ask) => ask.state === "pending")) return "a run waits, and nobody is asked";
      if (this.world.framework.waiting(run.runId).some((callId) => !named.includes(callId))) return "the framework waits for a call that nobody is asked about";
    }
    // A question that ended without an answer may come again. One that is open or answered may not.
    for (const run of conversation.runs) {
      const asked = run.asks.filter((ask) => ask.state !== "ended").map((ask) => ask.callId);
      if (new Set(asked).size < asked.length) return "the person was asked twice for one call";
    }
    const live = conversation.runs.filter((run) => run.state !== "ended");
    if (this.setting.options?.oneRunAtATime && live.length > 1) return "two runs at once";
    for (const inputId of this.#taken) {
      const known = conversation.inputs.some((record) => record.inputId === inputId) || conversation.removed.includes(inputId);
      if (!known) return `${inputId} was taken, and nothing shows it`;
    }
    for (const inputId of ["M", "M2"]) {
      if (this.world.standing(inputId)?.[NAMES.read] === true && this.world.timesRead(inputId) === 0) return "a sender heard 'read', and nobody read it";
      const report = this.world.standing(inputId);
      const listed = conversation.turns.some((turn) => turn.inputIds.includes(inputId) || turn.joined.includes(inputId));
      if (report?.[NAMES.read] === false && (listed || report.turnIds?.length !== 0)) return "a turn lists a message that was not read";
    }
    if (this.world.standing("M")?.[NAMES.read] === false && this.world.timesRead("M") > 0) return "a message was read, and its sender heard that it was not";
    const told = conversation.events.filter(({ event }) => event["type"] === "turn.error").map(({ event }) => event["turnId"]);
    for (const record of conversation.inputs) {
      const errors = conversation.turns.filter((turn) => turn.inputIds.includes(record.inputId) && told.includes(turn.turnId));
      if (record.handOvers < 2 && errors.length > 1) return "a sender was told twice";
    }
    if (this.#busy) return undefined;
    if (conversation.inputs.some((record) => record.state === "taken" || record.state === "begun")) return "an input stays half applied";
    if (live.length === 0 && conversation.inputs.some((record) => record.state === "held" || record.state === "kept")) return "a held input waits for ever";
    if (live.some((run) => run.state === "running" && !this.world.framework.reallyActive(run.runId))) return "a run stays open that is over";
    const ended = conversation.runs.filter((run) => run.state === "ended" && !run.stopped);
    // A tool can outlast its run, but only if the host asked the framework to stop.
    const { framework } = this.world;
    if (ended.some((run) => framework.reallyActive(run.runId) && !framework.wasStopped(run.runId))) return "the host gave up a run that goes on";
    const sent = this.world.events("hitl.ask").map((event) => event["askId"]);
    const named = ["R", "N", ...this.#taken].flatMap((inputId) => this.world.standing(inputId)?.asks ?? []);
    if (named.some(({ askId }) => !sent.includes(askId))) return "a report names a question that readers do not have";
    for (const inputId of ["R", "N", ...this.#taken]) {
      const shown = this.world.shows(inputId);
      // An answer opens a turn of its own: from then on the run is that of the answer.
      const asksInside = (run: RunRecord) => run.asks.some((ask) => ask.duringRun && ask.state === "pending" && ask.heldBy.includes(inputId));
      const isLive = live.some((run) => run.inputs.includes(inputId) || asksInside(run));
      if (isLive && shown === "ended") return `${inputId} is shown as ended while it runs`;
      // An answer for a tool that waits inside joins the turn of its run, as a message into the run does.
      const joined = (run: RunRecord) => conversation.turns.some((turn) => turn.turnId === run.turnId && turn.joined.includes(inputId));
      const served = conversation.runs.filter((run) => run.everyInput.includes(inputId) || run.messages.some((message) => message.inputId === inputId) || joined(run));
      const goesOn = served.some((run) => run.state !== "ended" || this.world.framework.reallyActive(run.runId));
      const waits = served.some((run) => run.state === "waiting") && !served.some((run) => this.world.framework.reallyActive(run.runId));
      if (waits && shown === "working") return `${inputId} is shown as working, and its tool is gone`;
      if (!goesOn && shown === "working") return `${inputId} is shown as working after its end`;
      if (!isLive && shown === "waiting") return `${inputId} is shown as waiting after its end`;
    }
    return undefined;
  }

  #note(name: string, receipt: Receipt): void {
    const inputId = String(INPUTS[name]?.["inputId"]);
    if (receipt.status !== "rejected" && !name.startsWith("stop")) this.#taken.add(inputId);
    if (name === "yes to the tool inside" && (receipt.status === "accepted" || receipt.status === "held")) this.#yesInside = true;
    if (receipt.status === "accepted" || receipt.status === "held") if (["yes", "no", "no and yes in one", "yes to a second question"].includes(name)) this.#answered.add(name);
    if (receipt.status !== "accepted" || !receipt.stopped?.some((entry) => entry.inputId === "R")) return;
    this.#quiet ??= { read: this.world.timesRead("M"), ran: this.world.framework.ran.length };
  }

  #conversation(): Conversation | undefined {
    return this.world.host.conversation(THREAD);
  }
}

/** What decides nothing later: the events that were sent, and how high the counters are. */
function strip(rows: Conversation[]): string {
  return JSON.stringify(rows, (member, value: unknown) => (["events", "report", "count", "order", "invoke"].includes(member) ? undefined : value));
}

export interface Found {
  sequences: number;
  states: number;
  /** Each harm with the shortest sequence that led to it. */
  harms: Map<string, string[]>;
}

/** Follows every sequence of `depth` steps after `start`. */
export function search(setting: Setting, depth: number, faults: Fault[] = [], start: string[] = []): Found {
  const every = steps(setting);
  const first = start.map((name) => {
    const step = every.find((other) => other.name === name);
    if (step === undefined) throw new Error(`no step "${name}"`);
    return step;
  });
  const done = new Map<string, number>();
  const found: Found = { sequences: 0, states: 0, harms: new Map() };

  const follow = (path: Step[], before: string): void => {
    for (const step of every) {
      const sequence = [...path, step];
      const play = replay(setting, faults, sequence);
      found.sequences += 1;
      const harm = play.look();
      if (harm !== undefined) {
        const known = found.harms.get(harm);
        if (known === undefined || known.length > sequence.length) found.harms.set(harm, sequence.map(({ name }) => name));
        continue;
      }
      const state = play.state();
      const left = depth + first.length - sequence.length;
      if (left === 0 || state === before || (done.get(state) ?? -1) >= left) continue;
      done.set(state, left);
      follow(sequence, state);
    }
  };
  follow(first, replay(setting, faults, first).state());
  found.states = done.size;
  return found;
}

function replay(setting: Setting, faults: Fault[], sequence: Step[]): Play {
  const play = new Play(setting, faults);
  for (const step of sequence) play.take(step);
  return play;
}
