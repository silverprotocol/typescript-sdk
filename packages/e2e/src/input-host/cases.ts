// The cases for the sample host. Each runs on the honest host, and again on a host with one fault: then it must fail,
// and with the message that names the harm.
import { AgEvent, ingestAgEvents, JsonValue, Reducer } from "@silverprotocol/core";
import { canonical } from "./check.js";
import { Framework, type Manners } from "./framework.js";
import { ASKED_AGAIN, Host, notKnown, type Conversation, type HostOptions, type Point, type Receipt, type Standing } from "./host.js";
import { NAMES, type Fault } from "./names.js";
import { Died, Store } from "./store.js";

export const THREAD = "t1";

// ---------------------------------------------------------------- inputs

type Raw = Record<string, unknown>;

export function text(value: string): Raw {
  return { id: `m-${value}`, role: "user", content: [{ type: "text", text: value }] };
}

function envelope(inputId: string, more: Raw): Raw {
  return { protocol: "agjson", version: NAMES.version, threadId: THREAD, turnId: `turn-of-${inputId}`, inputId, ...more };
}

export const send = (inputId: string, more: Raw = {}): Raw => envelope(inputId, { kind: "send", messages: [text(inputId)], ...more });

export const answer = (inputId: string, forInputId: string, askId: string, status = "resolved", more: Raw = {}): Raw =>
  envelope(inputId, { kind: "send", forInputId, answers: [{ askId, status }], ...more });

/** The result of a call that a client ran. */
export const result = (inputId: string, forInputId: string, toolCallId: string, more: Raw = {}): Raw =>
  envelope(inputId, { kind: "send", forInputId, results: [{ toolCallId, outcome: "ok", content: [{ type: "text", text: `client ran ${toolCallId}` }] }], ...more });

export const interject = (inputId: string, intoInputId: string): Raw => envelope(inputId, { kind: "interject", intoInputId, messages: [text(inputId)] });

export const stop = (inputId: string, ...inputIds: string[]): Raw =>
  envelope(inputId, { kind: "stop", target: inputIds.length > 0 ? { type: "inputs", inputIds } : { type: "thread" } });

// ---------------------------------------------------------------- a world for a case

export type Options = Omit<HostOptions, "store" | "framework" | "server" | "isGone">;

/** One store, one framework, and as many servers as a case starts. */
export class World {
  readonly store = new Store<Conversation>();
  readonly framework: Framework;
  readonly gone = new Set<string>();
  host: Host;
  #servers = 0;

  constructor(readonly faults: Fault[], manners: Manners = {}, readonly options: Options = {}) {
    this.framework = new Framework(manners);
    this.host = this.start();
  }

  /** Another server process on the same store. The framework reports to the newest one. */
  start(): Host {
    this.#servers += 1;
    const isGone = (server: string) => this.gone.has(server);
    return new Host({ ...this.options, faults: this.faults, store: this.store, framework: this.framework, server: `server-${this.#servers}`, isGone });
  }

  /** The current server dies, and a new one takes over. */
  crash(): void {
    this.gone.add(this.host.server);
    this.framework.crash([this.host.server]);
    this.host = this.start();
    this.host.recover();
  }

  get conversation(): Conversation {
    const conversation = this.host.conversation(THREAD);
    if (conversation === undefined) throw new Error("no conversation");
    return conversation;
  }

  /** The run that an input is in, also after it ended. */
  run(inputId: string): string {
    const run = this.conversation.runs.find((other) => other.everyInput.includes(inputId));
    if (run === undefined) throw new Error(`no run for ${inputId}`);
    return run.runId;
  }

  /** The run of this input asks these questions, one for each call, and waits. */
  asks(inputId: string, ...callIds: string[]): void {
    for (const callId of callIds) this.framework.ask(this.run(inputId), callId);
    this.framework.pause(this.run(inputId));
  }

  /** The server hands these answers over and dies in the first tool that they start. A new one goes on with the run. */
  diesInTool(raw: Raw): void {
    this.framework.dieInTool = true;
    try {
      this.host.submit(raw);
    } catch (error) {
      if (!(error instanceof Died)) throw error;
    }
    this.crash();
  }

  /** The questions of the last pause, as its close names them. */
  paused(): Raw[] {
    const outcome = this.events("turn.done").at(-1)?.["outcome"] as { asks?: Raw[] } | undefined;
    return outcome?.asks ?? [];
  }

  /** How often a model read that nobody knows whether this call ran: as its result, and as a text. */
  timesToldOf(callId: string): number {
    return this.framework.told.filter((one) => one.callId === callId && one.text === notKnown({ callId })).length + this.timesRead(notKnown({ callId }));
  }

  finish(inputId: string): void {
    this.framework.finish(this.run(inputId));
  }

  /** Leaves a delivery at a point. The result ends it. */
  leave(raw: Raw, point: Point, host = this.host, submitter = "ann"): () => Receipt {
    const delivery = host.take(raw, submitter);
    let step = delivery.next();
    while (!step.done && step.value !== point) step = delivery.next();
    if (step.done) throw new Error(`the delivery never came to "${point}"`);
    return () => {
      let rest = delivery.next();
      while (!rest.done) rest = delivery.next();
      return rest.value;
    };
  }

  timesRead(message: string): number {
    return this.framework.read.filter((other) => other === message).length;
  }

  get questions(): number {
    return this.events("hitl.ask").length;
  }

  events(type: string): Raw[] {
    return (this.host.conversation(THREAD)?.events ?? []).map((entry) => entry.event).filter((event) => event["type"] === type);
  }

  /** The texts that readers got, in this order. */
  said(): unknown[] {
    return this.events("text.delta").map((event) => event["delta"]);
  }

  /** How the turns that name an input ended, as the stream says it. */
  ends(inputId: string): string[] {
    const turnIds = this.events("turn.start").filter((event) => listOf(event["inputIds"]).includes(inputId)).map((event) => event["turnId"]);
    const ends = ["turn.done", "turn.error", "turn.abort"].flatMap((type) => this.events(type));
    return ends.filter((event) => turnIds.includes(event["turnId"])).map((event) => String(event["type"]));
  }

  /** What a reader's fold holds of each turn whose start names an input: its id, its outcome, and how many ends were sent. */
  folded(inputId: string): { turnId: string; outcome: string; ends: number }[] {
    const starts = this.events("turn.start").filter((event) => listOf(event["inputIds"]).includes(inputId));
    const ends = ["turn.done", "turn.error", "turn.abort"].flatMap((type) => this.events(type));
    const turns = this.fold().result().turns;
    return starts.map(({ turnId }) => ({
      turnId: String(turnId),
      outcome: turns.find((turn) => turn.turnId === turnId)?.outcome?.type ?? "open",
      ends: ends.filter((event) => event["turnId"] === turnId).length,
    }));
  }

  /** What a reader holds of the host's reports: for each input the one with the greatest number, whatever came last. */
  standing(inputId: string): Standing | undefined {
    const reports = this.events("input.update").flatMap((event) => event["inputs"] as Standing[]);
    const own = reports.filter((report) => report.inputId === inputId);
    return own.reduce<Standing | undefined>((held, report) => (held === undefined || report[NAMES.reportNumber] > held[NAMES.reportNumber] ? report : held), undefined);
  }

  /** The report says that a message was not read, that no turn served it, and that nothing more comes. */
  saysNotRead(inputId: string): boolean {
    const report = this.standing(inputId);
    return report?.[NAMES.read] === false && report.turnIds?.length === 0 && this.shows(inputId) === "ended";
  }

  /** What a client shows for an input. */
  shows(inputId: string): "working" | "not known" | "waiting" | "ended" {
    const report = this.standing(inputId);
    const turns = this.conversation.turns.filter((turn) => turn.inputIds.includes(inputId) || report?.turnIds?.includes(turn.turnId));
    if (turns.some((turn) => turn.state === "open") || (report?.running?.length ?? 0) > 0) return "working";
    // An open question is known, whatever else is not: somebody has to answer it.
    if ((report?.asks?.length ?? 0) > 0) return "waiting";
    if (report === undefined || report.running === undefined || report.asks === undefined) return "not known";
    // A missing list was not reported. It is neither an end nor a sign that nothing began.
    if (turns.length === 0 && report.turnIds === undefined) return "not known";
    return "ended";
  }

