/**
 * Runs the examples of the Pi package's README, as printed, on the real `Agent`
 * with Pi's fake model. In the approval example the tool pays a person. Call ids can
 * repeat: providers can send that, and Pi passes it on.
 */
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { Agent, runToolCall, type AgentTool, type BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { NOT_ALL_SHOWN, openCalls, reduce, type AgEvent, type AgGiven } from "@silverprotocol/core";
import { PI_HOST_ASK, PI_HOST_CANCELLED, PI_HOST_CLIENT_CALL, PI_HOST_ERROR, PI_HOST_INPUT_REPORT, createPiInput, createPiNormalizer, type PiParkedCall } from "@silverprotocol/pi";
import { describe, expect, it } from "vitest";

const readme = readFileSync(new URL("../../pi/README.md", import.meta.url), "utf8");
/** The one code block that holds `marker`, without its imports and types. */
function example(marker: string): string {
  const found = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((code) => code.includes(marker));
  expect(found).toHaveLength(1);
  return stripTypeScriptTypes(found[0]!).replace(/^import .*$/gm, "");
}

type Reply = ReturnType<typeof fauxAssistantMessage>;
type Asked = Map<string, { resolve?: (yes: boolean) => void }>;
type Saved = { pause: PiParkedCall[]; given: AgGiven[] };
interface Printed { asked: Asked; track: (ev: AgEvent) => void; stopAll: () => void; answer: (one: AgGiven) => Promise<{ refused: string } | undefined>; saved: () => Saved; load: (saved: Saved) => void; askAgain: (key: string, save: (pause: readonly PiParkedCall[]) => Promise<void>) => Promise<void> }
const pay = (to: string, id = "c1") => fauxToolCall("pay", { to }, { id });
const reply = (...calls: ReturnType<typeof pay>[]): Reply => fauxAssistantMessage(calls, { stopReason: "toolUse" });
const calls = (...to: string[]): Reply => reply(...to.map((name) => pay(name)));

function app(replies: (Reply | (() => Reply))[], more: Partial<AgentTool> = {}, onClient = false) {
  const fake = fauxProvider({ api: "faux" });
  fake.setResponses(replies);
  const paid: string[] = [];
  const got: unknown[] = [];
  const tool: AgentTool = { name: "pay", label: "pay", description: "pay", parameters: { type: "object", properties: { to: { type: "string" } } }, ...more, execute: async (_id, args) => (got.push(args), paid.push((args as { to: string }).to), { content: [{ type: "text", text: "paid" }], details: {} }) };
  const agent = new Agent({ streamFn: (m, c, o) => fake.provider.streamSimple(m, c, o), initialState: { model: fake.getModel(), tools: [tool] } });
  const out: AgEvent[] = [];
  let runs = 0;
  let pi = createPiNormalizer({ invokeId: "none", threadId: "T" });
  const send = (events: AgEvent[]): void => { for (const ev of events) { track(ev); out.push(ev); } };
  const push = (e: unknown, signal?: AbortSignal): void => send(pi.push(e, signal));
  const startRun = (): void => void (pi = createPiNormalizer({ invokeId: `run${++runs}`, threadId: "T" }));
  const finishRun = (): void => send(pi.flush());
  const { asked, track, stopAll, answer, saved, load, askAgain } = new Function("agent", "push", "runToolCall", "PI_HOST_ASK", "PI_HOST_CANCELLED", "PI_HOST_CLIENT_CALL", "createPiInput", "startRun", "finishRun", `${example("const asked = new Map")}\n${onClient ? example("PI_HOST_CLIENT_CALL") : ""}\nreturn { asked, track, stopAll, answer, saved: () => ({ pause, given }), load: (s) => ({ pause, given } = s), askAgain: async (key, save) => {${example("input.askAgain(")}} };`)(agent, push, runToolCall, PI_HOST_ASK, PI_HOST_CANCELLED, PI_HOST_CLIENT_CALL, createPiInput, startRun, finishRun) as Printed;
  agent.subscribe(push);
  const run = async (input: Parameters<Agent["prompt"]>[0] & {}): Promise<void> => {
    startRun();
    await agent.prompt(input as never);
    finishRun();
  };
  const say = (askId: string, status = "resolved", more: object = {}): Promise<{ refused: string } | undefined> => answer({ answers: [{ askId, status, ...more }] });
  const asks = (): string[] => out.flatMap((e) => (e.type === "hitl.ask" ? [String(e["askId"])] : []));
  const message = (): unknown => out.flatMap((e) => (e.type === "hitl.ask" ? [e["message"]] : []))[0];
  return { agent, answer, waits: () => openCalls(reduce(out).result).map((one) => one.toolCallId), asked, stopAll, say, saved, load, askAgain, run, paid, got, message, asks, results: () => reduce(out).result.messages.flatMap((m) => m.content.flatMap((b) => (b.type === "tool-result" ? [`${b.toolCallId} ${b.outcome}`] : []))), ends: () => reduce(out).result.turns.map((t) => t.outcome?.type), aborts: () => out.flatMap((e) => (e.type === "turn.abort" ? [e.reason] : [])), stored: () => reduce(out).result.turns.flatMap((t) => (t.outcome?.type === "paused" ? t.outcome.asks : [])) };
}

describe("the approval example in the Pi README, when several calls wait", () => {
  const three = (): Reply => reply(pay("Ann", "a"), pay("Bob", "b"), pay("Cid", "c"));

  it("runs nothing before every question has its answer, and then each call once", async () => {
    const a = app([three(), fauxAssistantMessage("done")]);
    await a.run("go");
    const [ann, bob, cid] = a.asks() as [string, string, string];
    await a.say(cid);
    await a.say(bob, "declined");
    expect(a.paid).toEqual([]);
    await a.say(ann);
    for (const askId of a.asks()) await a.say(askId);
    expect(a.paid).toEqual(["Ann", "Cid"]);
    expect(a.results()).toEqual(["a ok", "b denied", "c ok"]);
    expect(a.ends()).toEqual(["paused", "success"]);
  });

  it("runs each call once, when every answer meets a new server that loads what is stored as JSON", async () => {
    const first = app([three()]);
    await first.run("go");
    let store = JSON.stringify({ messages: first.agent.state.messages, saved: first.saved() });
    const paid: string[][] = [];
    for (const answer of [1, 1, 0, 2, 0]) {
      const server = app([fauxAssistantMessage("done")]);
      const { messages, saved } = JSON.parse(store) as { messages: typeof server.agent.state.messages; saved: Saved };
      server.agent.state.messages = messages;
      server.load(saved);
      await server.say(first.asks()[answer]!);
      store = JSON.stringify({ messages: server.agent.state.messages, saved: server.saved() });
      paid.push(server.paid);
    }
    expect(paid).toEqual([[], [], [], ["Ann", "Bob", "Cid"], []]);
  });

  it("asks again after a restart, if the approved call had not started, and runs it once after the new yes", async () => {
    const first = app([calls("Ann")]);
    await first.run("go");
    const [old] = first.asks() as [string];
    // The server stops right after it had saved the yes.
    const converter = createPiInput();
    const marked = converter.answers(first.saved().pause, [{ answers: [{ askId: old, status: "resolved" }] }], { started: [] }).native.pause;
    const server = app([fauxAssistantMessage("done")]);
    server.agent.state.messages = JSON.parse(JSON.stringify(first.agent.state.messages)) as never;
    const pause = converter.afterRestart(JSON.parse(JSON.stringify(marked)) as PiParkedCall[], server.agent.state.messages);
    server.load({ pause, given: [] });
    let saves = 0;
    await server.askAgain(converter.openAsks(pause)[0]!.key, async () => void saves++);
    const [again] = server.asks() as [string];
    expect([saves, server.paid, server.ends(), again === old]).toEqual([1, [], ["paused"], false]);
    await server.say(old);
    expect(server.paid).toEqual([]);
    await server.say(again);
    await server.say(again);
    expect([server.paid, server.results(), server.ends()]).toEqual([["Ann"], ["c1 ok"], ["paused", "success"]]);
  });

  it("stops an approved call that runs, and asks the model nothing", async () => {
    let requests = 0;
    const a: ReturnType<typeof app> = app([reply(pay("Ann", "a"), pay("Bob", "b")), () => (requests++, fauxAssistantMessage("done"))]);
    const tool = a.agent.state.tools[0]!;
    const { execute } = tool;
    a.agent.state.tools = [{ ...tool, execute: async (...args) => (a.stopAll(), await execute(...args)) }];
    await a.run("go");
    for (const askId of a.asks()) await a.say(askId);
    expect(a.paid).toEqual(["Ann"]); // it had started; the second one hadn't
    expect(requests).toBe(0);
    expect(a.aborts()).toEqual(["cancelled"]); // not "stream-truncated", which clients show as broken off
  });

  it("keeps what a stopped call did: the model reads it when the person writes on, and the clients see it at once", async () => {
    let read: unknown;
    const a: ReturnType<typeof app> = app([reply(pay("Ann", "a"), pay("Bob", "b")), () => ((read = structuredClone(a.agent.state.messages)), fauxAssistantMessage("done"))]);
    const tool = a.agent.state.tools[0]!;
    const { execute } = tool;
    a.agent.state.tools = [{ ...tool, execute: async (...args) => (a.stopAll(), await execute(...args)) }];
    await a.run("go");
    for (const askId of a.asks()) await a.say(askId);
    expect(a.results()).toEqual(["a ok", "b error"]);
    await a.run("and now?");
    const results = (read as { role: string; toolCallId?: string; isError?: boolean }[]).filter((m) => m.role === "toolResult");
    expect(results.map((m) => [m.toolCallId, m.isError])).toEqual([["a", false], ["b", true]]);
    expect(JSON.stringify(read)).not.toContain("Waiting for approval"); // or the model could ask for Ann's again
    expect(a.results()).toEqual(["a ok", "b error"]);
    expect(a.paid).toEqual(["Ann"]);
  });
});

describe("the example for a tool that the client runs in the Pi README", () => {
  const pick = (id: string) => fauxToolCall("pick_file", { to: "file" }, { id });
  const content = [{ type: "text" as const, text: "picked" }];
  const both = () => app([reply(pick("f"), pay("Ann", "a")), fauxAssistantMessage("done")], {}, true);

  it("the client's call waits beside a question, and the run goes on once both are settled", async () => {
    const a = both();
    a.agent.state.tools = [...a.agent.state.tools, { ...a.agent.state.tools[0]!, name: "pick_file" }];
    await a.run("go");
    expect([a.asks().length, a.waits(), a.ends()]).toEqual([1, ["f"], ["paused"]]);
    expect(await a.say(a.asks()[0]!)).toBeUndefined();
    expect([a.paid, a.ends()]).toEqual([[], ["paused"]]);
    expect(await a.answer({ results: [{ toolCallId: "a", content }] })).toEqual({ refused: "not-open" }); // the person decides on that one
    expect(await a.answer({ results: [{ toolCallId: "f", content }] })).toBeUndefined();
    expect([a.paid, a.results(), a.waits(), a.ends()]).toEqual([["Ann"], ["f ok", "a ok"], [], ["paused", "success"]]);
    expect(JSON.stringify(a.agent.state.messages)).toContain("picked");
    expect(JSON.stringify(a.agent.state.messages)).not.toContain("The client runs this tool");
  });

  it("the same on a new server that loads what is stored as JSON; a yes for the call runs nothing", async () => {
    const [first, second] = [both(), app([fauxAssistantMessage("done")], {}, true)];
    first.agent.state.tools = [...first.agent.state.tools, { ...first.agent.state.tools[0]!, name: "pick_file" }];
    await first.run("go");
    const { pause, given } = JSON.parse(JSON.stringify(first.saved())) as Saved;
    second.load({ pause, given });
    second.agent.state.messages = JSON.parse(JSON.stringify(first.agent.state.messages)) as Agent["state"]["messages"];
    expect(await second.say(pause[0]!.ask.askId)).toMatchObject({ refused: expect.any(String) });
    await second.say(first.asks()[0]!, "declined");
    await second.answer({ results: [{ toolCallId: "f", content: [], outcome: "denied" }] });
    expect([second.paid, second.results()]).toEqual([[], ["f denied", "a denied"]]);
  });
});

describe("the approval example in the Pi README, when a call id repeats", () => {
  it("runs neither call, when one reply has both", async () => {
    const a = app([calls("Ann", "Bob"), fauxAssistantMessage("done")]);
    await a.run("go");
    for (const askId of a.asks()) await a.say(askId);
    expect(a.paid).toEqual([]);
    expect(new Set(a.asks()).size).toBe(2);
    expect(a.results()).toEqual(["c1 denied", "c1~2 denied"]);
  });

  it("runs nothing for an old answer, when the resumed run or a later one has the second", async () => {
    const a = app([calls("Ann"), calls("Bob"), calls("Cid"), fauxAssistantMessage("done")]);
    await a.run("go");
    const [first] = a.asks() as [string];
    await a.say(first);
    await a.say(first);
    await a.run("again");
    await a.say(first);
    expect(a.paid).toEqual(["Ann"]);
    expect(new Set(a.asks()).size).toBe(3);
  });

  it("runs nothing for a repeated answer, when the hook waits and the next step has the second", async () => {
    const a = app([calls("Ann"), calls("Bob"), fauxAssistantMessage("done")]);
    const hook = a.agent.beforeToolCall!;
    // The README's other way: wait in the hook, with the promise kept by askId.
    a.agent.beforeToolCall = async (context: BeforeToolCallContext) => {
      await hook(context);
      const waiting = a.asked.get(a.asks().at(-1)!)!;
      return (await new Promise<boolean>((resolve) => { waiting.resolve = resolve; })) ? undefined : { block: true };
    };
    const answer = (askId: string, yes: boolean): void => { const waiting = a.asked.get(askId); a.asked.delete(askId); waiting?.resolve?.(yes); };
    const asked = (n: number) => expect.poll(() => a.asks().length).toBe(n);
    const running = a.run("go");
    await asked(1);
    answer(a.asks()[0]!, true);
    await asked(2);
    answer(a.asks()[0]!, true);
    const left = a.asked.size;
    for (const askId of a.asked.keys()) answer(askId, false);
    await running;
    expect(a.paid).toEqual(["Ann"]);
    expect(left).toBe(1);
  });
});

describe("the approval example in the Pi README, when an ask is over", () => {
  // One reply has a good call and one with invalid arguments, which has its result at once.
  const mixed = (): Reply => fauxAssistantMessage([pay("Ann"), fauxToolCall("pay", { to: { not: "a name" } }, { id: "c2" })], { stopReason: "toolUse" });

  it("keeps the question, when another call of the step has its result, and runs the call once", async () => {
    const a = app([mixed(), calls("Ann")]);
    await a.run("go");
    const [first] = a.asks();
    expect(a.stored().map((ask) => ask.askId)).toEqual([first]); // kept, though the other call of the step had its result
    expect(a.paid).toEqual([]);
    await a.say(first!);
    expect(a.paid).toEqual(["Ann"]);
  });

  it("runs nothing for a yes that comes while the run goes on", async () => {
    const a = app([reply(pay("Ann", "a"), pay("Bob", "b")), fauxAssistantMessage("done")]);
    const early: unknown[] = [];
    const hook = a.agent.beforeToolCall!;
    a.agent.beforeToolCall = async (context: BeforeToolCallContext) => (a.asks().length === 1 && early.push(await a.say(a.asks()[0]!)), await hook(context));
    await a.run("go");
    expect([early, a.paid]).toEqual([[{ refused: "not-now" }], []]); // and it can be sent again
    for (const askId of a.asks()) expect(await a.say(askId)).toBeUndefined();
    expect(a.paid).toEqual(["Ann", "Bob"]);
    expect(await a.say(a.asks()[0]!)).toEqual({ refused: "not-open" });
  });

  it("names the member of a yes that doesn't fit, and the question stays open", async () => {
    const a = app([calls("Ann"), fauxAssistantMessage("done")]);
    await a.run("go");
    const [askId] = a.asks();
    for (const reply of ["words", { to: "Bob" }]) expect(await a.say(askId!, "resolved", { reply })).toEqual({ refused: "malformed", path: ["answers", 0, "reply"] });
    expect(await a.say("another", "resolved", { reply: "words" })).toEqual({ refused: "not-open" });
    expect(a.paid).toEqual([]);
    expect(await a.say(askId!)).toBeUndefined();
    expect(a.paid).toEqual(["Ann"]);
  });

  it("runs the call once, when the person writes something else and the model asks again", async () => {
    const a = app([calls("Ann"), calls("Ann")]);
    await a.run("go");
    await a.run("well?");
    for (const askId of a.asks()) await a.say(askId);
    expect(a.asks()).toHaveLength(2);
    expect(a.paid).toEqual(["Ann"]);
  });

  it("runs nothing for a yes after a stop, during the run or after it", async () => {
    const a = app([calls("Ann")]);
    await a.run("go");
    a.stopAll();
    await a.say(a.asks()[0]!);
    expect(a.paid).toEqual([]);
    const b = app([reply(pay("Ann", "a"), pay("Bob", "b"))]);
    const hook = b.agent.beforeToolCall!;
    b.agent.beforeToolCall = async (context: BeforeToolCallContext) => (b.asks().length === 1 && b.stopAll(), await hook(context));
    await b.run("go");
    for (const askId of b.asks()) await b.say(askId);
    expect(b.paid).toEqual([]);
    expect(b.stored()).toEqual([]);
  });

  it("runs nothing for a yes after the run failed, though it had stopped for the answer", async () => {
    const a = app([calls("Ann")]);
    a.agent.finishTurn = () => { throw new Error("later"); };
    await a.run("go");
    expect(a.ends()).toEqual(["paused", "error"]);
    await a.say(a.asks()[0]!);
    expect(a.paid).toEqual([]);
  });
});

describe("the approval example in the Pi README, when the tool gets other arguments than the model wrote", () => {
  // The tool takes its input under another name, and the model wrote the number as text.
  const written = { name: "Ann", amount: "5" };
  const tool: Partial<AgentTool> = {
    parameters: { type: "object", properties: { to: { type: "string" }, amount: { type: "number" } } },
    prepareArguments: (args) => { const { name, ...rest } = args as { name: string }; return { to: name, ...rest }; },
  };
  const asText = (): Reply => fauxAssistantMessage([fauxToolCall("pay", written, { id: "c1" })], { stopReason: "toolUse" });
  // The card has the model's own arguments, so the question says that there are others.
  const shown = `Run pay with {"to":"Ann","amount":5}?\n${NOT_ALL_SHOWN}`;

  it("shows the person what a parked call gives the tool", async () => {
    const a = app([asText(), fauxAssistantMessage("done")], tool);
    await a.run("go");
    expect(a.message()).toBe(shown);
    expect(a.saved().pause.map((call) => call.toolCall.arguments)).toEqual([written]);
    await a.say(a.asks()[0]!);
    expect(a.got).toEqual([{ to: "Ann", amount: 5 }]);
  });

  it("runs nothing but what the person approved", async () => {
    const refused = "This call was not run: its arguments are not the ones that were approved.";
    // The tool's preparation gives something else the second time.
    let times = 0;
    const other = app([asText(), fauxAssistantMessage("done")], { ...tool, prepareArguments: (args) => ({ ...(tool.prepareArguments!(args) as object), ...(++times > 1 ? { amount: 100 } : {}) }) });
    await other.run("go");
    await other.say(other.asks()[0]!);
    // The hook changes the arguments before it asks, and the call is saved as Pi gave it.
    const lost = app([asText(), fauxAssistantMessage("done")], tool);
    const hook = lost.agent.beforeToolCall!;
    lost.agent.beforeToolCall = async (context: BeforeToolCallContext, signal) => {
      (context.args as { amount: number }).amount = 100;
      return hook(context, signal);
    };
    await lost.run("go");
    expect(lost.message()).toContain('"amount":100');
    await lost.say(lost.asks()[0]!);
    for (const a of [other, lost]) {
      expect([a.got, a.results(), a.ends()]).toEqual([[], ["c1 error"], ["paused", "success"]]);
      expect(JSON.stringify(a.agent.state.messages)).toContain(refused);
    }
  });

  it("runs the hook's own arguments, with its changes, when the hook does not park", async () => {
    for (const to of ["Ann", "Eve"]) {
      const a = app([asText(), fauxAssistantMessage("done")], tool);
      const hook = a.agent.beforeToolCall!;
      a.agent.beforeToolCall = async (context: BeforeToolCallContext) => {
        await hook(context);
        (context.args as { to: string }).to = to;
        return undefined;
      };
      await a.run("go");
      expect(a.message()).toBe(shown);
      expect(a.got).toEqual([{ to, amount: 5 }]);
    }
  });
});

describe("the example for a tool call inside a tool in the Pi README", () => {
  const inner = async (yes: boolean) => {
    const fake = fauxProvider({ api: "faux" });
    fake.setResponses([fauxAssistantMessage([fauxToolCall("script", {}, { id: "c1" })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    const paid: string[] = [];
    const asked: string[] = [];
    const parameters = { type: "object", properties: {} };
    const payTool: AgentTool = { name: "pay", label: "pay", description: "pay", parameters, execute: async () => (paid.push("Bob"), { content: [], details: {} }) };
    const passOn = new Function("agent", "runToolCall", "call", "tools", "signal", `return (async () => {\n${example("beforeToolCall: agent.beforeToolCall,")}\n})();`);
    const script: AgentTool = { name: "script", label: "script", description: "script", parameters, execute: async (_id, _args, signal) => (await passOn(agent, runToolCall, pay("Bob"), [payTool], signal), { content: [], details: {} }) };
    const agent: Agent = new Agent({ streamFn: (m, c, o) => fake.provider.streamSimple(m, c, o), initialState: { model: fake.getModel(), tools: [script] } });
    agent.beforeToolCall = async ({ toolCall, assistantMessage }) => {
      asked.push(`${toolCall.name} in ${assistantMessage.role}`);
      return toolCall.name === "script" || yes ? undefined : { block: true };
    };
    await agent.prompt("go");
    return { paid, asked };
  };

  it("lets the hook allow or stop it", async () => {
    expect(await inner(true)).toEqual({ paid: ["Bob"], asked: ["script in assistant", "pay in assistant"] });
    expect(await inner(false)).toEqual({ paid: [], asked: ["script in assistant", "pay in assistant"] });
  });
});

describe("the example for messages into a run in the Pi README", () => {
  type Steered = { interject: (inputId: string, messages: object[]) => void; reportRead: (turnId: string, nextReport: (id: string) => number) => void };
  const said = (...words: string[]) => words.map((text, i) => ({ id: `u${i}`, threadId: "T", role: "user", content: [{ type: "text", text }] }));

  /** `during`: what happens while the tool runs. */
  async function steered(replies: Reply[], during: (one: Steered) => void, finishTurn?: Agent["finishTurn"]) {
    const { agent } = app(replies);
    [agent.beforeToolCall, agent.finishTurn] = [undefined, finishTurn]; // not those of the approval example
    let pi = createPiNormalizer({ invokeId: "s1", threadId: "T" });
    const out: AgEvent[] = [];
    const push = (e: unknown, signal?: AbortSignal): void => void out.push(...pi.push(e, signal));
    const one = new Function("agent", "push", "createPiInput", "PI_HOST_INPUT_REPORT", `${example("function interject(")}\nreturn { interject, reportRead };`)(agent, push, createPiInput, PI_HOST_INPUT_REPORT) as Steered;
    agent.subscribe(push);
    agent.state.tools = [{ ...agent.state.tools[0]!, execute: async () => (during(one), { content: [], details: {} }) }];
    const numbers = new Map<string, number>();
    const run = async (again = false): Promise<string> => {
      if (again) pi = createPiNormalizer({ invokeId: "s2", threadId: "T" });
      await (again ? agent.prompt("next") : agent.prompt("go"));
      out.push(...pi.flush());
      const turnId = out.flatMap((e) => (e.type === "turn.start" ? [e.turnId] : [])).at(-1)!;
      one.reportRead(turnId, (id) => (numbers.set(id, (numbers.get(id) ?? 0) + 1), numbers.get(id)!));
      return turnId;
    };
    const marks = () => out.filter((e) => e.type === "ext.silverprotocol.frame").length;
    const reports = () => out.flatMap((e) => (e.type === "input.update" ? [e.inputs] : []));
    return { out, run, marks, reports };
  }

  it("each message has its mark, and an input is reported as read once the model has all of it", async () => {
    const { out, run, marks, reports } = await steered([calls("Ann"), fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")], (one) => {
      one.interject("in-1", said("WORDS a", "WORDS b"));
      one.interject("in-2", said("WORDS c"));
    });
    const turnId = await run();
    expect(marks()).toBe(3);
    expect(reports()).toEqual([["in-1", "in-2"].map((inputId) => ({ inputId, reportNumber: 1, turnIds: [turnId], read: true }))]);
    expect(JSON.stringify(out)).not.toContain("WORDS");
    expect(reduce(out).result.inputs).toMatchObject([{ inputId: "in-1", read: true }, { inputId: "in-2", read: true }]);
  });

  it("one that the run didn't take isn't reported, and the next run that takes it does", async () => {
    const { run, marks, reports } = await steered([calls("Ann"), fauxAssistantMessage("one"), fauxAssistantMessage("two")], (one) => one.interject("in-1", said("WORDS a")), ({ toolResults }) => (toolResults.length > 0 ? { action: "end" } : undefined));
    await run();
    expect([marks(), reports()]).toEqual([0, []]);
    const turnId = await run(true); // Pi puts it with the prompt, so it has no mark
    expect(marks()).toBe(0);
    expect(reports()).toEqual([[{ inputId: "in-1", reportNumber: 1, turnIds: [turnId], read: true }]]);
  });
});

describe("the example for a link in a tool's result in the Pi README", () => {
  it("the model gets the text alone, and clients get the link", async () => {
    const saw: string[] = [];
    const run = async (withExample: boolean) => {
      const seen = (reply: Reply) => ((context: { messages: unknown }) => (saw.push(JSON.stringify(context.messages)), reply)) as unknown as () => Reply;
      const { agent } = app([seen(calls("Ann")), seen(fauxAssistantMessage("fine"))]);
      const parts = [{ type: "resource_link", uri: "https://example.com/a.pdf", name: "a" }, { type: "text", text: "It is in a.pdf." }];
      [agent.beforeToolCall, agent.finishTurn] = [undefined, undefined]; // not those of the approval example
      agent.state.tools = [{ ...agent.state.tools[0]!, execute: async () => ({ content: parts as never, details: {} }) }];
      if (withExample) new Function("agent", example("agent.transformContext = "))(agent);
      const pi = createPiNormalizer({ invokeId: "i" });
      const out: AgEvent[] = [];
      agent.subscribe((e, signal) => void out.push(...pi.push(e, signal)));
      await agent.prompt("go");
      out.push(...pi.flush());
      return reduce(out).result;
    };
    const { messages, turns } = await run(true);
    expect(saw).toHaveLength(2);
    expect(saw[1]).toContain("It is in a.pdf.");
    expect(saw[1]).not.toContain("resource_link");
    expect(JSON.stringify(messages)).toContain('"type":"resource-link","uri":"https://example.com/a.pdf"');
    expect(turns[0]!.outcome).toEqual({ type: "success" });
    // The control: without it, the part is in the request.
    await run(false);
    expect(saw[3]).toContain("resource_link");
  });
});

describe("the step limit example in the Pi README", () => {
  const limited = async (toolSteps: number) => {
    const fake = fauxProvider({ api: "faux" });
    let requests = 0;
    fake.setResponses(Array.from({ length: toolSteps + 1 }, (_, i) => () => (requests++, i < toolSteps ? calls("Ann") : fauxAssistantMessage("done"))));
    const tool: AgentTool = { name: "pay", label: "pay", description: "pay", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) };
    const agent = new Agent({ streamFn: (m, c, o) => fake.provider.streamSimple(m, c, o), initialState: { model: fake.getModel(), tools: [tool] } });
    const pi = createPiNormalizer({ invokeId: "i", threadId: "T" });
    const out: AgEvent[] = [];
    const push = (e: unknown): void => void out.push(...pi.push(e));
    const stopped = new Function("agent", "push", "PI_HOST_ERROR", `${example("agent.finishTurn = ({ toolResults }) => {\n  if (toolResults.length === 0")}\nreturn () => stopped;`)(agent, push, PI_HOST_ERROR) as () => boolean;
    agent.subscribe((e) => { if (!stopped()) push(e); });
    await agent.prompt("go");
    out.push(...pi.flush());
    const { result, needsResync } = reduce(out);
    expect(needsResync).toBe(false);
    return { requests, ends: result.turns.map((t) => t.outcome) };
  };

  it("closes the run once, with the reason", async () => {
    expect(await limited(25)).toEqual({ requests: 20, ends: [{ type: "error", code: "step_limit", message: "Step limit reached" }] });
  });

  it("says nothing when the model finishes in time", async () => {
    expect(await limited(19)).toEqual({ requests: 20, ends: [{ type: "success" }] });
  });
});

describe("the README's way back to Pi for the thinking of a model behind OpenAI's Responses API", () => {
  const { thinkingSignature } = new Function(`${example("function thinkingSignature(")}\nreturn { thinkingSignature };`)() as { thinkingSignature: (block: unknown) => string | undefined };
  const item = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "I add." }], encrypted_content: "sealed" };
  const back = (signature: string, thinking = "I add.", api = "openai-responses"): string | undefined => {
    const n = createPiNormalizer({ invokeId: "i" });
    const message = { ...fauxAssistantMessage([{ type: "thinking", thinking, thinkingSignature: signature }]), api };
    const events = [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_end", message }, { type: "agent_end", messages: [message] }].flatMap((e) => n.push(e)).concat(n.flush());
    return thinkingSignature(JSON.parse(JSON.stringify(reduce(events).result.messages[0]!.content[0]))); // as stored
  };
  it("makes the item again from its parts, and takes a whole one as it is", () => {
    expect(JSON.parse(back(JSON.stringify(item))!)).toEqual(item);
    const whole = JSON.stringify({ ...item, encrypted_content: null });
    expect(back(whole)).toBe(whole);
    expect(thinkingSignature({ type: "reasoning", text: "I add.", providerMetadata: { thinkingSignature: JSON.stringify(item) }, opaque: { kind: "encrypted", value: "sealed" } })).toBe(JSON.stringify(item)); // of an earlier version
  });
  it("gives another provider's signature as it is", () => {
    expect(back("SIG", "hm", "anthropic-messages")).toBe("SIG");
  });
});
