/** What Pi's session shows after the server stopped while a call ran, and what the package makes of it: with Pi's real agent. */
import { Agent, runToolCall, type AgentToolCall, type StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type AgEvent, ASKED_AGAIN, NOT_RUN, reduce, RESULT_UNKNOWN } from "@silverprotocol/core";
import { createPiInput, createPiNormalizer, PI_HOST_ASK, PI_HOST_STARTED, type PiParkedCall } from "@silverprotocol/pi";
import { describe, expect, it } from "vitest";
import { problemsAfterANo, problemsAfterTheResult, problemsOf, problemsWhenAskedAgain, problemsWithNewQuestion, RESTART_CASES, RESTART_CASES_WITH_NEW_QUESTION, type RestartScene, type RestartSceneAfterTheResult, type RestartSceneAskedAgain, type RestartSceneWithNewQuestion, SAVED } from "./restart-cases.js";

type Parked = PiParkedCall<AgentToolCall, AssistantMessage>;
type Outcome = Awaited<ReturnType<typeof runToolCall>>;
const input = createPiInput<AgentToolCall, AssistantMessage>({ editFits: () => true });
const text = (t: string) => [{ type: "text" as const, text: t }];
/** What a store gives back. */
const stored = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** An app whose tools note what ran. `onRun`: what happens while a tool runs. */
function app(replies: AssistantMessage[], messages: Agent["state"]["messages"] = [], onRun?: (to: string) => Promise<void>) {
  const provider = fauxProvider({ api: "faux" });
  provider.setResponses(replies);
  const seen: string[] = [];
  const ran: string[] = [];
  const agent = new Agent({
    streamFn: ((m, c, o) => {
      seen.push(JSON.stringify(c.messages));
      return provider.provider.streamSimple(m, c, o);
    }) as StreamFn,
    initialState: {
      model: provider.getModel(),
      messages,
      tools: [{
        name: "pay", label: "pay", description: "Pays.", parameters: { type: "object", properties: { to: { type: "string" } }, required: ["to"] },
        execute: async (_id, p) => {
          const { to } = p as { to: string };
          ran.push(to);
          await onRun?.(to);
          return { content: text(`paid ${to}`), details: undefined };
        },
      }],
    },
  });
  return { agent, seen, ran };
}
const calls = (...to: string[]) => fauxAssistantMessage(to.map((t) => fauxToolCall("pay", { to: t }, { id: t })), { stopReason: "toolUse" });

/** A run that parks each call, and the pause that the app saves. */
async function parked(...to: string[]) {
  return parkedIn([], ...to);
}
/** The same in a conversation that is there already. */
async function parkedIn(before: Agent["state"]["messages"], ...to: string[]) {
  const { agent } = app([calls(...to)], before);
  const pi = createPiNormalizer({ invokeId: `run${before.length + 1}` });
  const events: AgEvent[] = [];
  const asked = new Map<string, { toolCall: AgentToolCall; assistantMessage: AssistantMessage }>();
  agent.subscribe((e, signal) => void events.push(...pi.push(e, signal)));
  agent.beforeToolCall = async ({ toolCall, assistantMessage }) => {
    const askId = crypto.randomUUID();
    asked.set(askId, { toolCall, assistantMessage });
    events.push(...pi.push({ type: PI_HOST_ASK, ask: { askId, kind: "approval", message: "May it pay?", toolCallId: toolCall.id } }));
    return { block: true, terminate: true, reason: "PLACEHOLDER" };
  };
  await agent.prompt("go");
  events.push(...pi.flush());
  const asks = reduce(events).result.turns.flatMap(({ outcome }) => (outcome?.type === "paused" ? outcome.asks : []));
  return { events, saved: stored({ pause: asks.map((ask): Parked => ({ ask, ...asked.get(ask.askId)! })), messages: agent.state.messages }) };
}