  /** Folds what a client gets, in the order it was sent. */
  fold(): Reducer {
    const reader = new Reducer();
    for (const { event } of this.conversation.events) {
      if (!AgEvent.safeParse(event).success) throw new Error(`not an event: ${JSON.stringify(event)}`);
      for (const known of ingestAgEvents([JsonValue.parse(event)])) reader.push(known);
    }
    return reader;
  }
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The one assertion of the cases. `harm` says what went wrong for the person, and a fault has to be found by it. */
export function expect(actual: unknown, wanted: unknown, harm: string): void {
  if (canonical(actual) !== canonical(wanted)) throw new Error(`${harm}: ${JSON.stringify(actual)}, not ${JSON.stringify(wanted)}`);
}

const notOpen = { class: "not-open" };
const notNow = { class: NAMES.notNow };
/** An input is refused because the host would not apply the message that it requires. */
const requiredMessage = { class: "not-implemented", path: ["require"], entries: ["messages"] };
const AUDIO = { type: "audio", source: { type: "url", url: "https://example.com/a.wav" }, mimeType: "audio/wav" };

// ---------------------------------------------------------------- the cases

export interface Case {
  name: string;
  /** Faults that this case has to find, each with the harm it has to name. A list breaks several rules at once. */
  finds: [Fault | Fault[], string][];
  run: (faults: Fault[]) => void;
}

export const FORM: Case[] = [
  {
    name: "an id has 1 to 128 letters, digits, dots, underscores or hyphens",
    finds: [["takes any string as an id", "a bad id got through"]],
    run: (faults) => {
      const world = new World(faults);
      const bad = [send("a/b"), send(""), send("x".repeat(129)), answer("Y", "a b", "ask-1"), interject("M", "ü"), stop("S", "R", "a/b")];
      const paths = bad.map((raw) => world.host.submit(raw).rejection?.path);
      expect(paths, [["inputId"], ["inputId"], ["inputId"], ["forInputId"], ["intoInputId"], ["target", "inputIds", 1]], "a bad id got through");
    },
  },
  {
    name: "an empty conversation id is refused: two senders never share a conversation by it",
    finds: [["takes an empty conversation id", "an empty id was taken"]],
    run: (faults) => {
      const world = new World(faults);
      const got = ["ann", "bob"].map((sender) => world.host.submit(send(`X-${sender}`, { threadId: "" }), sender).rejection);
      const refusal = { class: "malformed", path: ["threadId"] };
      expect(got, [refusal, refusal], "an empty id was taken");
      expect(world.host.conversation("") ?? null, null, "an empty id was taken");
    },
  },
  {
    name: "an empty list and an old kind are refused at their place",
    finds: [["takes an empty list where one has to name something", "wrong refusal"]],
    run: (faults) => {
      const world = new World(faults);
      const empty = { type: "inputs", inputIds: [] };
      const raws = [{ ...stop("S"), target: empty }, { ...interject("M", "R"), messages: [] }, { ...send("X"), kind: "resume" }, { ...send("X"), require: [] }];
      const got = raws.map((raw) => world.host.submit(raw).rejection);
      const malformed = (...path: unknown[]) => ({ class: "malformed", path });
      expect(got, [malformed("target", "inputIds"), malformed("messages"), { class: "unknown-value", path: ["kind"] }, malformed("require")], "wrong refusal");
    },
  },
  {
    name: "a list with nothing in it carries nothing: a send with nothing else is refused at that place",
    finds: [["takes a message list with nothing in it", "a send with nothing in it was taken"]],
    run: (faults) => {
      const world = new World(faults);
      const empty = { messages: [], answers: [], results: [] };
      const cases = [[{ messages: [] }, "messages"], [empty, "messages"], [{ answers: [] }, "answers"], [{ results: [] }, "results"], [{ messages: [], forInputId: "R", answers: [] }, "forInputId"], [{ messages: [text("X")], forInputId: "R" }, "forInputId"]] as const;
      for (const [more, place] of cases) {
        const { messages: _, ...bare } = send("X");
        const got = world.host.submit({ ...bare, ...more });
        expect(got.rejection, { class: "malformed", path: [place] }, "a send with nothing in it was taken");
      }
      expect([world.host.conversation(THREAD) ?? null, world.framework.modelCalls], [null, 0], "it left something behind");
    },
  },
  {
    name: "a setting the sender may not set is not applied, and the receipt says so",
    finds: [
      ["applies any setting", "the setting reached the framework"],
      ["drops a setting silently", "nobody was told"],
    ],
    run: (faults) => {
      const world = new World(faults);
      const raw = { ...send("X"), kind: "start", run: { model: "big" } };
      const got = world.host.submit(raw);
      expect(world.framework.settings, [{}], "the setting reached the framework");
      expect(got.notApplied, [{ path: ["run", "model"] }], "nobody was told");
      const required = world.host.submit({ ...raw, inputId: "X2", require: ["run"] });
      expect(required.rejection, { class: "not-implemented", path: ["require"], entries: ["run"] }, "a required setting was skipped");
    },
  },
];

export const SETTINGS_OF_AN_INPUT: Case[] = [
  {
    name: "a setting ends with its input: the next run has the server's own",
    finds: [["keeps the settings of an earlier input", "a setting of an earlier input went on"]],
    run: (faults) => {
      const world = new World(faults, {}, { settings: ["model"] });
      world.host.submit({ ...send("X"), kind: "start", run: { model: "big" } });
      world.finish("X");
      world.host.submit(send("Y"));
      expect(world.framework.settings, [{ model: "big" }, {}], "a setting of an earlier input went on");
      const beside = world.host.submit({ ...send("Z"), run: { model: "big" } });
      expect([beside.notApplied, world.framework.settings.at(-1)], [[{ path: ["run"] }], {}], "the receipt says that a setting was not applied, and it was");
    },
  },
  {
    name: "an address that nobody decided on: it is not used, and the receipt names the member and none of its values",
    finds: [
      ["applies any setting", "the address was used"],
      ["repeats what it did not apply", "a secret of the sender came back"],
    ],
    run: (faults) => {
      const world = new World(faults);
      const pushNotification = { url: "https://example.com/hook", token: "PLANTED-1", authentication: { schemes: ["Bearer"], credentials: "PLANTED-2" } };
      const got = world.host.submit({ ...send("X"), kind: "start", run: { pushNotification } });
      expect(world.framework.settings, [{}], "the address was used");
      expect(JSON.stringify([got, world.conversation.events]).includes("PLANTED"), false, "a secret of the sender came back");
      expect(got.notApplied, [{ path: ["run", "pushNotification"] }], "nobody was told");
    },
  },
];

export const PARTS: Case[] = [
  {
    name: "a part of a message that the framework cannot take: the receipt names its place, and the rest is handed over",
    finds: [
      ["leaves out a part of a message without a word", "a part was left out, and its sender was not told"],
      ["drops the rest of a message with the part", "the rest of the message was not handed over"],
      ["takes an input without what it requires", "it was taken without what it requires"],
      ["takes an empty message", "an empty message was taken"],
    ],
    run: (faults) => {
      const audio = { type: "audio", source: { type: "url", url: "https://example.com/a.wav" }, mimeType: "audio/wav" };
      const spoken = { ...text("hear this"), content: [{ type: "text", text: "hear this" }, audio] };
      const path = ["messages", 1, "content", 1];
      const able = new World(faults);
      expect(able.host.submit(send("R", { messages: [text("one"), spoken] })).notApplied ?? [], [], "it names a part that was handed over");
      expect(able.framework.heard, 1, "the model did not get the part");

      const world = new World(faults, { noAudio: true }, { oneRunAtATime: true });
      const inputs = [send("R", { messages: [text("one"), spoken] }), { ...interject("M", "R"), messages: [text("two"), spoken] }, send("H", { messages: [text("three"), spoken] })];
      const got = inputs.map((raw) => world.host.submit(raw));
      expect(got.map((one) => one.status), ["accepted", "accepted", "held"], "wrong receipts");
      expect(got.map((one) => one.notApplied), [[{ path }], [{ path }], [{ path }]], "a part was left out, and its sender was not told");
      expect(world.timesRead("hear this"), 2, "the rest of the message was not handed over");

      const must = world.host.submit(send("Q", { messages: [spoken], require: ["messages"] }));
      expect(must.rejection, { class: "not-implemented", path: ["require"], entries: ["messages"] }, "it was taken without what it requires");
      const only = world.host.submit(send("O", { messages: [{ ...text("x"), content: [audio] }] }));
      expect(only.rejection, { class: "not-implemented", path: ["messages", 0] }, "an empty message was taken");
    },
  },
  {
    name: "a message is required, and the framework takes none beside answers: the refusal names what was required",
    finds: [["judges what an input requires last", "its sender does not hear that what it requires is missing"]],
    run: (faults) => {
      const world = new World(faults, { answersAlone: true });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const beside = (more = {}) => answer("Y", "R", "ask-c1", "resolved", { messages: [text("also")], ...more });
      expect(world.host.submit(beside({ require: ["messages"] })).rejection, requiredMessage, "its sender does not hear that what it requires is missing");
      expect(world.host.submit(beside()).rejection, { class: "not-implemented", path: ["messages"] }, "wrong refusal where nothing is required");
      expect([world.framework.ran, world.shows("R")], [[], "waiting"], "a part of it was applied");
      const absent = world.host.submit(answer("Y", "R", "ask-c1", "resolved", { require: ["messages"] }));
      expect(absent.rejection, { class: "malformed", path: ["require", 0] }, "wrong refusal where the required message is not there");
    },
  },
  {
    name: "a message is required, and nothing of it can be handed over: the refusal names what was required",
    finds: [["judges what an input requires last", "its sender does not hear that what it requires is missing"]],
    run: (faults) => {
      const world = new World(faults, { noAudio: true });
      const only = (more = {}) => send("O", { messages: [{ ...text("x"), content: [AUDIO] }], ...more });
      expect(world.host.submit(only({ require: ["messages"] })).rejection, requiredMessage, "its sender does not hear that what it requires is missing");
      expect(world.host.submit(only()).rejection, { class: "not-implemented", path: ["messages", 0] }, "wrong refusal where nothing is required");
      expect(world.framework.modelCalls, 0, "a part of it was applied");
    },
  },
  {
    name: "a message is required and would lose a part, and the kind is unknown: what is required is judged before the kind",
    finds: [["judges what an input requires last", "its sender does not hear that what it requires is missing"]],
    run: (faults) => {
      const world = new World(faults, { noAudio: true });
      const spoken = { ...text("hear this"), content: [{ type: "text", text: "hear this" }, AUDIO] };
      const unknown = (more = {}) => ({ ...send("K", { messages: [spoken], ...more }), kind: "later" });
      expect(world.host.submit(unknown({ require: ["messages"] })).rejection, requiredMessage, "its sender does not hear that what it requires is missing");
      expect(world.host.submit(unknown()).rejection, { class: "unknown-value", path: ["kind"] }, "wrong refusal where nothing is required");
      // What is no message at all is a fault of the form, whatever it seems to hold.
      const broken = world.host.submit(send("B", { messages: [{ ...text("x"), role: 5, content: [AUDIO] }], require: ["messages"] }));
      expect(broken.rejection, { class: "malformed", path: ["messages", 0] }, "wrong refusal for what is no message");
      expect(world.framework.modelCalls, 0, "a part of it was applied");
    },
  },
  {
    name: "a message beside answers that do not complete the pause: the same refusal each time, and no record of it",
    finds: [
      ["judges a message beside answers by its record", "its sender is told to try again, and it will never be taken"],
      ["keeps the record of a refused delivery", "the refused delivery counts"],
    ],
    run: (faults) => {
      const world = new World(faults, { answersAlone: true });
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      const beside = answer("Y", "R", "ask-c1", "resolved", { messages: [text("also")] });
      const refusal = { class: "not-implemented", path: ["messages"] };
      const harm = faults.includes("keeps the record of a refused delivery") ? "the refused delivery counts" : "its sender is told to try again, and it will never be taken";
      expect([world.host.submit(beside).rejection, world.host.submit(beside).rejection], [refusal, refusal], harm);
      expect(world.host.submit(answer("Y", "R", "ask-c1")).status, "held", "the refused delivery counts");
    },
  },
  {
    name: "an input that was refused for what the host never takes leaves no record: its id is free for another content",
    finds: [["keeps the record of a refused delivery", "the refused delivery counts"]],
    run: (faults) => {
      const world = new World(faults, { answersAlone: true, noAudio: true });
      const audio = { type: "audio", source: { type: "url", url: "https://example.com/a.wav" }, mimeType: "audio/wav" };
      expect(world.host.submit(send("R", { messages: [{ ...text("x"), content: [audio] }] })).status, "rejected", "an empty message was taken");
      expect(world.host.submit(send("R")).status, "accepted", "the refused delivery counts");
      world.asks("R", "c1");
      const refused = world.host.submit(answer("Y", "R", "ask-c1", "resolved", { messages: [text("also")] }));
      expect(refused.status, "rejected", "it was taken");
      expect(world.host.submit(answer("Y", "R", "ask-c1")).status, "accepted", "the refused delivery counts");
      expect(world.framework.ran, ["c1"], "the tool did not run");
    },
  },
];

export const RECORD: Case[] = [
  {
    name: "a repeat with its members in another order runs once",
    finds: [["keeps no record", "the message was read again"]],
    run: (faults) => {
      const world = new World(faults);
      const first = world.host.submit(send("X"));
      const second = world.host.submit(Object.fromEntries(Object.entries(send("X")).reverse()));
      expect(world.timesRead("X"), 1, "the message was read again");
      expect([first.status, second], ["accepted", { inputId: "X", status: "duplicate" }], "wrong receipt");
    },
  },
  {
    name: "the same id with another content is refused",
    finds: [["compares ids only", "the sender believes the new content was taken"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("X"));
      const got = world.host.submit(send("X", { messages: [text("other")] }));
      expect(got.rejection, { class: "id-reused" }, "the sender believes the new content was taken");
    },
  },
  {
    name: "the version counts as content, the envelope's metadata does not",
    finds: [
      ["leaves the version out", "another version passed as the same input"],
      ["compares metadata too", "a repeat with new metadata was refused"],
    ],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("X", { metadata: { "app/try": 1 } }));
      const later = world.host.submit(send("X", { metadata: { "app/try": 2 } }));
      expect(later.status, "duplicate", "a repeat with new metadata was refused");
      const other = world.host.submit(send("X", { metadata: { "app/try": 1 }, version: "1.0.0-rc.99" }));
      expect(other.rejection, { class: "id-reused" }, "another version passed as the same input");
    },
  },
  {
    name: "one refusal for an unknown input, an ended one and one of somebody else",
    finds: [["trusts the sender", "a stranger's answer counted"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("E"), "bob");
      world.finish("E");
      world.host.submit(send("R"), "ann");
      world.asks("R", "c1");
      const got = ["R", "E", "nobody"].map((inputId) => world.host.submit(answer("Y", inputId, "ask-c1"), "bob"));
      expect(world.framework.ran, [], "a stranger's answer counted");
      expect(got, Array(3).fill({ inputId: "Y", status: "rejected", rejection: notOpen }), "the receipts tell the cases apart");
    },
  },
  {
    name: "what the host tells a sender whom it knows stands beside the receipt: the receipt says the same to everybody",
    finds: [
      ["says why in the receipt", "a receipt tells the reasons apart"],
      ["tells anybody why", "a stranger learns that the input exists"],
    ],
    run: (faults) => {
      const world = new World(faults, {}, { knows: (sender) => sender === "carol" });
      world.host.submit(send("E"), "bob");
      world.finish("E");
      world.host.submit(send("R"), "ann");
      world.asks("R", "c1");
      const raws = ["R", "E", "nobody"].map((inputId) => answer("Y", inputId, "ask-c1"));
      for (const sender of ["bob", "carol"]) expect(raws.map((raw) => world.host.submit(raw, sender)), Array(3).fill({ inputId: "Y", status: "rejected", rejection: notOpen }), "a receipt tells the reasons apart");
      expect(raws.map((raw) => world.host.explain(raw, "bob") ?? null), [null, null, null], "a stranger learns that the input exists");
      expect(new Set(raws.map((raw) => world.host.explain(raw, "carol"))).size, 3, "a sender whom the host knows learns nothing");
    },
  },
  {
    name: "a message is deleted: its input is not taken a second time, and the record holds nothing of what it said",
    finds: [["forgets the input of a deleted message", "the message was read again"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("X"));
      world.finish("X");
      world.host.deleteMessage(THREAD, "X");
      world.host.forget(THREAD);
      const got = world.host.submit(send("X"));
      expect(world.timesRead("X"), 1, "the message was read again");
      expect(got.rejection, { class: "id-reused" }, "wrong receipt");
      const record = world.conversation.inputs.find((one) => one.inputId === "X");
      expect([record?.body, record?.input ?? null], ["", null], "the record still says it");
    },
  },
  {
    name: "two pairs of thread and id have two records",
    finds: [["one key for two pairs", "wrong receipt for the second pair"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("x", { threadId: "t1", messages: [text("one")] }));
      const got = world.host.submit(send("1x", { threadId: "t", messages: [text("two")] }));
      expect(got.status, "accepted", "wrong receipt for the second pair");
      expect(world.framework.read, ["one", "two"], "a message is missing");
    },
  },
  {
    name: "every id of the right form gets a record",
    finds: [["keeps records as object members", "wrong receipt for this id"]],
    run: (faults) => {
      const world = new World(faults);
      for (const inputId of ["__proto__", "constructor"]) {
        try {
          world.host.submit(send(inputId));
        } catch {
          throw new Error(`wrong receipt for this id: ${inputId}`);
        }
        expect(world.host.submit(send(inputId)).status, "duplicate", "wrong receipt for this id");
      }
    },
  },
  {
    name: "two servers get one input: one hands it over",
    finds: [["reads, then writes", "the message was read twice"]],
    run: (faults) => {
      const world = new World(faults);
      const other = world.start();
      const end = world.leave(send("X"), "looked");
      const endOther = world.leave(send("X"), "looked", other);
      const got = [end(), endOther()].map((one) => one.status);
      expect(world.timesRead("X"), 1, "the message was read twice");
      expect(got.sort(), ["accepted", "duplicate"], "wrong receipts");
    },
  },
  {
    name: "a repeat before the first delivery is decided hears 'not now', never 'duplicate'",
    finds: [["answers before the first is decided", "a refused input was called a duplicate"]],
    run: (faults) => {
      const world = new World(faults);
      const other = world.start();
      const end = world.leave(interject("M", "nobody"), "taken");
      const second = other.submit(interject("M", "nobody"));
      expect(second.rejection, notNow, "a refused input was called a duplicate");
      expect(end().rejection, notOpen, "wrong receipt");
    },
  },
  {
    name: "a refused delivery touches nothing: the input that another server took keeps its record",
    finds: [["clears the record of an input when it refuses a delivery of it", "the message was read twice"]],
    run: (faults) => {
      const world = new World(faults);
      const other = world.start();
      world.host.submit(send("X"));
      const refused = [other.submit(send("X", { messages: [text("another")] })), other.submit(send("X"), "bob")];
      const again = other.submit(send("X"));
      expect(world.timesRead("X"), 1, "the message was read twice");
      expect(refused.map((one) => one.status), ["rejected", "rejected"], "a delivery was taken that is not the sender's first");
      expect(again, { inputId: "X", status: "duplicate" }, "wrong receipt");
    },
  },
  {
    name: "a turn that failed and says that a new try can help: the same input again is a repeat, and starts nothing",
    finds: [["forgets an input whose run failed", "the same input ran a second time"]],
    run: (faults) => {
      const world = new World(faults);
      world.framework.failNext = true;
      world.host.submit(send("X"));
      expect(world.events("turn.error").map((event) => event["retriable"]), [true], "the turn does not say that a new try can help");
      const again = world.host.submit(send("X"));
      expect([world.timesRead("X"), world.events("turn.start").length], [0, 1], "the same input ran a second time");
      expect(again.status, "duplicate", "wrong receipt");
      expect(world.host.submit(send("X2", { messages: [text("X")] })).status, "accepted", "a new try was refused");
    },
  },
  {
    name: "a repeated first message opens one conversation",
    finds: [["opens a conversation per delivery", "the message was read twice"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("X"));
      world.host.submit(send("X"));
      expect(world.timesRead("X"), 1, "the message was read twice");
    },
  },
  {
    name: "a server that starts leaves the work of a living one alone",
    finds: [["treats all unfinished work as dead", "the living server's input was lost"]],
    run: (faults) => {
      const world = new World(faults);
      const end = world.leave(send("X"), "begun");
      world.start().recover();
      try {
        end();
      } catch (error) {
        if (!(error instanceof Died)) throw error;
      }
      expect([world.timesRead("X"), world.ends("X")], [1, []], "the living server's input was lost");
    },
  },
  {
    name: "a deleted conversation does not come back with an input that was on its way",
    finds: [["brings a deleted conversation back", "it came back"]],
    run: (faults) => {
      for (const point of ["taken", "judged", "begun"] as const) {
        const world = new World(faults);
        const end = world.leave(send("X"), point);
        world.host.deleteConversation(THREAD);
        let failed = false;
        try {
          end();
        } catch {
          failed = true;
        }
        expect([failed, world.timesRead("X"), world.host.conversation(THREAD) ?? null], [true, 0, null], `it came back at "${point}"`);
      }
    },
  },
  {
    name: "a deleted conversation has no memory: the same input runs again",
    finds: [["keeps the inputs of a deleted conversation", "it was remembered"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("X"));
      world.host.deleteConversation(THREAD);
      expect([world.host.submit(send("X")).status, world.timesRead("X")], ["accepted", 2], "it was remembered");
    },
  },
  {
    name: "the record outlives a shortened conversation",
    finds: [["forgets what it shortened", "the message was read again"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("X"));
      world.finish("X");
      world.host.shorten(THREAD);
      world.host.forget(THREAD);
      world.host.submit(send("X"));
      expect(world.timesRead("X"), 1, "the message was read again");
    },
  },
  {
    name: "a framework that throws: a receipt, one closed turn, and none of the framework's text",
    finds: [
      ["throws with the framework", "the sender got no receipt"],
      ["passes the framework's text on", "the framework's text went out"],
      ["gives up a run that failed without stopping it", "the run goes on without its turn"],
    ],
    run: (faults) => {
      const world = new World(faults);
      world.framework.failNext = true;
      let got: Receipt;
      try {
        got = world.host.submit(send("X"));
      } catch {
        throw new Error("the sender got no receipt");
      }
      expect(JSON.stringify(world.conversation.events).includes("PLANTED"), false, "the framework's text went out");
      expect([got.status, world.ends("X"), world.host.isOpen(THREAD, "X")], ["accepted", ["turn.error"], false], "the turn does not say it");
      expect(world.framework.reallyActive(world.run("X")), false, "the run goes on without its turn");
    },
  },
];

export const HELD: Case[] = [
  {
    name: "a held input runs once, later, without a second delivery",
    finds: [["skips what it holds", "it never ran"]],
    run: (faults) => {
      const world = new World(faults, {}, { oneRunAtATime: true });
      world.host.submit(send("R"));
      const got = world.host.submit(send("H"));
      expect([got.status, world.timesRead("H"), world.shows("H")], ["held", 0, "not known"], "it did not wait");
      world.finish("R");
      expect(world.timesRead("H"), 1, "it never ran");
      expect(world.host.submit(send("H")).status, "duplicate", "wrong receipt");
    },
  },
  {
    name: "two first messages at once: one runs, the other is held",
    finds: [["looks for a run first", "both ran at once"]],
    run: (faults) => {
      const world = new World(faults, {}, { oneRunAtATime: true });
      const other = world.start();
      const end = world.leave(send("X"), "judged");
      const late = world.leave(send("N"), "judged", other);
      const got = [end().status, late().status];
      expect(world.conversation.runs.length, 1, "both ran at once");
      expect(got, ["accepted", "held"], "wrong receipts");
    },
  },
];

