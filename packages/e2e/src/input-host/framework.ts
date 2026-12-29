// A stand-in for an agent framework. It knows nothing of AgJSON, of input ids or of the host's rules. It does what it
// is told, also twice, and it counts what it was given, so that a test sees what an input really caused.
import type { AgMessage } from "@silverprotocol/core";
import { Died } from "./store.js";

/** The ways in which a framework can be unkind. All are off by default. */
export interface Manners {
  /** A tool goes on until a test ends it. */
  slowTools?: boolean;
  /** A message into a running run waits inside until the next model call, also after a stop. */
  queues?: boolean;
  /** It says when a model has read a message that came into a running run. Most do not. */
  tellsRead?: boolean;
  /** It has no way to give back a message it was handed. */
  keepsMessages?: boolean;
  /** It ignores a stop. */
  deaf?: boolean;
  /** It cannot say whether anything still runs. */
  silent?: boolean;
  /** A message drops the call that waits for an answer. */
  dropsCalls?: boolean;
  /** It finishes a run inside the call that starts it. */
  instant?: boolean;
  /** It can go on with a run that was ended, not only with one whose process died. */
  resumesEnded?: boolean;
  /**
   * This call asks something new once it has its answer, and the framework puts the other answers of that step back:
   * those calls wait again.
   */
  asksInTool?: string;
  /** It reports only the first of several waiting calls. The others stand only in its list. */
  reportsFirstCallOnly?: boolean;
  /** It takes answers alone: a message in the same call never reaches the model, and nothing says so. */
  answersAlone?: boolean;
  /** A run lives in the process that started it: for any other one a stop does nothing, and nobody there can ask about it. */
  ownRunsOnly?: boolean;
  /** Its model takes no audio: such a part never reaches it, and nothing says so. */
  noAudio?: boolean;
  /** It says that a call starts, before the call does anything. */
  tellsStart?: boolean;
  /** For a call that waits it takes a yes or a no, and no result of the host's own. */
  takesNoResult?: boolean;
  /** A result that comes beside a yes for another call never reaches the model, and nothing says so. */
  losesResultBesideYes?: boolean;
  /** Its own way to go on with a run acts on every yes that it had, without a question. */
  resumeRunsYes?: boolean;
}

/** What a question says beside its ids. `duringRun`: the tool waits inside, and the run goes on meanwhile. */
export interface Words {
  message?: string;
  reason?: string;
  duringRun?: true;
  /** The kinds of yes that it takes. A yes has to name one of them. */
  grantModes?: { id: string; label: string }[];
}

interface Run {
  id: string;
  state: "running" | "parked" | "over" | "died";
  waiting: string[];
  queue: AgMessage[];
  /** Messages that came with answers. The model reads them when every tool of the step has ended. */
  beside: AgMessage[];
  tools: string[];
  answered: string[];
  stopping: boolean;
  /** The ids of the messages it was handed. */
  got: string[];
  /** The calls that got a yes. */
  yes: string[];
  /** Results that the host gave for a call. The model reads them with its next call. */
  results: { callId: string; text: string }[];
  /** Calls that wait for an answer inside their tool, while the run goes on. */
  inside: string[];
}

/** What the framework reports. The host implements it. */
export interface Listener {
  /** The name of the server process that listens. */
  readonly server: string;
  /** The model has written a text. */
  onText(runId: string, text: string): void;
  onAsk(runId: string, askId: string, callId: string, words?: Words): void;
  /** It leaves this call to whoever runs it: it asks nobody, and waits for the result. */
  onLeft(runId: string, callId: string): void;
  /** The call starts now. */
  onToolStart(runId: string, callId: string): void;
  /** A tool that waited inside for an answer waits no longer. */
  onWaitOver(runId: string, callId: string): void;
  onPause(runId: string, waiting: string[]): void;
  onToolDone(runId: string, callId: string): void;
  onOwnTurn(runId: string, messageId: string): void;
  onRead(runId: string, messageIds: string[]): void;
  onEnd(runId: string): void;
}