/** The app goes on from what it had saved. */
async function resume(pause: readonly Parked[], messages: Agent["state"]["messages"], given: Parameters<typeof input.answers>[1], host: Parameters<typeof input.answers>[2], onEvent?: (e: AgEvent, session: Agent["state"]["messages"]) => void) {
  const { native, report } = input.answers(pause, given, host);
  const { agent, seen, ran } = app([fauxAssistantMessage("fine")], messages);
  const { tools } = agent.state;
  const history = native.history(messages);
  const outcomes: Outcome[] = [];
  for (const { toolCall, assistantMessage } of native.calls) outcomes.push(await runToolCall(toolCall, { tools, assistantMessage, context: { messages: history, tools } }));
  agent.state.messages = native.history(messages, outcomes);
  const pi = createPiNormalizer({ invokeId: "run2" });
  const events = [...report, ...native.earlier(outcomes)].flatMap((r) => pi.push(r));
  agent.subscribe((e, signal) => {
    const out = pi.push(e, signal);
    events.push(...out);
    for (const ev of out) onEvent?.(ev, agent.state.messages);
  });
  const next = native.prompt(outcomes);
  await (next.length > 0 ? agent.prompt(next) : agent.continue());
  events.push(...pi.flush());
  const closedAs = events.flatMap((e) => (e.type === "tool.done" ? [String(e.outcome)] : []))[0];
  return { ran, runs: ran.length, modelSaw: seen[0]!, closedAs, events, messages: stored(agent.state.messages) };
}

const saved: Outcome = { result: { content: text(SAVED), details: undefined }, isError: false } as Outcome;
/** The app deletes the saved pause late, so it is still there when the same input comes a second time. */
function sceneOf(kept: Parked[], messages: Agent["state"]["messages"]): RestartScene {
  let now = messages;
  const pause = () => input.afterRestart(kept, now);
  return {
    open: input.openAsks(pause()),
    check: (given, host) => input.check(pause(), given, host),
    resume: async (given, host) => {
      const done = await resume(pause(), now, given, host as Parameters<typeof input.answers>[2]);
      now = done.messages;
      return done;
    },
    saved,
  };
}

/** The server stops while the approved call runs. The app saved the pause that the converter gave it. */
async function stoppedAfterTheYes(): Promise<RestartScene> {
  const { saved: { pause, messages } } = await parked("Ann");
  const { native } = input.answers(pause, [{ answers: [{ askId: pause[0]!.ask.askId, status: "resolved" }] }], { started: [] });
  return sceneOf(stored(native.pause) as Parked[], messages);
}

/** What the session holds while a tool runs: with nothing saved but that, it is what a stop of the server leaves. */
async function sessionDuring(who: string, ...to: string[]): Promise<Agent["state"]["messages"]> {
  let copy: Agent["state"]["messages"] | undefined;
  const { agent } = app([calls(...to), fauxAssistantMessage("fine")], [], async (one) => {
    if (one !== who) return;
    await new Promise((r) => setTimeout(r, 5)); // the others are done
    copy = stored(agent.state.messages);
  });
  await agent.prompt("go");
  return copy!;
}

/** The session at the moment when our stream has just shown the call's result. */
type AtTheResult = { pause: Parked[]; messages: Agent["state"]["messages"]; runs: number };
function afterTheResult({ pause: kept, messages, runs }: AtTheResult): RestartSceneAfterTheResult {
  return {
    ...sceneOf(kept, messages),
    before: { runs, shown: "paid Ann" },
    nextMessage: () => {
      // As the README says: what may have run is settled together with the new message.
      const pause = input.afterRestart(kept, messages);
      return resume(pause, messages, [{ messages: [{ id: "u2", threadId: "t", role: "user", content: text("and now?") }] }], { started: input.openAsks(pause).map(({ key }) => key) });
    },
  };
}

/** A parked call gets its yes, runs, and goes in with `prompt()`. `stored`: the session as the app last saved it, before the yes. */
async function parkedAtTheResult(which: "stored" | "in memory"): Promise<AtTheResult & { before: Parked[]; yes: Parameters<typeof input.answers>[1] }> {
  const { saved: { pause, messages } } = await parked("Ann");
  const yes = [{ answers: [{ askId: pause[0]!.ask.askId, status: "resolved" }] }];
  let at: Agent["state"]["messages"] | undefined;
  const { ran } = await resume(pause, messages, yes, { started: [] }, (e, session) => {
    if (e.type === "tool.done" && e.outcome === "ok") at ??= stored(session);
  });
  return { pause: stored(input.answers(pause, yes, { started: [] }).native.pause) as Parked[], messages: which === "stored" ? messages : at!, runs: ran.length, before: pause, yes };
}