export const STOP: Case[] = [
  {
    name: "a yes that comes between a stop and its receipt runs nothing",
    finds: [["replies before the question ends", "the tool ran after the stop"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const end = world.leave(stop("S", "R"), "handed over");
      const yes = world.host.submit(answer("Y", "R", "ask-c1"));
      end();
      world.host.afterReceipt?.();
      expect(world.framework.ran, [], "the tool ran after the stop");
      expect(yes.rejection, notOpen, "wrong receipt");
    },
  },
  {
    name: "ending a question starts no model call",
    finds: [["ends a question with a run", "the model was asked again"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const before = world.framework.modelCalls;
      world.host.submit(stop("S", "R"));
      expect(world.framework.modelCalls - before, 0, "the model was asked again");
      expect(world.shows("R"), "ended", "a client still shows it");
    },
  },
  {
    name: "a stop takes a held input back, says so, and it never runs, also when it is sent again",
    finds: [["forgets what it took back", "it ran after all"]],
    run: (faults) => {
      const world = new World(faults, {}, { oneRunAtATime: true });
      world.host.submit(send("R"));
      world.host.submit(send("H"));
      const got = world.host.submit(stop("S"));
      world.host.forget(THREAD);
      world.host.submit(send("H"));
      expect(world.timesRead("H"), 0, "it ran after all");
      expect(got.stopped, [{ inputId: "R", running: false }, { inputId: "H", [NAMES.takenBack]: true }], "wrong list");
      expect(world.standing("H")?.turnIds, [], "a client cannot see that it ended");
    },
  },
  {
    name: "a lost receipt, something new, the same stop again: nothing new is stopped",
    finds: [["forgets a stop", "the new input was stopped"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.host.submit(stop("S"));
      world.host.forget(THREAD);
      world.host.submit(send("N"));
      const again = world.host.submit(stop("S"));
      expect(world.host.isOpen(THREAD, "N"), true, "the new input was stopped");
      expect(again.status, "duplicate", "wrong receipt");
    },
  },
  {
    name: "the receipt of a repeated stop has the first list",
    finds: [["forgets the list of a stop", "the sender never learns what was stopped"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      const first = world.host.submit(stop("S"));
      expect(world.host.submit(stop("S")).stopped ?? null, first.stopped, "the sender never learns what was stopped");
    },
  },
  {
    name: "a stop of one input of a turn ends the run for all of them, and lists what it named",
    finds: [["lists every input of the stopped turn", "the receipt lists an input that nobody named"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.host.submit(answer("Z", "R", "ask-c2"));
      const got = world.host.submit(stop("S", "Y"));
      expect(got.stopped?.map((entry) => entry.inputId), ["Y"], "the receipt lists an input that nobody named");
      expect([world.ends("Y"), world.ends("Z")], [["turn.abort"], ["turn.abort"]], "the run went on for the other input");
    },
  },
  {
    name: "after an answer the first input no longer names the run: the list is empty",
    finds: [["claims an end", "wrong lists"]],
    run: (faults) => {
      const world = new World(faults, { slowTools: true });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      world.host.submit(answer("Y", "R", "ask-c1"));
      const got = [world.host.submit(stop("S1", "R")).stopped, world.host.submit(stop("S2", "Y")).stopped];
      expect(got, [[], [{ inputId: "Y", running: true }]], "wrong lists");
    },
  },
  {
    name: "a stop names what it stops in its target: a turn id on it stops nothing",
    finds: [["stops the turn that the envelope names", "a run was stopped that nobody named"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      const turnId = world.conversation.turns[0]?.turnId;
      const got = world.host.submit({ ...stop("S", "nobody"), turnId });
      expect([got.status, got.stopped], ["accepted", []], "a run was stopped that nobody named");
      expect(world.shows("R"), "working", "a run was stopped that nobody named");
    },
  },
  {
    name: "a tool that goes on: the receipt claims no end, and says nothing where nobody knows",
    finds: [
      ["claims an end", "the receipt claims an end"],
      ["takes silence for an end", "silence was taken for an end"],
    ],
    run: (faults) => {
      for (const silent of [false, true]) {
        const world = new World(faults, { slowTools: true, silent });
        world.host.submit(send("R"));
        world.asks("R", "c1");
        world.host.submit(answer("Y", "R", "ask-c1"));
        const got = world.host.submit(stop("S", "Y")).stopped;
        if (silent) expect(got, [{ inputId: "Y" }], "silence was taken for an end");
        else expect(got, [{ inputId: "Y", running: true }], "the receipt claims an end");
      }
    },
  },
  {
    name: "nobody stops the input of somebody else, or learns that it exists",
    finds: [["stops for anyone", "a stranger stopped it"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"), "ann");
      const got = [stop("S1", "R"), stop("S2", "nobody")].map((raw) => world.host.submit(raw, "bob").stopped);
      expect(world.host.isOpen(THREAD, "R"), true, "a stranger stopped it");
      expect(got, [[], []], "the receipts tell the cases apart");
    },
  },
  {
    name: "a question that comes after the stop is asked of nobody",
    finds: [["asks what comes after a stop", "it was asked"]],
    run: (faults) => {
      const world = new World(faults, { deaf: true });
      world.host.submit(send("R"));
      world.host.submit(stop("S", "R"));
      world.asks("R", "c1");
      expect([world.questions, world.host.isOpen(THREAD, "R")], [0, false], "it was asked");
    },
  },
];

export const INTERJECT: Case[] = [
  {
    name: "message, crash, the run goes on, the message again: read once",
    finds: [["does not join a message", "the message was read twice"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.host.submit(interject("M", "R"));
      world.crash();
      world.host.forget(THREAD);
      world.host.resume(THREAD, world.run("R"));
      world.host.submit(interject("M", "R"));
      expect(world.timesRead("M"), 1, "the message was read twice");
      expect(world.events("turn.start")[0]?.["inputIds"], ["R"], "the turn's own list changed");
      expect(world.standing("M")?.turnIds, world.standing("R")?.turnIds?.slice(0, 1), "the report does not name the turn");
    },
  },
  {
    name: "message, question, answer, the message again: read once",
    // The record is kept for two reasons: its run is open, and a turn holds the message. Breaking the first alone changes
    // nothing while the second stands, so both are broken here.
    finds: [[["keeps a message's record only while the run runs", "does not join a message"], "the message was read twice"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.host.submit(interject("M", "R"));
      world.asks("R", "c1", "c2");
      world.host.forget(THREAD);
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.host.submit(answer("Z", "R", "ask-c2"));
      world.host.submit({ ...interject("M", "R"), intoInputId: "R" });
      world.host.submit(interject("M", "Z"));
      const again = world.host.submit(interject("M", "R"));
      expect(world.timesRead("M"), 1, "the message was read twice");
      expect(again.status, "duplicate", "the message was read twice");
    },
  },
  {
    name: "a message after a stop is refused while a slow tool still runs",
    finds: [["takes a message into a stopped run", "it was taken"]],
    run: (faults) => {
      const world = new World(faults, { slowTools: true });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.host.submit(stop("S", "Y"));
      expect(world.host.submit(interject("M", "Y")).rejection, notOpen, "it was taken");
      expect(world.timesRead("M"), 0, "it was read");
    },
  },
  {
    name: "a message on its way when the stop comes is not handed over",
    finds: [["does not look again", "it was read after the stop"]],
    run: (faults) => {
      const world = new World(faults, { deaf: true });
      world.host.submit(send("R"));
      const end = world.leave(interject("M", "R"), "begun");
      world.host.submit(stop("S", "R"));
      end();
      expect(world.timesRead("M"), 0, "it was read after the stop");
      expect(world.saysNotRead("M"), true, "its sender does not learn it");
    },
  },
  {
    name: "a message on its way when the run ends is not lost without a word",
    finds: [
      ["does not look again", "the framework lost it"],
      ["does not tell the sender", "its sender does not learn it"],
    ],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      const end = world.leave(interject("M", "R"), "begun");
      world.finish("R");
      end();
      expect(world.framework.lost, [], "the framework lost it");
      expect(world.saysNotRead("M"), true, "its sender does not learn it");
    },
  },
  {
    name: "a message for a run that the framework does not have yet is refused for now",
    finds: [["hands a message to a run that has not started", "the framework lost it"]],
    run: (faults) => {
      const world = new World(faults);
      const end = world.leave(send("R"), "begun");
      const early = world.host.submit(interject("M", "R"));
      end();
      expect(world.framework.lost, [], "the framework lost it");
      expect(early.rejection, notNow, "wrong receipt");
      expect(world.host.submit(interject("M", "R")).status, "accepted", "it was not taken later");
    },
  },
  {
    name: "a message on its way while the run asks and gets its answer is not handed into the next turn",
    finds: [["does not look again", "the framework lost it"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      const message = world.leave(interject("M", "R"), "begun");
      world.asks("R", "c1");
      const yes = world.leave(answer("Y", "R", "ask-c1"), "begun");
      message();
      yes();
      expect(world.framework.lost, [], "the framework lost it");
      expect(world.framework.ran, ["c1"], "the answer did not count");
      world.finish("Y");
      expect(world.saysNotRead("M"), true, "its sender does not learn it");
    },
  },
  {
    name: "a host that sends no reports: a message that was not handed over gets a turn of its own that says so",
    finds: [["does not tell the sender where it sends no reports", "its sender hears nothing more"]],
    run: (faults) => {
      for (const what of ["asks", "ends", "is stopped"] as const) {
        for (const reports of [false, true]) {
          const world = new World(faults, {}, { reports });
          world.host.submit(send("R"));
          const message = world.leave(interject("M", "R"), "begun");
          if (what === "asks") world.asks("R", "c1");
          if (what === "ends") world.finish("R");
          if (what === "is stopped") world.host.submit(stop("S", "R"));
          expect(message().status, "accepted", "wrong receipt");
          expect([world.timesRead("M"), world.framework.lost], [0, []], "it was handed over");
          expect(world.ends("M"), reports ? [] : ["turn.error"], "its sender hears nothing more");
          expect(world.events("input.update").length > 0, reports, "a report was sent, or is missing");
          world.host.forget(THREAD);
          expect(world.host.submit(interject("M", "R")).status, "duplicate", "it was taken a second time");
          expect(world.fold().needsResync, false, "it asks for a reload");
        }
      }
    },
  },
  {
    name: "a message that was not handed over is over: sent again when the run goes on, it is a duplicate and is not read",
    finds: [["forgets a message it did not hand over", "it was read after its sender heard that it was not"]],
    run: (faults) => {
      const world = new World(faults, { resumesEnded: true });
      world.host.submit(send("R"));
      const message = world.leave(interject("M", "R"), "begun");
      world.finish("R");
      message();
      expect(world.saysNotRead("M"), true, "its sender does not learn it");
      world.host.forget(THREAD);
      world.host.resume(THREAD, world.run("R"));
      const again = world.host.submit(interject("M", "R"));
      expect(world.timesRead("M"), 0, "it was read after its sender heard that it was not");
      expect(again.status, "duplicate", "wrong receipt");
    },
  },
  {
    name: "a message that waits inside the framework is taken back by a stop",
    finds: [["forgets to take a message back", "it was read after the stop"]],
    run: (faults) => {
      const world = new World(faults, { queues: true });
      world.host.submit(send("R"));
      world.host.submit(interject("M", "R"));
      world.host.submit(stop("S", "R"));
      world.framework.nextModelCall(world.run("R"));
      expect(world.timesRead("M"), 0, "it was read after the stop");
    },
  },
  {
    name: "a framework that gives nothing back gets no message into a running run",
    finds: [["hands over what it cannot take back", "it was read after the stop"]],
    run: (faults) => {
      const world = new World(faults, { queues: true, keepsMessages: true });
      world.host.submit(send("R"));
      const got = world.host.submit(interject("M", "R"));
      world.host.submit(stop("S", "R"));
      world.framework.nextModelCall(world.run("R"));
      expect(world.timesRead("M"), 0, "it was read after the stop");
      expect(got.rejection, { class: "not-implemented", path: ["kind"] }, "wrong receipt");
    },
  },
  {
    name: "a message is not handed past an open question",
    finds: [["hands a message past a question", "the question was lost"]],
    run: (faults) => {
      const world = new World(faults, { dropsCalls: true });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const got = world.host.submit(interject("M", "R"));
      world.host.submit(answer("Y", "R", "ask-c1"));
      expect(world.framework.ran, ["c1"], "the question was lost");
      expect(got.rejection, notNow, "wrong receipt");
      expect(world.host.submit(interject("M", "Y")).status, "accepted", "the same message was not taken later");
    },
  },
  {
    name: "a message for an input that is ended or held is refused and leaves no record",
    finds: [["keeps the record of a refused delivery", "a record is left"]],
    run: (faults) => {
      const world = new World(faults, {}, { oneRunAtATime: true });
      world.host.submit(send("E"));
      world.finish("E");
      world.host.submit(send("R"));
      world.host.submit(send("H"));
      const got = ["E", "H"].map((inputId) => {
        const { rejection } = world.host.submit(interject("M", inputId));
        expect(world.conversation.inputs.some((record) => record.inputId === "M"), false, "a record is left");
        return rejection;
      });
      expect(got, [notOpen, notOpen], "it was taken");
    },
  },
  {
    name: "the same message under a new input id after 'not read' or an error: a turn for it is the new input's",
    finds: [["credits a turn to an older input", "the turn went to the input that was not read"]],
    run: (faults) => {
      for (const end of ["not read", "error"] as const) {
        const world = new World(faults);
        world.host.submit(send("R"));
        let into = "R";
        if (end === "not read") {
          const message = world.leave(interject("M", "R"), "begun");
          world.asks("R", "c1");
          world.host.submit(answer("Y", "R", "ask-c1"));
          message();
          into = "Y";
        } else {
          world.framework.failNext = true;
          world.host.submit(interject("M", "R"));
        }
        const before = world.standing("M")?.turnIds;
        world.host.submit({ ...interject("M2", into), messages: [text("M")] });
        world.framework.ownTurn(world.run("R"), "m-M");
        const last = world.conversation.turns.at(-1)?.inputIds;
        expect([last, world.standing("M")?.turnIds], [["M2"], before], "the turn went to the input that was not read");
        expect(world.shows("M2"), "working", "a client shows something else");
      }
    },
  },
  {
    name: "the same message under two inputs, and the framework got both: a turn for it names both",
    finds: [["credits a turn to one of two inputs", "one of the two senders does not learn of the turn"]],
    run: (faults) => {
      const world = new World(faults, { queues: true, tellsRead: true });
      world.host.submit(send("R"));
      world.host.submit(interject("M", "R"));
      world.host.submit({ ...interject("M2", "R"), messages: [text("M")] });
      world.framework.nextModelCall(world.run("R"));
      expect(["M", "M2"].map((inputId) => world.standing(inputId)?.[NAMES.read]), [true, true], "one of the two senders does not learn of the turn");
      world.framework.ownTurn(world.run("R"), "m-M");
      expect(world.conversation.turns.at(-1)?.inputIds, ["M", "M2"], "one of the two senders does not learn of the turn");
    },
  },
  {
    name: "a hand-over that failed, or whose server died, does not count beside a good one, whichever came first",
    finds: [["looks at a failed hand-over like at a good one", "the wrong input was credited"]],
    run: (faults) => {
      const again = { ...interject("M2", "R"), messages: [text("M")] };
      const failedFirst = new World(faults);
      failedFirst.host.submit(send("R"));
      failedFirst.framework.failNext = true;
      failedFirst.host.submit(interject("M", "R"));
      const note = failedFirst.leave(again, "handed over");
      failedFirst.framework.ownTurn(failedFirst.run("R"), "m-M");
      note();
      expect(failedFirst.conversation.turns.at(-1)?.inputIds, ["M2"], "the wrong input was credited");

      const failedLast = new World(faults, { queues: true, tellsRead: true });
      failedLast.host.submit(send("R"));
      failedLast.host.submit(interject("M", "R"));
      failedLast.framework.failNext = true;
      failedLast.host.submit(again);
      failedLast.framework.nextModelCall(failedLast.run("R"));
      const read = ["M", "M2"].map((inputId) => failedLast.standing(inputId)?.[NAMES.read] ?? "left out");
      expect(read, [true, "left out"], "the wrong input was credited");

      const died = new World(faults, { queues: true, tellsRead: true });
      const second = died.start();
      second.submit(send("R"));
      second.submit(interject("M", "R"));
      died.leave(again, "begun");
      died.crash();
      died.framework.nextModelCall(died.run("R"));
      const known = ["M", "M2"].map((inputId) => died.standing(inputId)?.[NAMES.read] ?? "left out");
      expect(known, [true, "left out"], "the wrong input was credited");
    },
  },
  {
    name: "a turn of the framework's own is no pause: a message on its way still goes in, and joins the new turn",
    finds: [["takes a new turn for a pause", "the message was dropped without need"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.host.submit(interject("A", "R"));
      const message = world.leave(interject("M", "R"), "begun");
      world.framework.ownTurn(world.run("R"), "m-A");
      message();
      expect(world.timesRead("M"), 1, "the message was dropped without need");
      expect(world.standing("M")?.turnIds, [world.conversation.turns.at(-1)?.turnId], "the report names the wrong turn");
    },
  },
  {
    name: "a message belongs to the turn that ran when the framework got it, also if a question and its answer follow at once",
    finds: [["looks for the turn after the hand-over", "the report names the wrong turn"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      const message = world.leave(interject("M", "R"), "handed over");
      world.asks("R", "c1");
      world.host.submit(answer("Y", "R", "ask-c1"));
      message();
      expect(world.standing("M")?.turnIds, [world.conversation.turns[0]?.turnId], "the report names the wrong turn");
      expect(world.timesRead("M"), 1, "it was not read once");
    },
  },
  {
    name: "'read' is said only on the framework's own sign, and nothing is said without one",
    finds: [["says 'read' when it hands over", "the sender heard 'read' without a sign"]],
    run: (faults) => {
      for (const tellsRead of [true, false]) {
        const world = new World(faults, { queues: true, tellsRead });
        world.host.submit(send("R"));
        world.host.submit(interject("M", "R"));
        expect(world.standing("M")?.[NAMES.read] ?? "left out", "left out", "the sender heard 'read' without a sign");
        world.framework.nextModelCall(world.run("R"));
        expect(world.timesRead("M"), 1, "it was not read once");
        expect(world.standing("M")?.[NAMES.read] ?? "left out", tellsRead ? true : "left out", "the sign did not reach the sender");
      }
    },
  },
  {
    name: "a framework serves a message in a turn of its own: that turn lists only this input",
    finds: [["stamps every input on every turn", "the turn lists an input it does not serve"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.host.submit(interject("M", "R"));
      world.framework.ownTurn(world.run("R"), "m-M");
      const lists = world.events("turn.start").map((event) => event["inputIds"]);
      expect(lists, [["R"], ["M"]], "the turn lists an input it does not serve");
    },
  },
];

export const ANSWERS: Case[] = [
  {
    name: "two questions, answered one by one: nothing runs before both are answered, then each once, together",
    finds: [["goes on with some answers", "a tool ran too early"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      const first = world.host.submit(answer("Y", "R", "ask-c1"));
      expect(world.framework.ran, [], "a tool ran too early");
      const second = world.host.submit(answer("Z", "R", "ask-c2"));
      expect([first.status, second.status], ["held", "accepted"], "wrong receipts");
      expect(world.framework.ran, ["c1", "c2"], "a tool did not run");
      expect(world.events("turn.start").at(-1)?.["inputIds"], ["Y", "Z"], "the turn does not name both answers");
    },
  },
  {
    name: "the first answer to a question counts, also against another sender",
    finds: [["drops a late answer silently", "the sender believes the second answer counted"]],
    run: (faults) => {
      const world = new World(faults, {}, { mayAct: () => true });
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"), "ann");
      const second = world.host.submit(answer("N", "R", "ask-c1", "declined"), "bob");
      expect(second.rejection, notOpen, "the sender believes the second answer counted");
      world.host.submit(answer("Z", "R", "ask-c2"));
      expect(world.framework.ran, ["c1", "c2"], "the first answer did not count");
    },
  },
  {
    name: "two servers get two answers to one question: one counts",
    finds: [["reads, then closes", "the person said no, and the tool ran"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const other = world.start();
      const end = world.leave(answer("Y", "R", "ask-c1"), "judged");
      const no = other.submit(answer("N", "R", "ask-c1", "declined"));
      const yes = end();
      expect(world.framework.ran, [], "the person said no, and the tool ran");
      expect([no.status, yes.status], ["accepted", "rejected"], "the person said no, and the tool ran");
    },
  },
  {
    name: "a question's id comes back in a later run: an answer counts for the input it names, and for no other",
    finds: [
      ["matches an answer by its question's id alone", "a late answer decided another run's question"],
      ["takes the first run that asked under the question's id", "the later question got no answer"],
    ],
    run: (faults) => {
      for (const end of ["answered", "answered, and the run goes on", "stopped", "expired"] as const) {
        const world = new World(faults);
        const asks = (inputId: string, callId: string) => {
          world.framework.ask(world.run(inputId), callId, "q");
          world.framework.pause(world.run(inputId));
        };
        const goesOn = end === "answered, and the run goes on";
        world.host.submit(send("A"));
        // While a question is open no other run begins, so this one is there before it.
        if (goesOn) world.host.submit(send("B"));
        asks("A", "c1");
        if (end === "stopped") world.host.submit(stop("S", "A"));
        else if (end === "expired") world.host.expire(THREAD, world.run("A"), "q");
        else world.host.submit(answer("Y", "A", "q"));
        if (end === "answered") world.finish("Y");
        if (!goesOn) world.host.submit(send("B"));
        asks("B", "c2");
        const late = world.host.submit(answer("L", "A", "q"));
        expect(world.framework.ran.includes("c2"), false, "a late answer decided another run's question");
        expect([late.rejection, world.shows("B")], [notOpen, "waiting"], "wrong receipt");
        const own = world.host.submit(answer("N", "B", "q"));
        expect([own.status, world.framework.ran.includes("c2")], ["accepted", true], "the later question got no answer");
      }
    },
  },
  {
    name: "two runs wait under one question id, and the time of one question passes: the other one stays open",
    finds: [["ends the first pause with the question's id", "the wrong question ended"]],
    run: (faults) => {
      const world = new World(faults);
      for (const inputId of ["A", "B"]) world.host.submit(send(inputId));
      for (const inputId of ["A", "B"]) {
        world.framework.ask(world.run(inputId), `c-${inputId}`, "q");
        world.framework.pause(world.run(inputId));
      }
      world.host.expire(THREAD, world.run("B"), "q");
      expect([world.shows("A"), world.shows("B")], ["waiting", "ended"], "the wrong question ended");
      expect(world.host.submit(answer("L", "B", "q")).rejection, notOpen, "wrong receipt");
      expect([world.host.submit(answer("Y", "A", "q")).status, world.framework.ran], ["accepted", ["c-A"]], "the open question got no answer");
    },
  },
  {
    name: "one run asks again under the same question id: an answer that names the input of the first pause finds nothing open",
    finds: [["matches an answer by its question's id alone", "a late answer decided the second question"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("A"));
      const asks = (callId: string) => {
        world.framework.ask(world.run("A"), callId, "q");
        world.framework.pause(world.run("A"));
      };
      asks("c1");
      world.host.submit(answer("Y", "A", "q"));
      asks("c2");
      const late = world.host.submit(answer("L", "A", "q"));
      expect(world.framework.ran, ["c1"], "a late answer decided the second question");
      expect(late.rejection, notOpen, "wrong receipt");
      expect([world.host.submit(answer("N", "Y", "q")).status, world.framework.ran], ["accepted", ["c1", "c2"]], "the second question got no answer");
    },
  },
  {
    name: "an answer that names no input is not applied, whatever question has its id",
    finds: [["applies an answer that names no input", "it was applied"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const { inputId, forInputId: _, ...raw } = answer("Y", "R", "ask-c1");
      // This host serves one revision. An input of the earlier kind is refused for its kind.
      const got = [{ ...raw, kind: "resume" }, { ...raw, inputId }].map((one) => world.host.submit(one).rejection);
      expect([world.framework.ran, world.shows("R")], [[], "waiting"], "it was applied");
      expect(got, [{ class: "unknown-value", path: ["kind"] }, { class: "malformed", path: ["forInputId"] }], "wrong refusal");
    },
  },
  {
    name: "a no runs nothing, and a given-up question counts as answered but never as a yes",
    finds: [["takes any answer as a yes", "a tool ran without a yes"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2", "c3");
      world.host.submit(answer("A", "R", "ask-c1", "declined"));
      world.host.submit(answer("B", "R", "ask-c2", "cancelled"));
      world.host.submit(answer("C", "R", "ask-c3"));
      expect(world.framework.ran, ["c3"], "a tool ran without a yes");
    },
  },
  {
    name: "one input with two answers to one question is refused whole",
    finds: [["takes two answers to one question", "the tool ran after a no"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const both = { answers: [{ askId: "ask-c1", status: "declined" }, { askId: "ask-c1", status: "resolved" }] };
      const got = world.host.submit(answer("Y", "R", "ask-c1", "declined", both));
      expect(world.framework.ran, [], "the tool ran after a no");
      expect(got.rejection, { class: "malformed", path: ["answers", 1, "askId"] }, "wrong receipt");
    },
  },
  {
    name: "a question whose step has not ended: an answer, a message and a new input wait",
    finds: [["takes an answer before the step ends", "a tool ran too early"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.framework.ask(world.run("R"), "c1");
      const early = world.host.submit(answer("Y", "R", "ask-c1"));
      const others = [interject("M", "R"), send("N")].map((raw) => world.host.submit(raw).rejection);
      expect(world.framework.ran, [], "a tool ran too early");
      expect([early.rejection, others], [notNow, [notNow, notNow]], "wrong receipts");
      world.asks("R", "c2");
      expect(world.host.submit(answer("Y", "R", "ask-c1")).status, "held", "it was not taken later");
    },
  },
  {
    name: "a call that the framework reports twice is asked about once, and a no to it stands",
    finds: [["asks twice about one call", "the tool ran after a no"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.framework.ask(world.run("R"), "c1");
      world.framework.ask(world.run("R"), "c1", "ask-again");
      world.framework.pause(world.run("R"));
      world.host.submit(answer("Y", "R", "ask-c1", "declined"));
      world.host.submit(answer("Z", "R", "ask-again"));
      expect(world.framework.ran, [], "the tool ran after a no");
      expect(world.questions, 1, "the person was asked twice");
    },
  },
  {
    name: "a message while a question is open is refused for now, and taken later under the same id",
    finds: [["starts beside an open question", "it ran beside the question"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const got = world.host.submit(send("N"));
      expect(world.timesRead("N"), 0, "it ran beside the question");
      expect(got.rejection, notNow, "wrong receipt");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.finish("Y");
      expect(world.host.submit(send("N")).status, "accepted", "it was not taken later");
    },
  },
  {
    name: "'forget the question and do this': a given-up question and a message in one input",
    finds: [["takes any answer as a yes", "the tool ran"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const got = world.host.submit(answer("Y", "R", "ask-c1", "cancelled", { messages: [text("instead")] }));
      expect(world.framework.ran, [], "the tool ran");
      expect([got.status, world.timesRead("instead")], ["accepted", 1], "the message was not read");
      expect(world.host.submit(answer("Z", "R", "ask-c1")).rejection, notOpen, "a later yes counted");
    },
  },
  {
    name: "the framework no longer waits for one of the questions when the last answer comes: nothing is handed over",
    finds: [["does not look at the framework's list again", "a call ran after the pause was over"]],
    run: (faults) => {
      for (const gone of ["c1", "c2"]) {
        for (const moment of ["before the last answer", "after its mark"] as const) {
          const world = new World(faults, {}, { oneRunAtATime: true });
          world.host.submit(send("R"));
          world.asks("R", "c1", "c2");
          world.host.submit(answer("Y", "R", "ask-c1"));
          if (moment === "before the last answer") world.framework.drop(world.run("R"), gone);
          const last = world.leave(answer("Z", "R", "ask-c2"), "begun");
          if (moment === "after its mark") world.framework.drop(world.run("R"), gone);
          expect(last().status, "accepted", "wrong receipt");
          expect(world.framework.ran, [], "a call ran after the pause was over");
          expect([world.ends("Y"), world.ends("Z")], [["turn.error"], ["turn.error"]], "a sender does not learn it");
          expect([world.shows("R"), world.shows("Y"), world.shows("Z")], ["ended", "ended", "ended"], "a client shows something else");
          expect(world.framework.waiting(world.run("R")), [], "the framework waits for good");
          expect(world.host.submit(send("N")).status, "accepted", "the next message does not begin");
          expect(world.fold().needsResync, false, "it asks for a reload");
        }
      }
    },
  },
  {
    name: "a slow server looks at that list after another one took over and the run went on: it ends nothing",
    finds: [["looks at the framework's list before its own record", "it ended what was not its own"]],
    run: (faults) => {
      const world = new World(faults, { resumesEnded: true });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const last = world.leave(answer("Y", "R", "ask-c1"), "begun");
      world.crash();
      world.host.resume(THREAD, world.run("R"));
      world.framework.drop(world.run("R"), "c1");
      try {
        last();
      } catch (error) {
        if (!(error instanceof Died)) throw error;
      }
      expect(world.framework.wasStopped(world.run("R")), false, "it ended what was not its own");
      expect(world.ends("Y"), ["turn.error"], "a sender was told twice");
    },
  },
  {
    name: "a message beside an answer, and the tool asks something new: the message waits and is read, once",
    finds: [["hands a message over after the answers", "the message was lost, and its sender was not told"]],
    run: (faults) => {
      for (const slowTools of [false, true]) {
        const world = new World(faults, { asksInTool: "c1", slowTools });
        world.host.submit(send("R"));
        world.asks("R", "c1");
        const got = world.host.submit(answer("Y", "R", "ask-c1", "resolved", { messages: [text("also")] }));
        expect(got.status, "accepted", "it was refused");
        world.framework.toolsEnd(world.run("R"));
        world.host.submit(answer("Z", "Y", "ask-c1-more"));
        world.framework.toolsEnd(world.run("R"));
        world.finish("R");
        expect([world.timesRead("also"), world.ends("Y")], [1, ["turn.done"]], "the message was lost, and its sender was not told");
      }
    },
  },
  {
    name: "a framework that takes answers alone: a message beside an answer is refused whole, and the question stays open",
    finds: [
      ["hands over what the framework does not take together", "the message never reached the model, and its sender was not told"],
      ["says 'not now' for what it never takes", "its sender sends it again and again"],
    ],
    run: (faults) => {
      const world = new World(faults, { answersAlone: true });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const got = world.host.submit(answer("Y", "R", "ask-c1", "resolved", { messages: [text("also")] }));
      const told = got.status === "rejected" || world.timesRead("also") === 1;
      expect(told, true, "the message never reached the model, and its sender was not told");
      expect(got.rejection, { class: "not-implemented", path: ["messages"] }, "its sender sends it again and again");
      expect([world.framework.ran, world.shows("R")], [[], "waiting"], "a part of it was applied");
      expect(world.host.submit(answer("Y2", "R", "ask-c1")).status, "accepted", "the answer alone was refused");
      expect(world.framework.ran, ["c1"], "the tool did not run");
    },
  },
  {
    name: "a message with answers that leave a question open is refused whole",
    finds: [["goes on with some answers", "a part of it was applied"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      const got = world.host.submit(answer("Y", "R", "ask-c1", "cancelled", { messages: [text("instead")] }));
      expect(got.rejection, notNow, "it was taken");
      expect(world.host.submit(answer("Y2", "R", "ask-c1")).status, "held", "a part of it was applied");
    },
  },
  {
    name: "a stop, or a question that expires, while one answer is kept: no approved call runs",
    finds: [["hands a kept answer over after the pause ended", "an approved call ran after the pause ended"]],
    run: (faults) => {
      for (const end of ["stop", "expiry"] as const) {
        const world = new World(faults);
        world.host.submit(send("R"));
        world.asks("R", "c1", "c2");
        world.host.submit(answer("Y", "R", "ask-c1"));
        if (end === "stop") world.host.submit(stop("S", "Y"));
        else world.host.expire(THREAD, world.run("R"), "ask-c2");
        const late = world.host.submit(answer("Z", "R", "ask-c2"));
        expect(world.framework.ran, [], "an approved call ran after the pause ended");
        expect(late.rejection, notOpen, "a late answer was taken");
        if (end === "stop") expect(world.standing("Y")?.turnIds, [], "its sender does not learn it");
        else expect(world.ends("Y"), ["turn.error"], "its sender does not learn it");
      }
    },
  },
  {
    name: "a pause ends with an answer that was kept: its sender learns that it was not used, once",
    finds: [["drops a kept answer without a word", "the sender was told 'held' and hears nothing more"]],
    run: (faults) => {
      for (const end of ["expiry", "a stop of the other input"] as const) {
        const world = new World(faults, {}, { mayAct: (submitter, owner) => submitter === owner || owner === "ann" });
        world.host.submit(send("R"), "ann");
        world.asks("R", "c1", "c2");
        world.host.submit(answer("Y", "R", "ask-c1"), "bob");
        if (end === "expiry") world.host.expire(THREAD, world.run("R"), "ask-c2");
        else {
          const got = world.host.submit(stop("S", "R"), "ann");
          expect(got.stopped, [{ inputId: "R", running: false }], "wrong list");
        }
        expect(world.ends("Y"), ["turn.error"], "the sender was told 'held' and hears nothing more");
        expect(world.framework.ran, [], "a tool ran");
        expect(world.host.submit(answer("Y", "R", "ask-c1"), "bob").status, "duplicate", "wrong receipt");
      }
    },
  },
  {
    name: "a server that dies while an approved call runs: one error turn says that nobody knows, and nothing runs again",
    finds: [["says 'not used' when nobody knows", "the person was told something nobody knows"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.framework.dieInTool = true;
      try {
        world.host.submit(answer("Z", "R", "ask-c2"));
      } catch (error) {
        if (!(error instanceof Died)) throw error;
      }
      world.crash();
      expect([world.ends("Y"), world.ends("Z")], [["turn.error"], ["turn.error"]], "a sender hears nothing");
      const said = String(world.events("turn.error").at(-1)?.["message"]);
      expect(said.includes("not known"), true, "the person was told something nobody knows");
      expect(world.framework.ran, ["c1"], "a call was handed over again");
    },
  },
  {
    // The two values are not decided yet; they stand in one place in names.ts.
    name: "an error turn of the host's own says in its code whether the input was not applied or nobody knows",
    finds: [
      ["gives its error turns no code", "a client can only read the words"],
      ["says 'not applied' of every error", "the person was told something nobody knows"],
    ],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.host.expire(THREAD, world.run("R"), "ask-c2");
      const code = () => world.events("turn.error").at(-1)?.["code"];
      expect(code(), NAMES.notApplied, "a client can only read the words");
      world.host.submit(send("X"));
      world.crash();
      expect([world.ends("X"), code()], [["turn.error"], NAMES.endUnknown], "the person was told something nobody knows");
      expect(world.fold().needsResync, false, "it asks for a reload");
    },
  },
  {
    name: "a run goes on after its pause ended: the kept answer is gone, and the person is asked again",
    finds: [["keeps an answer after its pause ended", "nobody was asked again"]],
    run: (faults) => {
      const world = new World(faults, { resumesEnded: true });
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.host.expire(THREAD, world.run("R"), "ask-c2");
      world.host.resume(THREAD, world.run("R"));
      for (const callId of ["c1", "c2"]) world.framework.ask(world.run("R"), callId, `new-${callId}`);
      world.framework.pause(world.run("R"));
      expect(world.questions, 4, "nobody was asked again");
      world.host.submit(answer("Z", "R", "new-c2"));
      expect(world.framework.ran, [], "an old yes counted");
    },
  },
  {
    name: "the same, and the new questions carry the old ids: an answer to one is a new input",
    finds: [["keeps an answer after its pause ended", "an old yes counted"]],
    run: (faults) => {
      const world = new World(faults, { resumesEnded: true });
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.host.expire(THREAD, world.run("R"), "ask-c2");
      world.host.resume(THREAD, world.run("R"));
      world.asks("R", "c1", "c2");
      const old = world.host.submit(answer("Y", "R", "ask-c1"));
      const second = world.host.submit(answer("Z", "R", "ask-c2"));
      expect(world.framework.ran, [], "an old yes counted");
      expect([old.status, second.status], ["duplicate", "held"], "wrong receipts");
      world.host.submit(answer("N", "R", "ask-c1", "declined"));
      expect(world.framework.ran, ["c2"], "the new answers did not count");
    },
  },
  {
    name: "the time of a question that has its answer passes: the pause goes on, and both answers count",
    finds: [["counts the time of an answered question", "an answer in time was refused"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.host.expire(THREAD, world.run("R"), "ask-c1");
      expect(world.host.submit(answer("Z", "R", "ask-c2")).status, "accepted", "an answer in time was refused");
      expect(world.framework.ran, ["c1", "c2"], "an answer did not count");
    },
  },
  {
    name: "a kept answer outlives its server",
    finds: [["forgets kept answers when their server dies", "the pause was lost"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.crash();
      expect(world.framework.ran, [], "a tool ran too early");
      expect(world.host.submit(answer("Z", "R", "ask-c2")).status, "accepted", "the pause was lost");
      expect(world.framework.ran, ["c1", "c2"], "the kept answer was lost");
    },
  },
  {
    name: "the framework lists a call that it did not report: it is asked about, and nothing runs before",
    finds: [["trusts the questions it was told", "nobody was asked about a waiting call"]],
    run: (faults) => {
      const world = new World(faults, { reportsFirstCallOnly: true });
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      const got = world.host.submit(answer("Y", "R", "ask-c1"));
      expect(world.questions, 2, "nobody was asked about a waiting call");
      expect([got.status, world.framework.ran], ["held", []], "a tool ran too early");
      world.host.submit(answer("Z", "R", "host-c2"));
      expect(world.framework.ran, ["c1", "c2"], "a tool did not run");
    },
  },
  {
    name: "the framework lists a call twice that it did not report: it is asked about once",
    finds: [["asks twice about one call", "the person was asked twice"]],
    run: (faults) => {
      const world = new World(faults, { reportsFirstCallOnly: true });
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2", "c2");
      expect(world.questions, 2, "the person was asked twice");
    },
  },
  {
    name: "a call that the framework leaves to the caller: nobody is asked, and its result alone lets the run go on",
    finds: [["waits for a question before it hands over the result of an open call", "the run waits although the result is there"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      const run = world.run("R");
      world.framework.leave(run, "pick");
      world.framework.pause(run);
      const outcome = world.events("turn.done").at(-1)?.["outcome"];
      expect([world.questions, outcome], [0, { type: "paused", asks: [], openCalls: [{ toolCallId: "pick" }] }], "the client doesn't learn that the call is its own");
      const got = world.host.submit(result("Y", "R", "pick"));
      expect([got.status, world.framework.told], ["accepted", [{ callId: "pick", text: "client ran pick" }]], "the run waits although the result is there");
      expect([world.framework.waiting(run), world.framework.ran], [[], []], "the server ran the client's tool");
      expect(world.host.submit(result("Z", "R", "pick")).rejection, notOpen, "a second result was taken");
      expect(world.fold().needsResync, false, "it asks for a reload");
    },
  },
  {
    name: "a question names a call that the client runs: its result settles the question, and the run goes on with it",
    finds: [["hands nothing over although its client gave the result", "the run waits although the result is there"]],
    run: (faults) => {
      const world = new World(faults, {}, { clientCalls: ["c1"] });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const got = world.host.submit(result("Y", "R", "c1"));
      expect([got.status, world.framework.told], ["accepted", [{ callId: "c1", text: "client ran c1" }]], "the run waits although the result is there");
      expect([world.framework.waiting(world.run("R")), world.framework.ran], [[], []], "the server ran the client's tool");
      expect(world.host.submit(answer("Z", "R", "ask-c1")).rejection, notOpen, "a settled question took an answer");
    },
  },
  {
    name: "the same beside another question: the result is kept, and both go to the framework in one step",
    finds: [["goes on with some answers", "the run went on before the other question had its answer"]],
    run: (faults) => {
      for (const order of [["c1", "c2"], ["c2", "c1"]]) {
        const world = new World(faults, {}, { clientCalls: ["c1"] });
        world.host.submit(send("R"));
        world.asks("R", "c1", "c2");
        const inputs = order.map((callId, index) => (callId === "c1" ? result(`I${index}`, "R", "c1") : answer(`I${index}`, "R", "ask-c2")));
        const first = world.host.submit(inputs[0]);
        expect([first.status, world.framework.ran, world.framework.told], ["held", [], []], "the run went on before the other question had its answer");
        const second = world.host.submit(inputs[1]);
        expect([second.status, world.framework.ran, world.framework.told.map(({ callId }) => callId)], ["accepted", ["c2"], ["c1"]], "one of the two was lost");
        expect(world.events("turn.start").at(-1)?.["inputIds"], ["I0", "I1"], "the turn does not name both");
      }
    },
  },
  {
    name: "after a no to the question about a client's call, its result finds nothing open",
    finds: [["takes a client's result after a no", "the no didn't count"]],
    run: (faults) => {
      for (const status of ["declined", "cancelled"]) {
        const world = new World(faults, {}, { clientCalls: ["c1"] });
        world.host.submit(send("R"));
        world.asks("R", "c1", "c2");
        expect(world.host.submit(answer("N", "R", "ask-c1", status)).status, "held", "the no wasn't taken");
        expect(world.host.submit(result("X", "R", "c1")).rejection, notOpen, "the no didn't count");
        world.host.submit(answer("Y", "R", "ask-c2"));
        expect([world.framework.ran, world.framework.told], [["c2"], []], "the no didn't count");
      }
    },
  },
  {
    name: "the framework lists a client's call that it did not report: the turn names it without a question, and its result counts",
    finds: [["asks a person about a call that its client runs", "a person was asked about the client's own call"]],
    run: (faults) => {
      const world = new World(faults, { reportsFirstCallOnly: true }, { clientCalls: ["c2"] });
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      const outcome = world.events("turn.done").at(-1)?.["outcome"] as { asks: Raw[]; openCalls?: Raw[] };
      expect([outcome.asks.map((ask) => ask["toolCallId"]), outcome.openCalls ?? []], [["c1"], [{ toolCallId: "c2" }]], "a person was asked about the client's own call");
      expect([world.host.submit(result("X", "R", "c2")).status, world.host.submit(answer("Y", "R", "ask-c1")).status], ["held", "accepted"], "wrong receipts");
      expect([world.framework.ran, world.framework.told.map(({ callId }) => callId)], [["c1"], ["c2"]], "one of the two was lost");
    },
  },
  {
    name: "a result for a call that the client does not run is refused as not open, and the question stays",
    finds: [["takes a client's result for a call that its client does not run", "a client made up the result of a server's tool"]],
    run: (faults) => {
      // The second host takes no results from a client for a call that a question names.
      for (const options of [{ clientCalls: ["c1"] }, {}]) {
        const world = new World(faults, {}, options);
        world.host.submit(send("R"));
        world.asks("R", "c1", "c2");
        const got = [world.host.submit(result("X", "R", "c2")), ...(options.clientCalls === undefined ? [world.host.submit(result("W", "R", "c1"))] : [])];
        expect(got.map(({ rejection }) => rejection), got.map(() => notOpen), "a client made up the result of a server's tool");
        expect([world.framework.told, world.paused().map((ask) => ask["askId"])], [[], ["ask-c1", "ask-c2"]], "the question is gone");
        world.host.submit(answer("Y", "R", "ask-c1"));
        expect(world.host.submit(answer("Z", "R", "ask-c2")).status, "accepted", "the question took no answer any more");
      }
    },
  },
  {
    name: "a tool asks something new after its answer, and the framework puts the other call back: both are asked about",
    finds: [["forgets a call that the framework still holds", "the run waits for a call that nobody is asked about"]],
    run: (faults) => {
      const world = new World(faults, { asksInTool: "c1" });
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.host.submit(answer("Z", "R", "ask-c2"));
      expect(world.framework.ran, ["c1"], "wrong calls ran");
      const paused = world.events("turn.done").at(-1)?.["outcome"] as { asks: { askId: string; toolCallId: string }[] };
      const named = paused.asks.map((ask) => ask.toolCallId).sort();
      expect(named, ["c1-more", "c2"], "the run waits for a call that nobody is asked about");
      for (const [index, ask] of paused.asks.entries()) world.host.submit(answer(`A${index}`, "Z", ask.askId));
      expect(world.framework.ran.sort(), ["c1", "c1-more", "c2"], "a call never ran");
      expect(world.framework.waiting(world.run("R")), [], "the framework still waits");
    },
  },
  {
    name: "two waiting calls with one question id: neither runs, nobody is asked, and the run goes on",
    finds: [["leaves requests with one question id waiting", "the run waits for good"]],
    run: (faults) => {
      for (const third of [false, true]) {
        const world = new World(faults);
        world.host.submit(send("R"));
        world.framework.ask(world.run("R"), "c1", "same");
        world.framework.ask(world.run("R"), "c2", "same");
        if (third) world.framework.ask(world.run("R"), "c3");
        world.framework.pause(world.run("R"));
        expect(world.host.submit(answer("X", "R", "same")).rejection, notOpen, "an answer for either was taken");
        if (third) expect(world.host.submit(answer("Y", "R", "ask-c3")).status, "accepted", "the other question was lost");
        expect(world.framework.waiting(world.run("R")), [], "the run waits for good");
        expect(world.framework.ran, third ? ["c3"] : [], "a call ran that nobody approved");
        world.finish(third ? "Y" : "R");
        expect(world.shows(third ? "Y" : "R"), "ended", "the run did not go on");
      }
    },
  },
  {
    name: "the conversation is shortened while two answers are on their way: both are finished with",
    finds: [["looks for the other answers in the stored turns", "an answer stays half applied"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"));
      const last = world.leave(answer("Z", "R", "ask-c2"), "begun");
      world.host.submit(stop("S"));
      world.host.shorten(THREAD);
      last();
      const states = ["Y", "Z"].map((inputId) => world.conversation.inputs.find((record) => record.inputId === inputId)?.state);
      expect(states, ["applied", "applied"], "an answer stays half applied");
    },
  },
  {
    name: "a stopped run whose last tool ends is over, also if the framework does not say so: the next message begins",
    finds: [["leaves a stopped run open after its last tool", "the next message waits for good"]],
    run: (faults) => {
      const world = new World(faults, { deaf: true, slowTools: true, asksInTool: "c1" }, { oneRunAtATime: true });
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("X", "R", "ask-c2"));
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.host.submit(stop("S"));
      expect(world.host.submit(send("N")).status, "held", "it did not wait for the tool");
      world.framework.toolsEnd(world.run("R"));
      expect(world.timesRead("N"), 1, "the next message waits for good");
      expect(world.host.isOpen(THREAD, "Y"), false, "the run stays open");
    },
  },
  {
    name: "a framework ignores a stop and says that the run goes on after its last tool: the input stays open until it ends",
    finds: [["ends a stopped run that the framework still reports", "the next message ran beside it"]],
    run: (faults) => {
      const world = new World(faults, { deaf: true, slowTools: true }, { oneRunAtATime: true });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.host.submit(stop("S"));
      world.host.submit(send("N"));
      world.framework.toolsEnd(world.run("R"));
      expect(world.framework.reallyActive(world.run("R")), true, "the framework did not go on");
      expect([world.timesRead("N"), world.host.isOpen(THREAD, "Y")], [0, true], "the next message ran beside it");
      world.finish("R");
      expect([world.timesRead("N"), world.ends("Y")], [1, ["turn.abort"]], "the next message waits for good");
    },
  },
  {
    name: "a stopped run was ended, and the framework goes on with it: readers get nothing more of it",
    finds: [["delivers what an ended run still says", "a reader got something of a run that is over"]],
    run: (faults) => {
      const world = new World(faults, { deaf: true, silent: true }, { oneRunAtATime: true });
      world.host.submit(send("R"));
      world.framework.say(world.run("R"), "before");
      world.host.submit(stop("S", "R"));
      expect(world.ends("R"), ["turn.abort"], "the stop did not end it");
      world.host.submit(send("N"));
      world.framework.say(world.run("R"), "after");
      world.framework.say(world.run("N"), "next");
      // What came of another run in between waits for the end of this one.
      world.finish("N");
      expect([world.said(), world.fold().needsResync], [["before", "next"], false], "a reader got something of a run that is over");
      expect(world.framework.wasStopped(world.run("R")), true, "nobody asked it to stop");
    },
  },
  {
    name: "a stop between the answer that completes a pause and its hand-over: nothing runs",
    finds: [["does not look again", "a tool ran after the stop"]],
    run: (faults) => {
      const world = new World(faults, { deaf: true });
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"));
      const last = world.leave(answer("Z", "R", "ask-c2"), "begun");
      const got = world.host.submit(stop("S", "Z"));
      last();
      expect(world.framework.ran, [], "a tool ran after the stop");
      expect(got.stopped?.map((entry) => entry.inputId), ["Z"], "wrong list");
      expect([world.ends("Y"), world.ends("Z")], [["turn.abort"], ["turn.abort"]], "a sender does not learn it");
    },
  },
  {
    name: "a call that may have run is not asked about and not run again after a crash",
    finds: [["asks about every call again", "the person was asked twice for one call"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1");
      world.framework.dieInTool = true;
      try {
        world.host.submit(answer("Y", "R", "ask-c1"));
      } catch (error) {
        if (!(error instanceof Died)) throw error;
      }
      world.crash();
      world.host.resume(THREAD, world.run("R"));
      expect(world.questions, 1, "the person was asked twice for one call");
      world.host.submit(answer("Z", "Y", "c1-again"));
      expect(world.framework.ran, ["c1"], "the tool ran twice");
    },
  },
  {
    name: "a token has to fit, and a repeat is judged before it",
    finds: [
      ["ignores the token", "an answer without the token counted"],
      ["judges the token before the repeat", "a repeat was taken for a second use"],
    ],
    run: (faults) => {
      const world = new World(faults, {}, { tokens: true });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      const token = world.events("hitl.ask")[0]?.["token"];
      const withToken = (value: unknown) => ({ answers: [{ askId: "ask-c1", status: "resolved", token: value }] });
      const wrong = world.host.submit(answer("W", "R", "ask-c1", "resolved", withToken("guess")));
      expect([wrong.rejection, world.framework.ran], [notOpen, []], "an answer without the token counted");
      const good = answer("Y", "R", "ask-c1", "resolved", withToken(token));
      world.host.submit(good);
      expect(world.host.submit(good).status, "duplicate", "a repeat was taken for a second use");
      const second = world.host.submit(answer("Z", "R", "ask-c1", "resolved", withToken(token)));
      expect([second.rejection, world.framework.ran], [notOpen, ["c1"]], "the token counted twice");
    },
  },
];

/** A client of the earlier revision answers the question that it read as this `hitl.ask`. */
function earlierAnswer(asked: Raw | undefined): Raw {
  const token = asked?.["token"] === undefined ? {} : { token: asked["token"] };
  const answers = [{ askId: asked?.["askId"], status: "resolved", ...token }];
  return { protocol: "agjson", version: NAMES.earlierVersion, threadId: THREAD, turnId: "turn-of-a-client", kind: "resume", answers };
}

/** The run of an input asks one question, under an id that the framework gives, and waits. The result is what readers got. */
function askUnder(world: World, inputId: string, callId: string, askId: string): Raw | undefined {
  world.framework.ask(world.run(inputId), callId, askId);
  world.framework.pause(world.run(inputId));
  return world.events("hitl.ask").at(-1);
}

const CONDITIONS = ["each id open once", "one open input"] as const;

/** Which questions make one pause, which answers fit, and which input names them. */
export const PAUSES: Case[] = [
  {
    name: "one of the answers does not fit its question: the whole input is refused, and nothing of it is kept",
    finds: [
      ["keeps the good answers of an input that it refuses", "an answer of a refused input counted"],
      ["checks an answer at the hand-over only", "an answer that does not fit was taken"],
      ["names the answer and not its member", "the refusal does not say which member is wrong"],
    ],
    run: (faults) => {
      const grantModes = [{ id: "once", label: "Once" }];
      for (const [member, bad] of [["grantModeId", { status: "resolved", grantModeId: "always" }], ["grantModeId", { status: "resolved" }], ["reply", { status: "resolved", grantModeId: "once", reply: { a: 1 } }]] as const) {
        const world = new World(faults);
        world.host.submit(send("R"));
        const run = world.run("R");
        world.framework.ask(run, "c1");
        world.framework.ask(run, "c2", "ask-c2", { grantModes });
        world.framework.pause(run);
        const mixed = world.host.submit(answer("Y", "R", "", "resolved", { answers: [{ askId: "ask-c1", status: "resolved" }, { askId: "ask-c2", ...bad }] }));
        expect(mixed.status, "rejected", "an answer that does not fit was taken");
        expect(mixed.rejection, { class: "malformed", path: ["answers", 1, member] }, "the refusal does not say which member is wrong");
        const alone = world.host.submit(answer("Z", "R", "", "resolved", { answers: [{ askId: "ask-c2", status: "resolved", grantModeId: "once" }] }));
        expect([alone.status, world.framework.ran], ["held", []], "an answer of a refused input counted");
      }
    },
  },
  {
    name: "an input is refused while another answer is kept: the kept one still counts",
    finds: [["drops kept answers when it refuses an input", "a kept answer was lost"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"));
      expect(world.host.submit(answer("X", "R", "", "resolved", { answers: [{ askId: "ask-c2", status: "resolved", grantModeId: "zz" }] })).status, "rejected", "an answer that does not fit was taken");
      expect(world.host.submit(answer("Z", "R", "ask-c2")).status, "accepted", "a kept answer was lost");
      expect(world.framework.ran, ["c1", "c2"], "a kept answer was lost");
    },
  },
  {
    name: "a question of the host's own is a pause of its own: the run does not wait for it",
    finds: [["waits for every open question", "the answers wait for a question that is none of the run's"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.askOwn(THREAD, "R", "own-1");
      world.host.submit(answer("Y", "R", "ask-c1"));
      expect(world.host.submit(answer("Z", "R", "ask-c2")).status, "accepted", "the answers wait for a question that is none of the run's");
      expect(world.framework.ran, ["c1", "c2"], "the answers wait for a question that is none of the run's");
      expect(world.host.submit(answer("C", "R", "own-1")).status, "accepted", "the host's own question got no answer");
      world.finish("Z");
      expect([world.shows("R"), world.shows("Z"), world.shows("C"), world.fold().needsResync], ["ended", "ended", "ended", false], "a client shows something else");
    },
  },
  {
    name: "one turn names the questions of two runs: each run goes on with its own answers",
    finds: [["takes the questions that one turn names for one pause", "one run waits for the questions of another"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("A"));
      world.host.submit(send("B"));
      world.asks("A", "c1");
      world.asks("B", "c2");
      world.host.showAll(THREAD);
      expect(world.paused().map((ask) => ask["askId"]), ["ask-c1", "ask-c2"], "a question is missing");
      expect(world.host.submit(answer("Y", "A", "ask-c1")).status, "accepted", "one run waits for the questions of another");
      expect(world.framework.ran, ["c1"], "one run waits for the questions of another");
      expect([world.shows("B"), world.fold().needsResync], ["waiting", false], "a client shows something else");
    },
  },
  {
    name: "a turn that two inputs opened: each of them names its questions, and an earlier input of the run does not",
    finds: [
      ["knows a turn by its first input only", "the second input does not name the turn's question"],
      ["takes any input that the run ever had", "an input of an earlier turn named the question"],
    ],
    run: (faults) => {
      for (const name of ["Y", "Z"]) {
        const world = new World(faults);
        world.host.submit(send("R"));
        world.asks("R", "c1", "c2");
        world.host.submit(answer("Y", "R", "ask-c1"));
        world.host.submit(answer("Z", "R", "ask-c2"));
        world.asks("R", "c3");
        expect(world.host.submit(answer("O", "R", "ask-c3")).rejection, notOpen, "an input of an earlier turn named the question");
        expect(world.host.submit(answer("A", name, "ask-c3")).status, "accepted", "the second input does not name the turn's question");
        world.finish("A");
        expect(world.host.submit(answer("L", name, "ask-c3")).rejection, notOpen, "an answer after the turn's end was taken");
      }
    },
  },
];

/** One yes for each of these questions, in one input. */
const yes = (inputId: string, forInputId: string, ...askIds: string[]): Raw => answer(inputId, forInputId, "", "resolved", { answers: askIds.map((askId) => ({ askId, status: "resolved" })) });

/** What becomes of an approval when the server stops, and how a tool gets its answer while the run goes on. */
export const AFTER_A_STOP: Case[] = [
  {
    name: "a second yes for a call that may have run: refused as not open, and the call does not run again",
    finds: [["asks about every call again", "the tool ran twice"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1");
      world.diesInTool(answer("Y", "R", "ask-c1"));
      world.host.resume(THREAD, world.run("R"));
      const got = ["ask-c1", "c1-again"].map((askId, index) => world.host.submit(answer(`Z${index}`, "Y", askId)).rejection);
      expect(world.framework.ran, ["c1"], "the tool ran twice");
      expect(got, [notOpen, notOpen], "wrong refusal");
      expect(world.questions, 1, "the person was asked twice for one call");
    },
  },
  {
    name: "the framework lists a call again that may have run: the model is told that nobody knows, once, and no refusal is reported",
    finds: [
      ["tells the model nothing of a call that may have run", "the model does not learn that nobody knows"],
      ["reports a refusal that nobody gave", "a client shows that a person refused it"],
    ],
    run: (faults) => {
      for (const takesNoResult of [false, true]) {
        const world = new World(faults, { takesNoResult });
        world.host.submit(send("R"));
        world.asks("R", "c1");
        world.diesInTool(answer("Y", "R", "ask-c1"));
        world.host.resume(THREAD, world.run("R"));
        expect(world.timesToldOf("c1"), 1, "the model does not learn that nobody knows");
        expect(world.framework.ran, ["c1"], "the tool ran twice");
        const denied = world.conversation.events.filter(({ event }) => event["type"] === "tool.done" && event["outcome"] === "denied");
        expect(denied, [], "a client shows that a person refused it");
        world.finish("Y");
        expect(world.shows("Y"), "ended", "the run did not go on");
      }
    },
  },
  {
    name: "the same beside a yes for another call: the framework loses a result that comes with a yes, and the model is told all the same",
    finds: [["hands a result over beside a yes", "the model does not learn that nobody knows"]],
    run: (faults) => {
      const world = new World(faults, { losesResultBesideYes: true });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      world.diesInTool(answer("Y", "R", "ask-c1"));
      // It goes on, lists the call again, and asks about a new one in the same step.
      const { framework } = world;
      const pause = framework.pause.bind(framework);
      framework.pause = (runId) => {
        framework.pause = pause;
        framework.ask(runId, "c2");
        pause(runId);
      };
      world.host.resume(THREAD, world.run("R"));
      expect(world.paused().map((ask) => ask["toolCallId"]), ["c2"], "the person was asked twice for one call");
      world.host.submit(answer("Z", "Y", "ask-c2"));
      expect(framework.ran, ["c1", "c2"], "wrong calls ran");
      expect(world.timesToldOf("c1"), 1, "the model does not learn that nobody knows");
    },
  },
  {
    name: "a server stops again after the model was told: the old yes is still not handed over",
    finds: [["hands the old yes over after not known", "the tool ran twice"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1");
      world.diesInTool(answer("Y", "R", "ask-c1"));
      world.host.resume(THREAD, world.run("R"));
      world.crash();
      world.host.resume(THREAD, world.run("R"));
      expect(world.framework.ran, ["c1"], "the tool ran twice");
      expect([world.questions, world.timesToldOf("c1")], [1, 2], "the model does not learn that nobody knows");
    },
  },
  {
    name: "the framework's own way to go on would run an old yes: the host does not use it, and the model is told with the next message",
    finds: [
      ["resumes a run in a way that runs its old yes", "the tool ran twice"],
      ["tells the model nothing of a call that may have run", "the model does not learn that nobody knows"],
    ],
    run: (faults) => {
      const world = new World(faults, { resumeRunsYes: true });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      world.diesInTool(answer("Y", "R", "ask-c1"));
      const resumed = world.host.resume(THREAD, world.run("R"));
      expect(world.framework.ran, ["c1"], "the tool ran twice");
      expect(resumed, false, "the host says that the run goes on");
      world.host.submit(send("N"));
      world.finish("N");
      world.host.submit(send("O"));
      expect(world.timesToldOf("c1"), 1, "the model does not learn that nobody knows");
    },
  },
  {
    name: "a call that was approved and by the record did not run: the person is asked again, in a new question that says so",
    finds: [
      ["lets a yes from before the stop count", "an old yes counted"],
      ["asks again under the old question's id", "the new question has an old id"],
      ["asks again in the old question's words", "the person does not read that it is asked again"],
      ["draws a new id to show a question again", "one question is shown as two"],
    ],
    run: (faults) => {
      for (const said of [{ message: "Delete the file?", reason: "It is shared." }, {}]) {
        // Alone, and beside a call that nobody was asked about before.
        for (const beside of [false, true]) {
          const world = new World(faults, { tellsStart: true });
          world.host.submit(send("R"));
          const run = world.run("R");
          world.framework.ask(run, "c1");
          world.framework.ask(run, "c2", "ask-c2", said);
          world.framework.pause(run);
          world.diesInTool(yes("Y", "R", "ask-c1", "ask-c2"));
          if (beside) {
            const { framework } = world;
            const pause = framework.pause.bind(framework);
            framework.pause = (runId) => {
              framework.pause = pause;
              framework.ask(runId, "c3");
              pause(runId);
            };
          }
          world.host.resume(THREAD, run);
          if (beside) world.host.submit(answer("X", "Y", "ask-c3"));
          expect(world.framework.ran, beside && world.framework.ran.includes("c3") ? ["c1", "c3"] : ["c1"], "an old yes counted");

          const asks = world.events("hitl.ask").filter((ask) => ask["toolCallId"] === "c2");
          expect(asks.length, 2, "nobody was asked again");
          const again = asks[1] ?? {};
          expect(["ask-c1", "ask-c2", "c2-again"].includes(String(again["askId"])), false, "the new question has an old id");
          expect(again["message"], `${ASKED_AGAIN} ${said.message ?? "Should c2 run now?"}`, "the person does not read that it is asked again");
          expect(again["reason"], said.reason, "the reason of the first question is gone");
          expect(world.paused().filter((ask) => ask["toolCallId"] === "c2"), [{ askId: again["askId"], kind: "approval", toolCallId: "c2", message: again["message"], ...(said.reason === undefined ? {} : { reason: said.reason }) }], "the close names another question");

          const old = world.host.submit(answer("O", "Y", "ask-c2"));
          expect(old.rejection, notOpen, "an answer to the old question counted");
          world.host.showAgain(THREAD, run);
          const ids = new Set(world.events("hitl.ask").slice(-1).concat(again).map((ask) => ask["askId"]));
          expect(ids.size, 1, "one question is shown as two");
          expect(world.fold().needsResync, false, "a reader asks for a reload");
          const taken = ["Z", "Z2"].map((inputId) => world.host.submit(answer(inputId, "Y", String(again["askId"]))));
          expect(world.framework.ran.filter((callId) => callId === "c2"), ["c2"], "the new answer did not count");
          expect(taken[1]?.rejection, notOpen, "two answers counted");
          expect([world.timesToldOf("c1"), world.timesToldOf("c2")], [1, 0], "the model was told something wrong");
        }
      }
    },
  },
  {
    name: "a person refused a call and the server stopped: nobody is asked again, a later yes is refused, and the model hears the no",
    finds: [["asks again about what was refused", "a person is asked again about what he refused"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      const both = [{ askId: "ask-c1", status: "declined" }, { askId: "ask-c2", status: "resolved" }];
      world.diesInTool(answer("Y", "R", "", "resolved", { answers: both }));
      world.host.resume(THREAD, world.run("R"));
      expect(world.events("hitl.ask").filter((ask) => ask["toolCallId"] === "c1").length, 1, "a person is asked again about what he refused");
      const late = ["ask-c1", "c1-again"].map((askId, index) => world.host.submit(answer(`Z${index}`, "Y", askId)).rejection);
      expect(late, [notOpen, notOpen], "a yes after the no was taken");
      expect(world.framework.ran, ["c2"], "a refused call ran");
      expect([world.timesToldOf("c1"), world.timesToldOf("c2")], [0, 1], "the model was told something wrong");
      expect(world.framework.waiting(world.run("R")), [], "the framework still waits");
    },
  },
  {
    name: "a tool waits for its answer while the run goes on: the answer is taken at once, and after the wait it is refused",
    finds: [
      ["makes an answer wait that a running tool waits for", "the tool waits for good"],
      ["takes an answer that no tool waits for any more", "the sender believes that the answer counted"],
      ["takes an answer before the step ends", "an answer counted before the step had ended"],
    ],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      const run = world.run("R");
      world.framework.askInside(run, "c1");
      expect(world.events("hitl.ask").at(-1)?.["duringRun"], true, "the question does not say that the run goes on");
      expect(world.host.submit(answer("Y", "R", "ask-c1")).status, "accepted", "the tool waits for good");
      expect([world.framework.ran, world.framework.reallyActive(run)], [["c1"], true], "the tool waits for good");
      expect([world.events("turn.start").length, world.standing("Y")?.turnIds], [1, world.standing("R")?.turnIds], "the answer opened a turn");
      world.framework.askInside(run, "c2");
      world.framework.stopWaiting(run, "c2");
      expect(world.host.submit(answer("L", "R", "ask-c2")).rejection, notOpen, "the sender believes that the answer counted");
      // The same answer to a question without that mark has to wait until the step has ended.
      world.framework.ask(run, "c3");
      expect(world.host.submit(answer("E", "R", "ask-c3")).rejection, notNow, "an answer counted before the step had ended");
      world.framework.pause(run);
      expect(world.host.submit(answer("E", "R", "ask-c3")).status, "accepted", "the answer did not count");
      world.finish("E");
      expect([world.shows("Y"), world.fold().needsResync], ["ended", false], "a client shows something else");
    },
  },
  {
    name: "an answer for a tool that waits inside has to fit its question like any other",
    finds: [["checks an answer at the hand-over only", "a yes that nobody offered ran the tool"]],
    run: (faults) => {
      for (const bad of [{ status: "resolved", grantModeId: "always" }, { status: "resolved" }, { status: "resolved", grantModeId: "once", reply: { a: 1 } }]) {
        const world = new World(faults);
        world.host.submit(send("R"));
        world.framework.askInside(world.run("R"), "c1", "ask-c1", { grantModes: [{ id: "once", label: "Once" }] });
        const got = world.host.submit(answer("Y", "R", "", "resolved", { answers: [{ askId: "ask-c1", ...bad }] }));
        expect([world.framework.ran, got.status], [[], "rejected"], "a yes that nobody offered ran the tool");
        const good = world.host.submit(answer("Z", "R", "", "resolved", { answers: [{ askId: "ask-c1", status: "resolved", grantModeId: "once" }] }));
        expect([good.status, world.framework.ran], ["accepted", ["c1"]], "the right answer did not count");
      }
    },
  },
  {
    name: "one tool waits inside while another call waits for the pause: each yes runs its own, whichever comes first",
    finds: [
      ["keeps the yes for a tool that waits inside until the pause is complete", "a yes was lost"],
      ["moves the question of a tool to the next turn", "the turn that asked does not name its question any more"],
    ],
    run: (faults) => {
      for (const first of ["c1", "c2"]) {
        const world = new World(faults);
        world.host.submit(send("R"));
        const run = world.run("R");
        world.framework.askInside(run, "c1");
        world.framework.ask(run, "c2");
        world.framework.pause(run);
        expect(world.paused().map((ask) => ask["askId"]), ["ask-c1", "ask-c2"], "the close leaves out an open question");
        const both = world.host.submit(answer("B", "R", "", "resolved", { answers: [{ askId: "ask-c1", status: "resolved" }, { askId: "ask-c2", status: "resolved" }] }));
        expect([both.rejection, world.framework.ran], [notOpen, []], "one input answered a pause and a tool that is no part of it");
        const second = first === "c1" ? "c2" : "c1";
        const one = world.host.submit(answer("Y1", "R", `ask-${first}`));
        // Both questions belong to the turn that asked them, also when the run has a later turn by now.
        if (first === "c2") {
          expect([world.shows("R"), world.standing("R")?.asks], ["waiting", [{ askId: "ask-c1" }]], "the turn that asked does not name its question any more");
          expect(world.host.submit(answer("X", "Y1", "ask-c1")).rejection, notOpen, "a later turn named the question");
        }
        const two = world.host.submit(answer("Y2", "R", `ask-${second}`));
        expect([[...world.framework.ran].sort(), one.status, two.status], [["c1", "c2"], "accepted", "accepted"], "a yes was lost");
        world.finish(first === "c2" ? "Y1" : "Y2");
        expect([world.shows("Y1"), world.shows("Y2"), world.fold().needsResync], ["ended", "ended", false], "a client shows something else");
      }
    },
  },
  {
    name: "a tool waits inside, and the framework closes that turn and opens another: the first input still shows its question",
    finds: [["reports nothing of a question that a tool asks from inside", "a client shows an input as ended whose question is open"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.host.submit(interject("M", "R"));
      const run = world.run("R");
      world.framework.askInside(run, "c1");
      world.framework.ownTurn(run, "m-M");
      expect([world.shows("R"), world.standing("R")?.asks], ["waiting", [{ askId: "ask-c1" }]], "a client shows an input as ended whose question is open");
      expect(world.host.submit(answer("Y", "R", "ask-c1")).status, "accepted", "the question got no answer");
      expect([world.framework.ran, world.standing("R")?.asks], [["c1"], []], "the question got no answer");
      world.finish("M");
      expect([world.shows("R"), world.shows("M"), world.shows("Y")], ["ended", "ended", "ended"], "a client shows something else");
      expect(world.fold().needsResync, false, "a reader asks for a reload");
    },
  },
  {
    name: "a server dies while a tool waits inside: the tool had begun, so nobody can say what it did, and the model is told",
    finds: [
      ["counts a tool that waits inside as not started", "the model does not learn that nobody knows"],
      ["tells the model nothing of a call that may have run", "the model does not learn that nobody knows"],
    ],
    run: (faults) => {
      // Alone, and while another call waits for the pause.
      for (const paused of [false, true]) {
        const world = new World(faults);
        world.host.submit(send("R"));
        const run = world.run("R");
        world.framework.askInside(run, "c1");
        if (paused) world.asks("R", "c2");
        world.crash();
        expect(world.host.submit(answer("L", "R", "ask-c1")).rejection, notOpen, "an answer was taken that no tool waits for");
        if (paused) world.host.submit(answer("Y", "R", "ask-c2"));
        else world.host.submit(send("N"));
        expect(world.timesToldOf("c1"), 1, "the model does not learn that nobody knows");
        expect(world.framework.ran, paused ? ["c2"] : [], "a call ran again");
        world.finish(paused ? "Y" : "N");
        world.host.submit(send("O"));
        expect(world.timesToldOf("c1"), 1, "the model was told twice");
      }
    },
  },
  {
    name: "a run asks again under the same question id, and the time of the first question passes: the later pause stays open",
    finds: [["ends whatever pause has the question's id now", "a question was closed whose time had not passed"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      const run = world.run("R");
      world.framework.ask(run, "c1", "q");
      const first = world.conversation.runs[0]?.asks[0]?.invoke;
      world.framework.pause(run);
      world.host.submit(answer("Y", "R", "q"));
      world.framework.ask(run, "c2", "q");
      world.framework.ask(run, "c3");
      world.framework.pause(run);
      world.host.submit(answer("K", "Y", "ask-c3"));
      world.host.expire(THREAD, run, "q", first);
      const last = world.host.submit(answer("Z", "Y", "q"));
      expect(last.status, "accepted", "a question was closed whose time had not passed");
      expect(world.framework.ran, ["c1", "c2", "c3"], "a kept answer was dropped");
    },
  },
];

export const EARLIER: Case[] = [
  {
    name: "an earlier client's answer comes late or twice, and a later question has the same id: it does not decide that one",
    finds: [
      ["serves the earlier revision without a guard", "an old answer decided another question"],
      ["mints a token for the question's id", "an old answer decided another question"],
    ],
    run: (faults) => {
      for (const applies of CONDITIONS) {
        for (const guard of ["a token", "own ids"] as const) {
          for (const end of ["answered", "expired"] as const) {
            const options: Options = { earlier: { applies, guard: guard === "own ids" ? guard : "none" }, tokens: guard === "a token" };
            const world = new World(faults, {}, options);
            world.host.submit(send("A"));
            const first = askUnder(world, "A", "c1", "q");
            const old = earlierAnswer(first);
            if (end === "answered") {
              expect(world.host.submit(old).status, "accepted", "an earlier client cannot answer");
              world.finish("A");
            } else world.host.expire(THREAD, world.run("A"), String(first?.["askId"]));
            world.host.submit(send("B"));
            const second = askUnder(world, "B", "c2", "q");
            const late = world.host.submit(old);
            expect(world.framework.ran.includes("c2"), false, "an old answer decided another question");
            expect([late.rejection, world.shows("B")], [notOpen, "waiting"], "wrong receipt");
            const own = world.host.submit(earlierAnswer(second));
            expect([own.status, world.framework.ran.includes("c2")], ["accepted", true], "the later question got no answer");
          }
        }
      }
    },
  },
  {
    name: "a host that only refuses an id that came back: no answer goes astray, and no earlier client can answer the later question",
    finds: [["serves the earlier revision without a guard", "an old answer decided another question"]],
    run: (faults) => {
      for (const applies of CONDITIONS) {
        for (const guard of ["one input ever", "one question ever"] as const) {
          const world = new World(faults, {}, { earlier: { applies, guard } });
          world.host.submit(send("A"));
          const old = earlierAnswer(askUnder(world, "A", "c1", "q"));
          world.host.submit(old);
          world.finish("A");
          world.host.submit(send("B"));
          const second = askUnder(world, "B", "c2", "q");
          world.host.submit(old);
          expect(world.framework.ran.includes("c2"), false, "an old answer decided another question");
          expect(world.host.submit(earlierAnswer(second)).rejection, notOpen, "it was answered");
          expect([world.shows("B"), world.host.submit(send("N")).rejection], ["waiting", notNow], "the conversation goes on");
          // Only the end of the pause, or a client of this revision, brings it on.
          expect(world.host.submit(answer("Y", "B", "q")).status, "accepted", "a client of this revision cannot answer either");
        }
      }
    },
  },
  {
    name: "two answers of an earlier client let a run go on, and it asks something new: which rule finds the question",
    finds: [["serves the earlier revision without a guard", "another rule finds it"]],
    run: (faults) => {
      const seen = (["one input ever", "one question ever"] as const).flatMap((guard) => {
        return CONDITIONS.map((applies) => {
          const world = new World(faults, {}, { earlier: { applies, guard } });
          world.host.submit(send("A"));
          world.asks("A", "c1", "c2");
          for (const asked of world.events("hitl.ask")) world.host.submit(earlierAnswer(asked));
          expect(world.framework.ran, ["c1", "c2"], "the two answers were not used");
          // The turn that goes on lists both inputs, so the new question is open in two.
          return world.host.submit(earlierAnswer(askUnder(world, "A", "c3", "ask-c3"))).status;
        });
      });
      expect(seen, ["rejected", "rejected", "accepted", "rejected"], "another rule finds it");
    },
  },
  {
    name: "two questions are open under one id at the same time: an earlier client can answer them only under the host's own ids",
    finds: [["serves the earlier revision without a guard", "nobody can answer"]],
    run: (faults) => {
      const open = (applies: (typeof CONDITIONS)[number], own: boolean) => {
        const world = new World(faults, {}, { earlier: { applies, guard: own ? "own ids" : "none" }, tokens: !own });
        for (const inputId of ["A", "B"]) world.host.submit(send(inputId));
        const asked = [askUnder(world, "A", "c1", "q"), askUnder(world, "B", "c2", "q")];
        return asked.map((one) => world.host.submit(earlierAnswer(one)).status);
      };
      for (const applies of CONDITIONS) {
        expect(open(applies, true), ["accepted", "accepted"], "nobody can answer");
        // The rule looks at the ids alone. It does not look at the token, which could tell the two apart.
        expect(open(applies, false), ["rejected", "rejected"], "the rule looks at more than the ids");
      }
    },
  },
];

export const REPORTS: Case[] = [
  {
    name: "a report's number is drawn with its look: an old look never has the greater number",
    finds: [["looks, then draws the number", "a client shows an ended input as working"]],
    run: (faults) => {
      const world = new World(faults, { slowTools: true });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      world.host.submit(answer("Y", "R", "ask-c1"));
      const slow = world.host.reportNow(THREAD, "Y");
      slow.next();
      world.framework.toolsEnd(world.run("R"));
      world.finish("Y");
      slow.next();
      expect(world.shows("Y"), "ended", "a client shows an ended input as working");
    },
  },
  {
    name: "what a client shows, from a held input to its end",
    finds: [["reports for the latest input only", "a client shows something else"]],
    run: (faults) => {
      const world = new World(faults, { slowTools: true }, { oneRunAtATime: true });
      world.host.submit(send("R"));
      const seen = [world.shows("R")];
      world.host.submit(send("H"));
      seen.push(world.shows("H"));
      world.asks("R", "c1");
      seen.push(world.shows("R"));
      world.host.submit(answer("Y", "R", "ask-c1"));
      seen.push(world.shows("Y"));
      world.framework.toolsEnd(world.run("R"));
      world.finish("Y");
      seen.push(world.shows("Y"), world.shows("R"), world.shows("H"));
      expect(seen, ["working", "not known", "waiting", "working", "ended", "ended", "working"], "a client shows something else");
    },
  },
  {
    name: "a server that dies while a call runs, and a framework that throws: nothing is shown as working after its end",
    finds: [["calls a dead run's call running", "a client shows an ended input as working"]],
    run: (faults) => {
      for (const end of ["death", "throw", "silence"] as const) {
        const world = new World(faults, { slowTools: true, silent: end === "silence" });
        world.host.submit(send("R"));
        world.asks("R", "c1");
        world.framework.failNext = end === "throw";
        world.host.submit(answer("Y", "R", "ask-c1"));
        if (end !== "throw") world.crash();
        const wanted = end === "silence" ? "not known" : "ended";
        expect([world.shows("Y"), world.shows("R")], [wanted, wanted], "a client shows an ended input as working");
      }
    },
  },
  {
    name: "a run has ended, a tool of it still runs, and then its server dies: nothing is shown as working after that",
    finds: [["reports nothing about an ended run after a death", "a client shows an ended input as working"]],
    run: (faults) => {
      const world = new World(faults, { slowTools: true, asksInTool: "c1" });
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("X", "R", "ask-c2"));
      world.host.submit(answer("Y", "R", "ask-c1"));
      const again = world.conversation.runs[0]?.asks.find((ask) => ask.state === "pending")?.askId;
      expect(again, "host-c2-2", "nobody was asked again");
      world.host.expire(THREAD, world.run("R"), "host-c2-2");
      expect(world.shows("Y"), "working", "a client does not see the tool");
      world.crash();
      expect([world.shows("Y"), world.shows("R")], ["ended", "ended"], "a client shows an ended input as working");
    },
  },
  {
    name: "a run waits, a tool of it still runs, and its server dies: the tool leaves the list, and the question stays",
    finds: [
      ["keeps a lost tool on the list of a waiting run", "a client shows a tool that is gone"],
      ["lists only what it knows of where nobody can say", "a client shows that a tool has ended, and nobody knows"],
    ],
    run: (faults) => {
      for (const silent of [false, true]) {
        const world = new World(faults, { slowTools: true, asksInTool: "c1", silent });
        world.host.submit(send("R"));
        world.asks("R", "c1", "c2");
        world.host.submit(answer("X", "R", "ask-c2"));
        world.host.submit(answer("Y", "R", "ask-c1"));
        world.crash();
        expect(world.shows("Y"), "waiting", "a client shows a tool that is gone");
        world.host.submit(answer("Z", "Y", "host-c2-2"));
        expect(world.framework.ran, ["c1", "c2"], "the question was lost");
        const listed = world.standing("Z")?.running?.map((entry) => entry.id) ?? "left out";
        expect(listed, silent ? "left out" : ["c2"], silent ? "a client shows that a tool has ended, and nobody knows" : "a client shows a tool that is gone");
      }
    },
  },
  {
    name: "a run whose framework failed goes on later: the tool that was handed over then is not on the list any more",
    finds: [["keeps a lost tool on the list of a waiting run", "a client shows a tool that is gone"]],
    run: (faults) => {
      const world = new World(faults, { slowTools: true, resumesEnded: true });
      world.host.submit(send("R"));
      world.asks("R", "c1");
      world.framework.failNext = true;
      world.host.submit(answer("Y", "R", "ask-c1"));
      expect(world.host.resume(THREAD, world.run("R")), true, "the run did not go on");
      expect(world.standing("Y")?.running, [], "a client shows a tool that is gone");
    },
  },
  {
    name: "nothing comes between the events of a run: no report, and no other run",
    finds: [["writes into another run's events", "a reader asks for a reload"]],
    run: (faults) => {
      const reported = new World(faults);
      reported.host.submit(send("R"));
      reported.framework.ask(reported.run("R"), "c1");
      reported.host.submit(stop("S"));
      expect(reported.fold().needsResync, false, "a reader asks for a reload");

      const world = new World(faults);
      world.host.submit(send("R"));
      world.host.submit(send("N"));
      world.asks("R", "c1");
      world.finish("N");
      expect(world.fold().needsResync, false, "a reader asks for a reload");
      const ends = world.fold().result().turns.map((turn) => turn.outcome?.type);
      expect([ends, world.conversation.waiting], [["paused", "success"], []], "a turn is missing");
    },
  },
  {
    name: "a second run's question waits for the first run's events, and no report names it before it is sent",
    finds: [["names a question that readers do not have", "a person waits for a question that nobody sees"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.host.submit(send("N"));
      world.asks("N", "c9");
      expect([world.questions, world.standing("N")?.asks ?? "left out"], [0, "left out"], "a person waits for a question that nobody sees");
      world.finish("R");
      expect([world.questions, world.standing("N")?.asks, world.shows("N")], [1, [{ askId: "ask-c9" }], "waiting"], "the question never came");
      world.host.submit(answer("Y", "N", "ask-c9"));
      expect(world.framework.ran, ["c9"], "the answer did not count");
    },
  },
  {
    name: "the same, and the framework opens a turn of its own while the question waits to be sent",
    finds: [["names a question that readers do not have", "a person waits for a question that nobody sees"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("N"));
      world.host.submit(send("R"));
      world.host.submit(interject("M", "R"));
      world.framework.ask(world.run("R"), "c1");
      world.framework.ownTurn(world.run("R"), "m-M");
      expect([world.questions, world.standing("M")?.asks ?? "left out"], [0, "left out"], "a person waits for a question that nobody sees");
      world.finish("N");
      expect([world.questions, world.standing("M")?.asks], [1, [{ askId: "ask-c1" }]], "the question never came");
    },
  },
  {
    name: "the report without the last question comes before the turn that goes on with the answers",
    finds: [["empties the list after the turn began", "the list still held an answered question when the turn began"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.asks("R", "c1");
      world.host.submit(answer("Y", "R", "ask-c1"));
      const events = world.conversation.events.map((entry) => entry.event);
      const start = events.findIndex((event) => event["type"] === "turn.start" && listOf(event["inputIds"]).includes("Y"));
      // Other events may stand in between. What counts is the newest report on this input before that turn.
      const reports = events.slice(0, start).flatMap((event) => listOf(event["inputs"]) as Standing[]);
      const newest = reports.filter((entry) => entry.inputId === "R").at(-1);
      expect(newest?.asks, [], "the list still held an answered question when the turn began");
    },
  },
  {
    name: "a reader folds the whole conversation without asking for a reload",
    finds: [["reads, then closes", "it asks for a reload"]],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.host.submit(interject("M", "R"));
      world.asks("R", "c1");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.finish("Y");
      world.host.submit(send("N"));
      world.host.submit(stop("S"));
      const reader = world.fold();
      expect([reader.needsResync, reader.result().turns.length], [false, 3], "it asks for a reload");
    },
  },
];

// ---------------------------------------------------------------- a death at every write

/** What happens to the conversation, step by step. A server can die before each write of it. */
export interface Story {
  name: string;
  manners?: Manners;
  options?: Options;
  tell: (world: World) => void;
  /** Every input of the story, in order: each is sent again after the crash. */
  inputs: Raw[];
}

export const STORIES: Story[] = [
  { name: "a message", tell: (world) => void world.host.submit(send("X")), inputs: [send("X")] },
  { name: "a message whose run ends at once", manners: { instant: true }, tell: (world) => void world.host.submit(send("X")), inputs: [send("X")] },
  {
    name: "a message into a running run",
    tell: (world) => {
      world.host.submit(send("R"));
      world.host.submit(interject("M", "R"));
    },
    inputs: [send("R"), interject("M", "R")],
  },
  {
    name: "two answers",
    tell: (world) => {
      world.host.submit(send("R"));
      world.asks("R", "c1", "c2");
      world.host.submit(answer("Y", "R", "ask-c1"));
      world.host.submit(answer("Z", "R", "ask-c2"));
    },
    inputs: [send("R"), answer("Y", "R", "ask-c1"), answer("Z", "R", "ask-c2")],
  },
  {
    name: "a held message",
    options: { oneRunAtATime: true },
    tell: (world) => {
      world.host.submit(send("R"));
      world.host.submit(send("H"));
      world.finish("R");
    },
    inputs: [send("R"), send("H")],
  },
  {
    name: "a stop",
    options: { oneRunAtATime: true },
    tell: (world) => {
      world.host.submit(send("R"));
      world.host.submit(send("H"));
      world.host.submit(stop("S"));
    },
    inputs: [send("R"), send("H"), stop("S")],
  },
];

/** Tells the story once for each of its writes, lets the server die just before that write, and looks at what is left. */
export function dieAtEveryWrite(story: Story, faults: Fault[]): number {
  let deaths = 0;
  for (let write = 1; ; write += 1) {
    const world = new World(faults, story.manners, story.options);
    world.store.dieAt = write;
    try {
      story.tell(world);
      return deaths;
    } catch (error) {
      if (!(error instanceof Died)) throw error;
    }
    deaths += 1;
    world.store.dieAt = undefined;
    world.crash();
    world.host.forget(THREAD);
    lookAfterCrash(world, story, `death before write ${write}`);
  }
}

function lookAfterCrash(world: World, story: Story, when: string): void {
  const say = (harm: string) => `${harm} (${when})`;
  const receipts = story.inputs.map((raw) => world.host.submit(raw));
  world.host.forget(THREAD);
  for (const [index, raw] of story.inputs.entries()) {
    const inputId = String(raw["inputId"]);
    const got = receipts[index];
    expect(got?.rejection?.class === NAMES.notNow, false, say(`${inputId} hears "not now" for good`));
    if (world.timesRead(inputId) > 1) expect(world.timesRead(inputId), 1, say(`${inputId} was read twice`));
    if (raw["kind"] === "stop" || got?.status === "rejected") continue;
    const ends = world.ends(inputId);
    if (ends.length > 1) expect(ends, ends.slice(0, 1), say(`${inputId} has two ends`));
    const known = ends.length > 0 || world.host.isOpen(THREAD, inputId) || world.timesRead(inputId) > 0 || world.standing(inputId)?.turnIds?.length === 0;
    expect(known, true, say(`nobody learns what became of ${inputId}`));
  }
  const stops = story.inputs.filter((raw) => raw["kind"] === "stop");
  const goesOn = world.conversation.runs.some((run) => run.state !== "ended") || world.conversation.inputs.some((record) => record.kind === "stop" && record.state === "begun");
  if (stops.length > 0) expect(goesOn, false, say("a stop was lost"));
  const tools = world.framework.ran;
  expect(new Set(tools).size, tools.length, say("a tool ran twice"));
  const waits = world.conversation.inputs.some((record) => record.state === "held") && !world.conversation.runs.some((run) => run.state !== "ended");
  expect(waits, false, say("a held input waits for ever"));
  expect(world.fold().needsResync, false, say("a reader asks for a reload"));
}

export const DEATHS: Case[] = STORIES.map((story) => ({
  name: `a server dies before any write of: ${story.name}`,
  finds: DEATH_FINDS(story.name),
  run: (faults) => {
    const deaths = dieAtEveryWrite(story, faults);
    if (deaths < 3) throw new Error(`only ${deaths} deaths`);
  },
}));

function DEATH_FINDS(story: string): Case["finds"] {
  if (story === "a message") {
    return [
      ["counts an undecided delivery of a dead server", 'X hears "not now" for good'],
      ["marks after the hand-over", "X was read twice"],
      ["hands a begun input over again", "X was read twice"],
    ];
  }
  if (story === "a message whose run ends at once") return [["does not look at the stored turns", "X has two ends"]];
  if (story === "two answers") return [["takes a pause up again that it had handed over", "a tool ran twice"]];
  if (story === "a message into a running run") return [["hands a begun input over again", "was read twice"], ["does not look at the stored turns", "has two ends"]];
  if (story === "a stop") return [["forgets a stop that its server left", "a stop was lost"]];
  if (story === "a held message") return [["skips what it holds", "a held input waits for ever"]];
  return [];
}

/** The two halves of one write, told apart: the server that takes over dies as well. */
export const TWO_DEATHS: Case = {
  name: "first look, then write the turn that tells the sender, then mark: a death in between costs nothing",
  finds: [
    ["marks, then writes the turn", "nobody learns what became of M"],
    [["draws a new id for the error turn", "does not look at the stored turns"], "M was told twice"],
  ],
  run: (faults) => {
    for (let write = 1; write < 12; write += 1) {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.leave(interject("M", "R"), "begun");
      const before = world.store.writes;
      world.store.dieAt = before + write;
      try {
        world.crash();
      } catch (error) {
        if (!(error instanceof Died)) throw error;
      }
      world.store.dieAt = undefined;
      world.crash();
      const ends = world.ends("M");
      expect(ends.length > 0, true, "nobody learns what became of M");
      expect(ends.length, 1, "M was told twice");
    }
  },
};

/** Which stored turn belongs to which hand-over. */
export const TURNS: Case[] = [
  {
    name: "one hand-over, two turns, and the server dies in the second: that turn is closed, and its sender learns it",
    finds: [
      ["counts the input's stored turns", "a turn stays open for good"],
      ["looks up the first turn of a hand-over only", "a turn stays open for good"],
      ["writes the error of a take-over under a new turn", "a turn stays open for good"],
    ],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      world.host.submit(interject("M", "R"));
      world.framework.ownTurn(world.run("R"), "m-M");
      world.framework.ownTurn(world.run("R"), "m-M");
      world.crash();
      const states = world.conversation.turns.map((turn) => turn.state);
      expect(states, ["closed", "closed", "closed"], "a turn stays open for good");
      expect(world.ends("M"), ["turn.done", "turn.error"], "wrong ends");
      expect(world.ends("R"), ["turn.done"], "wrong ends");
    },
  },
  {
    name: "one input, two hand-overs: only the one that did not run to its end gets an error, whichever it was",
    finds: [["writes the error of a take-over under a new turn", "a turn stays open for good"]],
    run: (faults) => {
      for (const first of ["ends", "dies"] as const) {
        const world = new World(faults, { resumesEnded: true });
        world.host.submit(send("R"));
        if (first === "ends") world.finish("R");
        else world.crash();
        world.host.resume(THREAD, world.run("R"));
        if (first === "ends") world.crash();
        else world.finish("R");
        world.crash();
        expect(world.ends("R").sort(), ["turn.done", "turn.error"], "wrong ends");
        expect(world.conversation.turns.map((turn) => turn.state), ["closed", "closed"], "a turn stays open for good");
      }
    },
  },
  {
    name: "one input, two hand-overs, and the first had opened two turns: the second still gets its error",
    finds: [["counts the input's stored turns", "a turn stays open for good"]],
    run: (faults) => {
      const world = new World(faults, { resumesEnded: true });
      world.host.submit(send("R"));
      world.host.submit(interject("M", "R"));
      for (let time = 0; time < 2; time += 1) world.framework.ownTurn(world.run("R"), "m-M");
      world.finish("R");
      world.host.resume(THREAD, world.run("R"));
      world.crash();
      expect(world.conversation.turns.at(-1)?.state, "closed", "a turn stays open for good");
      expect(world.ends("M"), ["turn.done", "turn.done", "turn.error"], "wrong ends");
    },
  },
];

/** Two servers take over at once, and one of them is only slow. */
export const TWO_HEIRS: Case = {
  name: "two servers recover the same input, one of them slowly: its sender is told once",
  finds: [["draws a new id for the error turn", "M was told twice"]],
  run: (faults) => {
    const world = new World(faults);
    world.host.submit(send("R"));
    world.leave(interject("M", "R"), "begun");
    const dead = world.host.server;
    world.gone.add(dead);
    world.framework.crash([dead]);
    const slow = world.start().recoverInParts();
    slow.next();
    world.host = world.start();
    // It has written the turn and not yet the mark: in a server with two stores the slow one can come in between.
    const quick = world.host.recoverInParts();
    while (quick.next().value !== "told");
    for (const point of slow) void point;
    for (const point of quick) void point;
    expect(world.ends("M"), ["turn.error"], "M was told twice");
    expect(world.fold().needsResync, false, "a reader asks for a reload");
  },
};

export const REMOVED_TURN: Case = {
  name: "the error turn is removed to shorten the conversation before a slow server writes it too: its sender is told once",
  finds: [["forgets the id of a removed turn", "M was told twice"]],
  run: (faults) => {
    const world = new World(faults);
    world.host.submit(send("R"));
    world.leave(interject("M", "R"), "begun");
    const dead = world.host.server;
    world.gone.add(dead);
    world.framework.crash([dead]);
    const slow = world.start().recoverInParts();
    slow.next();
    world.host = world.start();
    // It has written the turn and not yet the mark: in a server with two stores the slow one can come in between.
    const quick = world.host.recoverInParts();
    while (quick.next().value !== "told");
    world.host.shorten(THREAD);
    for (const point of slow) void point;
    for (const point of quick) void point;
    expect(world.ends("M"), ["turn.error"], "M was told twice");
    expect(world.fold().needsResync, false, "a reader asks for a reload");
  },
};

/** The platform was wrong: the server it called gone was only slow. */
export const NOT_DEAD: Case = {
  name: "a server that seemed dead reports 'not read' while another one recovers: its sender hears one thing",
  finds: [["errs on what was reported meanwhile", "the sender heard 'not read' and 'nobody knows'"]],
  run: (faults) => {
    const world = new World(faults);
    world.host.submit(send("R"));
    const message = world.leave(interject("M", "R"), "begun");
    world.gone.add(world.host.server);
    const heir = world.start();
    const recovery = heir.recoverInParts();
    recovery.next();
    message();
    for (const point of recovery) void point;
    world.host = heir;
    expect([world.timesRead("M"), world.saysNotRead("M"), world.ends("M")], [0, true, []], "the sender heard 'not read' and 'nobody knows'");
  },
};

export const READ_MEANWHILE: Case = {
  name: "a server that seemed dead hands a message over while another one recovers: its sender hears no 'nobody knows'",
  finds: [["errs on what was reported meanwhile", "the message was read, and its sender heard that nobody knows"]],
  run: (faults) => {
    const world = new World(faults);
    world.host.submit(send("R"));
    const living = world.host;
    const second = world.start();
    const message = world.leave(interject("M", "R"), "begun", second);
    world.gone.add(second.server);
    const recovery = world.start().recoverInParts();
    recovery.next();
    message();
    for (const point of recovery) void point;
    world.framework.listen(living);
    expect(living.isOpen(THREAD, "R"), true, "the living run was ended");
    // Only when the run is over do readers get what waited behind it.
    world.finish("R");
    expect([world.timesRead("M"), world.ends("M")], [1, []], "the message was read, and its sender heard that nobody knows");
  },
};

export const HEIR_DIES: Case = {
  name: "a server takes a run over and dies before it asks the framework to stop it: the next one asks",
  finds: [["forgets to stop a run when it dies itself", "the run goes on without a turn"]],
  run: (faults) => {
    const world = new World(faults);
    world.host.submit(send("R"));
    world.gone.add(world.host.server);
    const heir = world.start();
    let died = false;
    world.framework.beforeStop = () => {
      died = true;
      throw new Died("before a stop");
    };
    try {
      heir.recover();
    } catch (error) {
      if (!(error instanceof Died)) throw error;
    }
    expect(died, true, "the heir did not die");
    world.gone.add(heir.server);
    world.host = world.start();
    world.host.recover();
    expect(world.framework.reallyActive(world.run("R")), false, "the run goes on without a turn");
    expect(world.ends("R"), ["turn.error"], "its sender was not told once");
  },
};

export const STOPPED_TOO_LATE: Case = {
  name: "a server is overtaken just before its stop, and somebody goes on with the run: the run that it stops gets its end",
  finds: [["leaves a run open that it stopped too late", "the run is shown as working, and nothing is behind it"]],
  run: (faults) => {
    const world = new World(faults, { resumesEnded: true }, { oneRunAtATime: true });
    world.host.submit(send("R"));
    const runId = world.run("R");
    world.gone.add(world.host.server);
    const late = world.start();
    let resumed = false;
    world.framework.beforeStop = () => {
      world.gone.add(late.server);
      world.host = world.start();
      world.host.recover();
      resumed = world.host.resume(THREAD, runId);
    };
    late.recover();
    expect([resumed, world.framework.reallyActive(runId)], [true, false], "nobody overtook it");
    expect(world.shows("R"), "ended", "the run is shown as working, and nothing is behind it");
    expect(world.ends("R"), ["turn.error", "turn.error"], "its sender does not learn it");
    expect(world.host.submit(send("N")).status, "accepted", "the next message waits for good");
  },
};

export const STILL_RUNS: Case = {
  name: "a server that seemed dead still has a run: it gets its error turn, and the framework is asked to stop",
  finds: [["leaves the run of a server that seemed dead", "the run goes on without a turn"]],
  run: (faults) => {
    const world = new World(faults);
    world.host.submit(send("R"));
    world.gone.add(world.host.server);
    world.host = world.start();
    world.host.recover();
    expect(world.ends("R"), ["turn.error"], "its sender does not learn it");
    expect(world.framework.reallyActive(world.run("R")), false, "the run goes on without a turn");
  },
};

export const RUNS_AGAIN: Case = {
  name: "a server was only slow, and its framework hears a stop from nobody else: it runs again, finds the error turn and ends its run",
  finds: [["goes on with a run that got its error turn", "the run goes on, and readers get it after its end"]],
  run: (faults) => {
    for (const next of ["a text", "a question", "a tool's end"] as const) {
      const world = new World(faults, { ownRunsOnly: true, slowTools: true }, { oneRunAtATime: true });
      world.host.submit(send("R"));
      let last = "R";
      if (next === "a tool's end") {
        world.asks("R", "c1");
        world.host.submit(answer("Y", "R", "ask-c1"));
        last = "Y";
      }
      const run = world.run("R");
      world.gone.add(world.host.server);
      world.host = world.start();
      world.host.recover();
      expect([world.ends(last).at(-1), world.framework.reallyActive(run)], ["turn.error", true], "the new server could stop it");
      const before = world.events("turn.start").length + world.events("hitl.ask").length;

      if (next === "a text") world.framework.say(run, "late");
      if (next === "a question") world.framework.ask(run, "c9");
      if (next === "a tool's end") world.framework.toolsEnd(run);
      const after = world.events("turn.start").length + world.events("hitl.ask").length;
      const active = world.framework.reallyActive(run);
      expect([active, world.said(), after - before, world.fold().needsResync], [false, [], 0, false], "the run goes on, and readers get it after its end");
      expect(world.ends(last).filter((end) => end === "turn.error"), ["turn.error"], "its sender was told twice");
      expect(world.host.submit(send("N")).status, "accepted", "the next message waits for good");
    }
  },
};

export const TAKE_OVER: Case[] = [
  {
    name: "a server is gone and the run's turn is open: the error closes that turn, and no other turn names the input",
    finds: [
      ["writes the error of a take-over under a new turn", "a reader's fold keeps a turn open for good"],
      ["does not look at the stored turns", "a second turn names the input"],
    ],
    run: (faults) => {
      for (const when of ["begun", "running", "after a text", "after an answer"] as const) {
        const world = new World(faults, { slowTools: true });
        let last = "R";
        if (when === "begun") world.leave(send("R"), "begun");
        else world.host.submit(send("R"));
        if (when === "after a text") world.framework.say(world.run("R"), "half");
        if (when === "after an answer") {
          world.asks("R", "c1");
          world.host.submit(answer("Y", "R", "ask-c1"));
          last = "Y";
        }
        const turnId = String(world.events("turn.start").at(-1)?.["turnId"]);
        world.crash();
        const folded = world.folded(last);
        expect(folded.filter((turn) => turn.outcome === "open"), [], `a reader's fold keeps a turn open for good (${when})`);
        expect(folded, [{ turnId, outcome: "error", ends: 1 }], `a second turn names the input (${when})`);
        expect(world.fold().needsResync, false, "a reader asks for a reload");
      }
    },
  },
  {
    name: "one take-over, a run with an open turn and a message that no turn names: one end for each, and the message's turn has the id that was fixed",
    finds: [
      ["writes the error of a take-over under a new turn", "a reader's fold keeps a turn open for good"],
      ["draws a new id for the error turn", "the message's turn has another id than the one that was fixed"],
    ],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      const own = String(world.events("turn.start").at(-1)?.["turnId"]);
      world.leave(interject("M", "R"), "begun");
      const fixed = world.conversation.inputs.find((record) => record.inputId === "M")?.errorTurnId;
      world.crash();
      expect(world.folded("R"), [{ turnId: own, outcome: "error", ends: 1 }], "a reader's fold keeps a turn open for good");
      expect(world.folded("M"), [{ turnId: fixed, outcome: "error", ends: 1 }], "the message's turn has another id than the one that was fixed");
      expect(world.fold().needsResync, false, "a reader asks for a reload");
    },
  },
  {
    name: "a message had joined the run when its server died: no turn is opened for it, and its report names the turn that the error closed",
    finds: [
      ["does not join a message", "the message's sender does not learn how the run ended"],
      ["writes the error of a take-over under a new turn", "a reader's fold keeps a turn open for good"],
    ],
    run: (faults) => {
      const world = new World(faults);
      world.host.submit(send("R"));
      const own = String(world.events("turn.start").at(-1)?.["turnId"]);
      world.host.submit(interject("M", "R"));
      expect(world.timesRead("M"), 1, "the message was not handed over");
      world.crash();
      expect([world.folded("R"), world.folded("M")], [[{ turnId: own, outcome: "error", ends: 1 }], []], "a reader's fold keeps a turn open for good");
      expect([world.standing("M")?.turnIds, world.shows("M")], [[own], "ended"], "the message's sender does not learn how the run ended");
      expect([world.timesRead("M"), world.host.submit(interject("M", "R")).status], [1, "duplicate"], "the message was handed over again");
    },
  },
  {
    name: "the replaced server comes back and its run writes and ends: readers get nothing of it after the error",
    finds: [
      ["delivers the end that a replaced server still reports", "readers get a second end of the turn"],
      ["delivers what an ended run still says", "readers get a text after the turn's end"],
      ["looks at the record only now and then", "readers get a text after the turn's end"],
    ],
    run: (faults) => {
      for (const next of ["an end", "a text"] as const) {
        const world = new World(faults, { ownRunsOnly: true });
        world.host.submit(send("R"));
        const run = world.run("R");
        world.framework.say(run, "half");
        world.gone.add(world.host.server);
        world.host = world.start();
        world.host.recover();
        expect(world.framework.reallyActive(run), true, "the new server could stop it");
        const before = world.folded("R");
        expect(before.map(({ outcome, ends }) => [outcome, ends]), [["error", 1]], "the take-over did not close the turn");
        if (next === "a text") world.framework.say(run, "late");
        world.framework.finish(run);
        const harm = next === "an end" ? "readers get a second end of the turn" : "readers get a text after the turn's end";
        expect([world.folded("R"), world.said(), world.fold().needsResync], [before, ["half"], false], harm);
      }
    },
  },
];

export const GROUPS: { name: string; cases: Case[] }[] = [
  { name: "the form of an input", cases: FORM },
  { name: "the settings of an input", cases: SETTINGS_OF_AN_INPUT },
  { name: "a part of a message", cases: PARTS },
  { name: "the record of an input", cases: RECORD },
  { name: "held inputs", cases: HELD },
  { name: "a stop", cases: STOP },
  { name: "a message into a running run", cases: INTERJECT },
  { name: "answers", cases: ANSWERS },
  { name: "the questions of a pause", cases: PAUSES },
  { name: "answers of an earlier revision", cases: EARLIER },
  { name: "answers, when the server stops or the run goes on", cases: AFTER_A_STOP },
  { name: "the host's reports", cases: REPORTS },
  { name: "the turns of a hand-over", cases: TURNS },
  { name: "the error of a take-over", cases: TAKE_OVER },
  { name: "a death at every write", cases: [...DEATHS, TWO_DEATHS, TWO_HEIRS, REMOVED_TURN, NOT_DEAD, READ_MEANWHILE, STILL_RUNS, RUNS_AGAIN, HEIR_DIES, STOPPED_TOO_LATE] },
];