export class Framework {
  readonly #runs = new Map<string, Run>();
  readonly #homes = new Map<string, string>();
  #listener: Listener | undefined;
  readonly #listeners = new Map<string, Listener>();
  /** Every message a model read, by its text. */
  readonly read: string[] = [];
  /** Every tool that ran, by its call. */
  readonly ran: string[] = [];
  /** Messages handed over for a run that was over: a real framework loses them without a word. */
  readonly lost: string[] = [];
  readonly settings: Record<string, unknown>[] = [];
  /** What a model read as the result of a call, where the host gave it. */
  readonly told: { callId: string; text: string }[] = [];
  modelCalls = 0;
  /** How many audio parts a model got. */
  heard = 0;
  failNext = false;
  dieInTool = false;
  /** What happens just before the framework hears of the next stop: a server can die there, or be overtaken. */
  beforeStop: (() => void) | undefined;

  constructor(readonly manners: Manners = {}) {}

  listen(listener: Listener): void {
    this.#listener = listener;
    this.#listeners.set(listener.server, listener);
  }

  #hostOf(runId: string): Listener {
    const own = this.manners.ownRunsOnly ? this.#listeners.get(this.#homes.get(runId) ?? "") : undefined;
    const listener = own ?? this.#listener;
    if (listener === undefined) throw new Error("nobody listens");
    return listener;
  }

  #isOutOfReach(runId: string, server: string): boolean {
    return this.manners.ownRunsOnly === true && this.#homes.get(runId) !== server;
  }

  // ---- told by the host ----

  /** The run lives in this server's process from now on. */
  settle(runId: string, server: string): void {
    this.#homes.set(runId, server);
  }

  start(runId: string, messages: AgMessage[], settings: Record<string, unknown>): void {
    this.#runs.set(runId, { id: runId, state: "running", waiting: [], queue: [], beside: [], tools: [], answered: [], stopping: false, got: [], yes: [], results: [], inside: [] });
    this.#fail();
    this.settings.push(settings);
    this.#model(messages);
    if (this.manners.instant) this.finish(runId);
  }

  message(runId: string, messages: AgMessage[]): void {
    this.#fail();
    const run = this.#runs.get(runId);
    if (this.manners.dropsCalls && run?.state === "parked") {
      run.waiting = [];
      run.state = "running";
    }
    if (run?.state !== "running") {
      this.lost.push(...messages.map(textOf));
      return;
    }
    run.got.push(...messages.map((message) => message.id));
    if (this.manners.queues) run.queue.push(...messages);
    else this.#readInRun(runId, messages);
  }

  /** The answers of a pause, all in one step, and a message beside them. It runs the approved tools by itself. */
  answers(runId: string, answers: { callId: string; approved: boolean; result?: string }[], messages: AgMessage[] = []): void {
    this.#fail();
    const run = this.#runs.get(runId);
    if (run === undefined) return;
    const known = answers.filter((answer) => run.waiting.includes(answer.callId));
    run.waiting = run.waiting.filter((callId) => !known.some((answer) => answer.callId === callId));
    run.answered.push(...known.map((answer) => answer.callId));
    if (known.length > 0) run.state = "running";
    run.yes.push(...known.filter((answer) => answer.approved).map((answer) => answer.callId));
    const isLost = this.manners.losesResultBesideYes === true && known.some((answer) => answer.approved);
    for (const { callId, result } of known) if (result !== undefined && !isLost) run.results.push({ callId, text: result });
    if (!this.manners.answersAlone) {
      run.beside.push(...messages);
      run.got.push(...messages.map((message) => message.id));
    }
    for (const [index, { callId, approved }] of known.entries()) {
      if (!approved) continue;
      if (this.manners.tellsStart) this.#hostOf(runId).onToolStart(runId, callId);
      this.ran.push(callId);
      if (this.dieInTool) {
        this.dieInTool = false;
        throw new Died("in a tool");
      }
      if (this.manners.slowTools) run.tools.push(callId);
      else this.#hostOf(runId).onToolDone(runId, callId);
      if (this.manners.asksInTool !== callId) continue;
      const back = known.slice(index + 1).map((answer) => answer.callId);
      run.waiting.push(...back);
      run.answered = run.answered.filter((other) => !back.includes(other));
      this.ask(runId, `${callId}-more`);
      this.pause(runId);
      return;
    }
    if (known.length > 0) this.modelCalls += 1;
    this.#readBeside(run);
  }

  /** The host's own result for a call that waits. The run goes on once nothing waits any more. */
  result(runId: string, callId: string, text: string): void {
    this.#fail();
    const run = this.#runs.get(runId);
    if (run === undefined || !run.waiting.includes(callId)) return;
    run.waiting = run.waiting.filter((other) => other !== callId);
    run.answered.push(callId);
    run.results.push({ callId, text });
    if (run.waiting.length > 0) return;
    run.state = "running";
    this.modelCalls += 1;
    this.#readBeside(run);
  }

  /** The answer for a tool that waits inside. The run went on all the time. */
  reply(runId: string, callId: string, approved: boolean): void {
    this.#fail();
    const run = this.#runs.get(runId);
    if (run === undefined || !run.inside.includes(callId)) return;
    run.inside = run.inside.filter((other) => other !== callId);
    if (approved) this.ran.push(callId);
    this.#hostOf(runId).onToolDone(runId, callId);
  }

  /** The calls that wait for an answer, as the framework itself lists them. */
  waiting(runId: string): string[] {
    return [...(this.#runs.get(runId)?.waiting ?? [])];
  }

  /** Takes back what waits inside for the next model call. */
  withdraw(runId: string): void {
    const run = this.#runs.get(runId);
    if (run === undefined) return;
    run.beside = [];
    if (!this.manners.keepsMessages) run.queue = [];
  }

  /** Ends a run, but not a tool that is already running. */
  stop(runId: string, server: string): void {
    const before = this.beforeStop;
    this.beforeStop = undefined;
    before?.();
    if (this.#isOutOfReach(runId, server)) return;
    const run = this.#runs.get(runId);
    if (run === undefined) return;
    run.stopping = true;
    if (this.manners.deaf) return;
    run.inside = [];
    if (run.state === "parked") {
      run.waiting = [];
      run.state = "over";
    }
    if (run.state === "running" && run.tools.length === 0) run.state = "over";
  }

  /** true, false, or undefined for "I can't say". */
  active(runId: string, server: string): boolean | undefined {
    return this.manners.silent || this.#isOutOfReach(runId, server) ? undefined : this.reallyActive(runId);
  }

  canResume(runId: string): boolean {
    const state = this.#runs.get(runId)?.state;
    return state === "died" || (state === "over" && this.manners.resumesEnded === true);
  }

  /** Goes on with a run whose process died. It may ask again about the calls it had answers for. */
  resume(runId: string): void {
    const run = this.#runs.get(runId);
    if (run === undefined) return;
    run.state = "running";
    run.stopping = false;
    if (this.manners.resumeRunsYes) this.ran.push(...run.answered.filter((callId) => run.yes.includes(callId)));
    const again = this.manners.resumeRunsYes ? [] : run.answered.splice(0);
    for (const callId of again) this.ask(runId, callId, `${callId}-again`);
    if (again.length > 0) this.pause(runId);
  }

  // ---- driven by a test ----

  /** It was asked to stop this run. A tool can still go on. */
  wasStopped(runId: string): boolean {
    return this.#runs.get(runId)?.stopping ?? false;
  }

  reallyActive(runId: string): boolean {
    const run = this.#runs.get(runId);
    if (run === undefined) return false;
    return run.tools.length > 0 || (run.state === "running" && (this.manners.deaf === true || !run.stopping));
  }

  /** The model writes a text. */
  say(runId: string, text: string): void {
    if (this.reallyActive(runId)) this.#hostOf(runId).onText(runId, text);
  }

  /** The model calls a tool that needs an answer first. */
  ask(runId: string, callId: string, askId = `ask-${callId}`, words: Words = {}): void {
    const run = this.#runs.get(runId);
    if (run?.state !== "running" || run.tools.length > 0) return;
    run.waiting.push(callId);
    if (this.manners.reportsFirstCallOnly && run.waiting.length > 1) return;
    this.#hostOf(runId).onAsk(runId, askId, callId, words);
  }

  /** The model calls a tool that the framework doesn't run. It asks nobody and waits for the result. */
  leave(runId: string, callId: string): void {
    const run = this.#runs.get(runId);
    if (run?.state !== "running" || run.tools.length > 0) return;
    run.waiting.push(callId);
    this.#hostOf(runId).onLeft(runId, callId);
  }

  /** A tool that already runs asks something and waits for the answer. The run is not paused by it. */
  askInside(runId: string, callId: string, askId = `ask-${callId}`, words: Words = {}): void {
    const run = this.#runs.get(runId);
    if (run?.state !== "running") return;
    run.inside.push(callId);
    this.#hostOf(runId).onAsk(runId, askId, callId, { ...words, duringRun: true });
  }

  /** The tool gives up waiting. */
  stopWaiting(runId: string, callId: string): void {
    const run = this.#runs.get(runId);
    if (run === undefined || !run.inside.includes(callId)) return;
    run.inside = run.inside.filter((other) => other !== callId);
    this.#hostOf(runId).onWaitOver(runId, callId);
  }

  /** The step is over and the run waits. */
  pause(runId: string): void {
    const run = this.#runs.get(runId);
    if (run?.state !== "running" || run.waiting.length === 0) return;
    run.state = "parked";
    this.#hostOf(runId).onPause(runId, [...run.waiting]);
  }

  /** It no longer waits for this call: somebody else has decided it, or it gave the call up. It says so only in its list. */
  drop(runId: string, callId: string): void {
    const run = this.#runs.get(runId);
    if (run !== undefined) run.waiting = run.waiting.filter((other) => other !== callId);
  }

  /** The next model call reads what waited inside, also after a stop. */
  nextModelCall(runId: string): void {
    const run = this.#runs.get(runId);
    if (run !== undefined) this.#readInRun(runId, run.queue.splice(0));
  }

  toolsEnd(runId: string): void {
    const run = this.#runs.get(runId);
    if (run === undefined || run.tools.length === 0) return;
    for (const callId of run.tools.splice(0)) this.#hostOf(runId).onToolDone(runId, callId);
    if (!run.stopping || this.manners.deaf) {
      this.#readBeside(run);
      return;
    }
    run.state = "over";
    this.#hostOf(runId).onEnd(runId);
  }

  /** It serves a message it was handed in a turn of its own, and names it by its own id for the message. */
  ownTurn(runId: string, messageId: string): void {
    const run = this.#runs.get(runId);
    if (run?.state === "running" && run.got.includes(messageId)) this.#hostOf(runId).onOwnTurn(runId, messageId);
  }

  finish(runId: string): void {
    const run = this.#runs.get(runId);
    if (run?.state !== "running" || run.tools.length > 0) return;
    run.state = "over";
    this.#hostOf(runId).onEnd(runId);
  }

  /** These processes are gone. What ran there is lost; what waited for an answer is on disk. */
  crash(servers: string[]): void {
    for (const run of this.#runs.values()) {
      if (!servers.includes(this.#homes.get(run.id) ?? "")) continue;
      run.queue = [];
      run.tools = [];
      run.inside = [];
      run.results = [];
      if (run.state === "running") run.state = "died";
    }
  }

  /** Everything that decides how it goes on, for a search that must know when two states are the same. */
  state(): unknown {
    return [[...this.#runs.values()], [...this.#homes], this.read, this.ran, this.lost, this.failNext, this.told];
  }

  #fail(): void {
    if (!this.failNext) return;
    this.failNext = false;
    throw new Error("PLANTED text of the framework");
  }

  #readInRun(runId: string, messages: AgMessage[]): void {
    this.#model(messages);
    if (this.manners.tellsRead && messages.length > 0) this.#hostOf(runId).onRead(runId, messages.map((message) => message.id));
  }

  #readBeside(run: Run): void {
    if (run.tools.length > 0) return;
    this.told.push(...run.results.splice(0));
    this.#readInRun(run.id, run.beside.splice(0));
  }

  #model(messages: AgMessage[]): void {
    if (messages.length === 0) return;
    this.modelCalls += 1;
    this.read.push(...messages.map(textOf));
    if (this.manners.noAudio) return;
    this.heard += messages.flatMap((message) => message.content).filter((block) => block.type === "audio").length;
  }
}

function textOf(message: AgMessage): string {
  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}