/** A tool runs inside Pi's own run: after a yes in a hook that waited, or without one. */
async function runningAtTheResult(): Promise<AtTheResult> {
  const { agent, ran } = app([calls("Ann"), fauxAssistantMessage("fine")]);
  const pi = createPiNormalizer({ invokeId: "run1" });
  let at: Agent["state"]["messages"] | undefined;
  agent.subscribe((e, signal) => {
    if (pi.push(e, signal).some((ev) => ev.type === "tool.done" && ev.outcome === "ok")) at ??= stored(agent.state.messages);
  });
  await agent.prompt("go");
  return { pause: [], messages: at!, runs: ran.length };
}

describe("Pi: the server stops when the result has just been shown", () => {
  it.each([
    ["a parked call, and the session as it was saved before the yes", () => parkedAtTheResult("stored")],
    ["a parked call, and the session as the agent has it", () => parkedAtTheResult("in memory")],
    ["a call that Pi ran itself", runningAtTheResult],
  ])("%s", async (_, build) => {
    expect(await problemsAfterTheResult(async () => afterTheResult(await build()))).toEqual([]);
  });

  it("the session doesn't have the result that the stream has shown, if Pi ran the call itself", async () => {
    const { messages } = await runningAtTheResult();
    expect(messages.at(-1)!.role).toBe("assistant");
  });

  it("control: without the marked pause, a stored yes runs the call a second time", async () => {
    const { before, messages, yes, runs } = await parkedAtTheResult("stored");
    const again = await resume(input.afterRestart(before, messages), messages, yes, { started: [] });
    expect([runs, again.runs]).toEqual([1, 1]);
  });

  it("control: with the pause deleted before the session is saved, nobody hears that the call ran", async () => {
    const { messages } = await parkedAtTheResult("stored");
    const problems = await problemsAfterTheResult(async () => afterTheResult({ pause: [], messages, runs: 1 }));
    expect(problems).toEqual(["the call isn't open, and the model didn't see the result that was shown"]);
  });
});

describe("Pi: a call that had its yes when the server stopped", () => {
  it.each(RESTART_CASES)("a parked call: $title", async (one) => {
    expect(await problemsOf(one, await stoppedAfterTheYes())).toEqual([]);
  });

  /** The app saves what the converter gives it, each time. */
  function askedAgainScene(kept: Parked[], messages: Agent["state"]["messages"]): RestartSceneAskedAgain {
    let [saves, now] = [kept, messages];
    const pause = () => input.afterRestart(saves, now);
    return {
      ...sceneOf(kept, messages),
      openNow: () => input.openAsks(pause()),
      state: () => JSON.stringify(saves),
      askAgain: async (keys) => {
        const { native, report } = input.askAgain(pause(), keys);
        saves = stored(native) as Parked[];
        const pi = createPiNormalizer(); // a new id each time
        const events = [...report.flatMap((r) => pi.push(r)), ...pi.flush()];
        const [turn] = reduce(events).result.turns;
        return { turnId: turn!.turnId, asks: turn!.outcome?.type === "paused" ? turn!.outcome.asks : [], runs: 0, modelCalls: 0 }; // it has no agent
      },
      resume: async (given, host) => {
        const done = await resume(pause(), now, given, host as Parameters<typeof input.answers>[2]);
        now = done.messages;
        return done;
      },
      stopsAgainAfter: async (given) => {
        // The session is as it was: Pi writes nothing while an approved call runs.
        saves = stored(input.answers(pause(), given, { started: [] }).native.pause) as Parked[];
      },
    };
  }

  // `askAgain()` gives a question back that nobody has answered. Whether it makes the entry anew or not, the text to save
  // is the same, so no test can tell; the shared case asks only that it is the same.
  it("a parked call that had not started: the person is asked again", async () => {
    expect(await problemsWhenAskedAgain(async () => {
      const { saved: { pause, messages } } = await parked("Ann");
      const { native } = input.answers(pause, [{ answers: [{ askId: pause[0]!.ask.askId, status: "resolved" }] }], { started: [] });
      return askedAgainScene(stored(native.pause) as Parked[], messages);
    })).toEqual([]);
  });

  it("a call that only the session shows: the same, and the question doesn't say that somebody approved it", async () => {
    const messages = await sessionDuring("Ann", "Ann");
    expect(await problemsWhenAskedAgain(async () => askedAgainScene([], messages))).toEqual([]);
    const pause = input.afterRestart([], messages);
    const asks = input.openAsks(input.askAgain(pause, [input.openAsks(pause)[0]!.key]).native as Parked[]).map(({ ask }) => [ask.message, ask.reason]);
    expect(asks).toEqual([[`${NOT_RUN} Do you want pay to run now?`, undefined]]);
  });

  it("two calls that only the session shows: each can be asked again, together or alone", async () => {
    const messages = await sessionDuring("Ann", "Ann", "Bob");
    const pause = input.afterRestart([], messages);
    const [ann, bob] = input.openAsks(pause).map(({ key }) => key);
    const both = input.askAgain(pause, [ann!, bob!]).native as Parked[];
    const [yes, no] = both.map(({ ask }) => ask.askId);
    expect((await resume(input.afterRestart(stored(both), messages), messages, [{ answers: [{ askId: yes!, status: "resolved" }, { askId: no!, status: "declined" }] }], { started: [] })).ran).toEqual(["Ann"]);
    const one = input.afterRestart(stored(input.askAgain(pause, [bob!]).native) as Parked[], messages);
    expect(input.openAsks(one).map(({ ask, mayHaveRun }) => [ask.toolCallId, mayHaveRun])).toEqual([["Ann", true], ["Bob", undefined]]);
  });

  it("a stored no stays a no after a restart", async () => {
    const build = async () => {
      const { saved: { pause, messages } } = await parked("Ann");
      const { askId } = pause[0]!.ask;
      const { native } = input.answers(pause, [{ answers: [{ askId, status: "declined", reason: "not Ann" }] }], { started: [] });
      return { scene: sceneOf(stored(native.pause) as Parked[], messages), askId };
    };
    expect(await problemsAfterANo(build)).toEqual([]);
    const { modelSaw, closedAs } = await (await build()).scene.resume([], { started: [] });
    expect([modelSaw.includes("not Ann"), modelSaw.includes("PLACEHOLDER"), closedAs]).toEqual([true, false, "denied"]);
  });

  it("what the app had said about a call also stays after the next stop", async () => {
    const { saved: { pause, messages } } = await parked("Ann", "Bob");
    const yes = [{ answers: pause.map(({ ask }) => ({ askId: ask.askId, status: "resolved" })) }];
    const marked = input.afterRestart(stored(input.answers(pause, yes, { started: [] }).native.pause) as Parked[], messages);
    const [ann, bob] = input.openAsks(marked).map(({ key }) => key);
    const { native } = input.answers(marked, [], { started: [ann!], finished: [{ key: bob!, outcome: saved }] });
    const after = input.afterRestart(stored(native.pause) as Parked[], messages);
    expect(input.openAsks(after)).toEqual([]);
    const { ran, modelSaw, events } = await resume(after, messages, [], { started: [] });
    expect([ran, modelSaw.includes(RESULT_UNKNOWN), modelSaw.includes(SAVED)]).toEqual([[], true, true]);
    expect(events.flatMap((e) => (e.type === "tool.done" ? [[e.toolCallId, e.outcome, JSON.stringify(e.content).includes(RESULT_UNKNOWN)]] : []))).toEqual([["Ann", "error", true], ["Bob", "ok", false]]);
  });

  it("the conversation went on after a saved no: the no still gets its place", async () => {
    const { saved: { pause, messages } } = await parked("Ann");
    const no = stored(input.answers(pause, [{ answers: [{ askId: pause[0]!.ask.askId, status: "declined", reason: "not Ann" }] }], { started: [] }).native.pause) as Parked[];
    const later = [...messages, { role: "user" as const, content: text("and now?"), timestamp: Date.now() + 5 }] as Agent["state"]["messages"];
    const { native } = input.answers(input.afterRestart(no, later), [], { started: [] });
    expect(JSON.stringify(native.history(later, []))).toContain("not Ann");
    expect(JSON.stringify(native.history(later, []))).not.toContain("PLACEHOLDER");
  });

  it("the text of a question that is asked again: the first one's, and the app can write it where that isn't right", async () => {
    const { saved: { pause } } = await parked("Ann");
    const own = createPiInput<AgentToolCall, AssistantMessage>({ editFits: () => true, question: ({ name, arguments: { to } }) => `${name} for ${String(to)}, shall it run?` });
    const textAfter = (with_: typeof own, reply?: { to: string }) => {
      const { native } = with_.answers(pause, [{ answers: [{ askId: pause[0]!.ask.askId, status: "resolved", ...(reply ? { reply } : {}) }] }], { started: [] });
      return with_.askAgain(native.pause, [with_.openAsks(native.pause)[0]!.key]).native[0]!.ask.message;
    };
    expect([textAfter(input), textAfter(own)]).toEqual([`${ASKED_AGAIN} May it pay?`, `${ASKED_AGAIN} May it pay?`]);
    // Long ones aren't cut without a word, and no character is cut in half.
    const long = textAfter(input, { to: `${"x".repeat(1_992)}\u{1f600}${"y".repeat(9_000)}` })!;
    expect(long).toContain("too long to show in full");
    expect([long.length < 2_300, long.endsWith("x")]).toEqual([true, true]);
    expect(textAfter(own, { to: "z".repeat(9_000) })).toContain("shall it run?");
    expect([textAfter(input, { to: "Eve" }), textAfter(own, { to: "Eve" })]).toEqual([`${ASKED_AGAIN} Run pay with {"to":"Eve"}?`, `${ASKED_AGAIN} pay for Eve, shall it run?`]);
    // Asked a third time, it says why once.
    const again = (p: readonly Parked[], reply?: { to: string }) => {
      const { native } = input.answers(p, [{ answers: [{ askId: p[0]!.ask.askId, status: "resolved", ...(reply ? { reply } : {}) }] }], { started: [] });
      return input.askAgain(native.pause, [input.openAsks(native.pause)[0]!.key]).native;
    };
    expect(again(again(pause))[0]!.ask.message).toBe(`${ASKED_AGAIN} May it pay?`);
    expect(again(again(pause, { to: "Eve" }))[0]!.ask.message).toBe(`${ASKED_AGAIN} Run pay with {"to":"Eve"}?`);
  });

  it("the conversation went on: a question that was asked again stays open, and its result stands behind its call", async () => {
    const { saved: { pause, messages } } = await parked("Ann");
    const marked = stored(input.answers(pause, [{ answers: [{ askId: pause[0]!.ask.askId, status: "resolved" }] }], { started: [] }).native.pause) as Parked[];
    const later = [...messages, { role: "user" as const, content: text("and now?"), timestamp: Date.now() + 5 }, { ...fauxAssistantMessage("I see."), timestamp: Date.now() + 6 }] as Agent["state"]["messages"];
    const old = input.afterRestart(marked, later);
    const now = input.afterRestart(stored(input.askAgain(old, [input.openAsks(old)[0]!.key]).native) as Parked[], later);
    expect(input.openAsks(now).map((o) => o.mayHaveRun)).toEqual([undefined]);
    const { native } = input.answers(now, [{ answers: [{ askId: now[0]!.ask.askId, status: "resolved" }] }], { started: [] });
    expect(native.calls.map(({ toolCall }) => toolCall.arguments)).toEqual([{ to: "Ann" }]);
    expect(native.history(later, [saved]).map((m) => m.role)).toEqual(later.map((m) => m.role));
    expect(JSON.stringify(native.history(later, [saved]))).toContain(SAVED);
  });

  /** After the restart, and before the app said a word about the old call, the person wrote again: that run waits too. */
  async function withNewQuestion(): Promise<RestartSceneWithNewQuestion> {
    const { saved: { pause, messages } } = await parked("Ann");
    const old = input.answers(pause, [{ answers: [{ askId: pause[0]!.ask.askId, status: "resolved" }] }], { started: [] }).native.pause;
    const next = await parkedIn(messages, "Bob");
    const scene = sceneOf(stored([...old, ...next.saved.pause]) as Parked[], next.saved.messages);
    return {
      ...scene,
      resume: async (given, host) => {
        const { ran, events, ...done } = (await scene.resume(given, host)) as Awaited<ReturnType<typeof resume>>;
        const closedAs = events.flatMap((e) => (e.type === "tool.done" && e.toolCallId === "Ann" ? [String(e.outcome)] : []))[0];
        return { ...done, closedAs, runs: ran.filter((to) => to === "Ann").length, newRuns: ran.filter((to) => to === "Bob").length };
      },
    };
  }

  describe("the conversation went on, and the new question is about a call with the same id", () => {
    /** Ann's call had its yes and waits for the app's word. Bob's call, of a later reply, has the same id. */
    async function sameId() {
      const { saved: { pause, messages } } = await parked("Ann");
      const old = input.answers(pause, [{ answers: [{ askId: pause[0]!.ask.askId, status: "resolved" }] }], { started: [] }).native.pause as Parked[];
      const { agent } = app([fauxAssistantMessage([fauxToolCall("pay", { to: "Bob" }, { id: "Ann" })], { stopReason: "toolUse", timestamp: Date.now() + 5 })], messages); // a later one, also on a fast machine
      const asked: Parked[] = [];
      agent.beforeToolCall = async ({ toolCall, assistantMessage }) => {
        asked.push({ ask: { askId: "new", kind: "approval", toolCallId: toolCall.id }, toolCall, assistantMessage });
        return { block: true, terminate: true, reason: "PLACEHOLDER" };
      };
      await agent.prompt("and Bob");
      const session = stored(agent.state.messages);
      return { pause: input.afterRestart(stored([...old, ...asked]) as Parked[], session), session };
    }
    const ended = (outcome: object) => ({ result: { content: text("paid Ann"), details: undefined }, ...outcome }) as unknown as Outcome;
    const word = (key: string, how: Outcome | "started") => (how === "started" ? { started: [key] } : { started: [], finished: [{ key, outcome: how }] });

    it("both are unclear, and nothing runs without a yes that counts", async () => {
      const { pause, session } = await sameId();
      const open = input.openAsks(pause);
      expect(open.map((o) => [o.unclear, o.mayHaveRun])).toEqual([[true, true], [true, undefined]]);
      expect(() => input.askAgain(pause, [open[0]!.key])).toThrow();
      const yes = [{ answers: [{ askId: "new", status: "resolved" }] }];
      expect(() => input.answers(pause, yes, { started: [] })).toThrow();
      expect((await resume(pause, session, yes, { started: [open[0]!.key] })).ran).toEqual([]);
    });
    it.each<[string, Outcome | "started", string, string]>([
      ["it isn't known whether it ran", "started", "error", RESULT_UNKNOWN],
      ["it ran", ended({ isError: false, durationMs: 3 }), "ok", "paid Ann"],
      ["it ran, and nobody saved how long it took", ended({ isError: false }), "ok", "paid Ann"],
      ["it ran and failed", ended({ isError: true, durationMs: 3 }), "error", ""],
      ["it failed, and nobody saved how long it took", ended({ isError: true }), "error", ""],
    ])("the older one never reads as refused: %s", async (_, how, outcome, says) => {
      const { pause, session } = await sameId();
      const { ran, events, modelSaw } = await resume(pause, session, [], word(input.openAsks(pause)[0]!.key, how));
      expect(ran).toEqual([]);
      const done = events.flatMap((e) => (e.type === "tool.done" ? [e] : []));
      expect(done.map((e) => [e.toolCallId, e.outcome])).toEqual([["Ann", outcome]]);
      expect(JSON.stringify(done)).toContain(says);
      expect(modelSaw).toContain("its id was not unique");
      expect(reduce(events).needsResync).toBe(false);
    });
  });

  it.each(RESTART_CASES_WITH_NEW_QUESTION)("the conversation went on: $title", async (one) => {
    expect(await problemsWithNewQuestion(one, await withNewQuestion())).toEqual([]);
  });

  it("the result of an old call stands right behind it, where every provider wants it", async () => {
    const { saved: { pause, messages } } = await parked("Ann");
    const old = input.answers(pause, [{ answers: [{ askId: pause[0]!.ask.askId, status: "resolved" }] }], { started: [] }).native.pause as Parked[];
    const later = [...messages, { role: "user" as const, content: text("and now?"), timestamp: 9 }, fauxAssistantMessage("I see.")] as Agent["state"]["messages"];
    const now = input.afterRestart(old, later);
    const { native } = input.answers(now, [], { started: [], finished: [{ key: input.openAsks(now)[0]!.key, outcome: saved }] });
    const settled = native.history(later, []);
    expect(settled.map((m) => m.role)).toEqual(later.map((m) => m.role));
    expect(settled[messages.length - 1]).toMatchObject({ role: "toolResult", toolCallId: "Ann", isError: false, content: text(SAVED) });
    expect(native.prompt([])).toEqual([]); // nothing new to ask the model
    expect(native.earlier([]).map(({ type }) => type)).toEqual(["message_start", "message_end"]);
    expect(input.afterRestart(old, settled)).toEqual([]);
    // Without the outcomes, the messages stay as they are: that is what the calls get to see.
    expect(native.history(later)).toEqual(later);
  });

  it("a result of an old call comes behind the other results of its reply", () => {
    const at = (m: object, timestamp: number) => ({ ...m, timestamp });
    const messages = stored([at(calls("Ann", "Bob"), 1), at({ role: "toolResult", toolCallId: "Ann", toolName: "pay", content: text("paid Ann"), isError: false }, 2), at({ role: "user", content: text("and?") }, 3)]) as Agent["state"]["messages"];
    const pause = input.afterRestart([], messages);
    const { native } = input.answers(pause, [], { started: [input.openAsks(pause)[0]!.key] });
    expect(native.history(messages, []).map((m) => (m.role === "toolResult" ? m.toolCallId : m.role))).toEqual(["assistant", "Ann", "Bob", "user"]);
  });

  // Only the session is there. A call that nobody knows to have had a yes never runs.
  it.each(RESTART_CASES)("a hook that waited: $title", async (one) => {
    const messages = await sessionDuring("Ann", "Ann");
    const problems = await problemsOf(one, sceneOf([], messages));
    expect(problems).toEqual([]);
  });

  it("Pi's session doesn't show that a parked call had its yes", async () => {
    const { saved: { pause, messages } } = await parked("Ann");
    // The same messages stand there before the yes and while the call runs: the placeholder is all there is.
    expect(messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "Ann", isError: true, content: text("PLACEHOLDER") });
    expect(input.afterRestart([], messages)).toEqual([]);
    expect(input.openAsks(input.afterRestart(pause, messages))[0]!.mayHaveRun).toBeUndefined();
  });

  it("changed arguments: the question that is asked again names them, and its yes runs them; a no beside it stays", async () => {
    const { saved: { pause, messages } } = await parked("Ann", "Bob");
    const [ann, bob] = pause.map(({ ask }) => ask.askId);
    const given = [{ answers: [{ askId: ann, status: "resolved", reply: { to: "Eve" } }, { askId: bob, status: "declined" }] }];
    const next = input.afterRestart(stored(input.answers(pause, given, { started: [] }).native.pause) as Parked[], messages);
    const open = input.openAsks(next);
    expect(open.map((o) => [o.ask.toolCallId, o.mayHaveRun])).toEqual([["Ann", true]]); // Bob's no is saved
    expect(input.check(next, given, { started: [] }).refused.map(({ code }) => code)).toEqual(["not-open", "not-open"]);
    const { native, report } = input.askAgain(next, [open[0]!.key]);
    const now = input.afterRestart(stored(native) as Parked[], messages);
    const [question] = input.openAsks(now);
    expect(question!.ask).toMatchObject({ message: `${ASKED_AGAIN} Run pay with {"to":"Eve"}?`, reason: "PLACEHOLDER" }); // the block's text is the first question's reason
    expect(report.filter((r) => (r as { type: string }).type === PI_HOST_ASK)).toHaveLength(1);
    const { ran, events, modelSaw } = await resume(now, messages, [{ answers: [{ askId: question!.ask.askId, status: "resolved" }] }], { started: [] });
    expect(ran).toEqual(["Eve"]);
    expect(events.flatMap((e) => (e.type === "tool.done" ? [[e.toolCallId, e.outcome]] : []))).toEqual([["Ann", "ok"], ["Bob", "denied"]]);
    expect(modelSaw).not.toContain("PLACEHOLDER");
  });

  it("of two calls at once, both are open while one still runs, also the one that is done", async () => {
    const messages = await sessionDuring("Ann", "Ann", "Bob");
    const pause = input.afterRestart([], messages);
    const keys = input.openAsks(pause).map(({ key }) => key);
    expect(input.openAsks(pause).map(({ ask, mayHaveRun }) => [ask.toolCallId, mayHaveRun])).toEqual([["Ann", true], ["Bob", true]]);
    const { ran, modelSaw, events } = await resume(pause, messages, [], { started: [keys[0]!], finished: [{ key: keys[1]!, outcome: saved }] });
    expect(ran).toEqual([]);
    expect(modelSaw).toContain(SAVED);
    // The session has no question, so nothing says that one was answered.
    expect(input.answers(pause, [], { started: keys }).report.map(({ type }) => type)).toEqual([PI_HOST_STARTED, PI_HOST_STARTED]);
    expect(events.flatMap((e) => (e.type === "tool.done" ? [[e.toolCallId, e.outcome, JSON.stringify(e.content).includes(RESULT_UNKNOWN)]] : []))).toEqual([["Ann", "error", true], ["Bob", "ok", false]]);
  });

  it("two calls of one reply have one id, one is done and failed: its result stays", () => {
    const reply = { ...calls("Ann", "Bob"), timestamp: 1 };
    const [ann, bob] = reply.content as AgentToolCall[];
    const messages = stored([{ ...reply, content: [ann!, { ...bob!, id: "Ann" }] }, { role: "toolResult", toolCallId: "Ann", toolName: "pay", content: text("no money"), isError: true, timestamp: 2 }]) as Agent["state"]["messages"];
    const pause = input.afterRestart([], messages);
    expect(pause.map(({ toolCall }) => toolCall.arguments)).toEqual([{ to: "Bob" }]);
    const { native } = input.answers(pause, [], { started: [input.openAsks(pause)[0]!.key] });
    expect(native.history(messages)).toEqual(messages);
  });

  it("a pause of an earlier reply is over, also when the newest reply uses its id again", async () => {
    const { saved: { pause, messages } } = await parked("Ann");
    const later = (to: string) => [...messages, { ...calls(to), timestamp: 9 }] as Agent["state"]["messages"];
    expect(input.afterRestart(pause, later("Ann")).map((p) => p.fromSession)).toEqual([true]);
    expect(input.afterRestart(pause, later("Bob")).map((p) => p.toolCall.id)).toEqual(["Bob"]);
    const untimed = stored(pause).map((p) => ({ ...p, assistantMessage: { ...p.assistantMessage, timestamp: undefined } })) as unknown as Parked[];
    expect(input.afterRestart(untimed, later("Bob")).map((p) => p.toolCall.id)).toEqual(["Bob"]);
    // The session doesn't hold the reply: an older session says nothing about the pause, a newer one has gone on.
    const without = (timestamp: number) => input.afterRestart(pause, [{ ...calls("Bob"), timestamp }]).map((p) => p.toolCall.id);
    expect(without(1)).toEqual(["Ann", "Bob"]);
    expect(without(Date.now() + 9)).toEqual(["Bob"]);
    expect(input.afterRestart(pause, [])).toEqual(pause);
  });

  it("what the session has gone on from is not open any more", async () => {
    const { saved: { pause, messages } } = await parked("Ann");
    const marked = input.answers(pause, [{ answers: [{ askId: pause[0]!.ask.askId, status: "resolved" }] }], { started: [] }).native.pause;
    const user = { role: "user" as const, content: text("and now?"), timestamp: 9 };
    const result = { ...messages.at(-1)!, content: text("paid Ann"), isError: false } as (typeof messages)[number];
    expect(input.afterRestart(marked, [...messages.slice(0, -1), result])).toEqual([]);
    // A question that the conversation went on without is over; a call that may have run is not.
    const later = [...messages, user, { ...fauxAssistantMessage("I see."), timestamp: Date.now() + 9 }] as typeof messages;
    expect(input.afterRestart(pause, later)).toEqual([]);
    expect(input.openAsks(input.afterRestart(marked, later)).map((o) => o.mayHaveRun)).toEqual([true]);
    // An error that settled the call is no placeholder.
    expect(input.afterRestart(marked, [...messages.slice(0, -1), { ...messages.at(-1)!, settles: true } as unknown as (typeof messages)[number]])).toEqual([]);
    // Pi runs nothing of a reply that failed.
    const cut = messages.slice(0, -1);
    expect(input.afterRestart([], [...cut.slice(0, -1), { ...cut.at(-1)!, stopReason: "aborted" } as (typeof messages)[number]])).toEqual([]);
    expect(input.afterRestart([], cut).map((p) => p.older)).toEqual([undefined]);
    expect(input.afterRestart([], [...cut, user]).map((p) => p.older)).toEqual([true]);
  });
});
