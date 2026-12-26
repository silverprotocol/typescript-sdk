/**
 * Runs the examples of the Pi package's README, as printed, on the real `Agent`
 * with Pi's fake model. In the approval example the tool pays a person. Both calls
 * have the same call id, which providers can send and Pi passes on, and only the
 * first gets a yes.
 */
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { Agent, runToolCall, type AgentTool, type BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { reduce, type AgEvent } from "@silverprotocol/core";
import { PI_HOST_ASK, PI_HOST_ERROR, createPiNormalizer } from "@silverprotocol/pi";
import { describe, expect, it } from "vitest";

const readme = readFileSync(new URL("../../pi/README.md", import.meta.url), "utf8");
/** The one code block that holds `marker`, without its imports and types. */
function example(marker: string): string {
  const found = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((code) => code.includes(marker));
  expect(found).toHaveLength(1);
  return stripTypeScriptTypes(found[0]!).replace(/^import .*$/gm, "");
}

type Reply = ReturnType<typeof fauxAssistantMessage>;
type Open = Map<string, { toolCall: { arguments: unknown }; resolve?: (yes: boolean) => void }>;
const pay = (to: string) => fauxToolCall("pay", { to }, { id: "c1" });
const calls = (...to: string[]): Reply => fauxAssistantMessage(to.map(pay), { stopReason: "toolUse" });

function app(replies: (Reply | (() => Reply))[], more: Partial<AgentTool> = {}) {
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
  const push = (e: unknown): void => send(pi.push(e));
  const { asked, open, track, stopAll, approve } = new Function("agent", "push", "runToolCall", "PI_HOST_ASK", `${example("agent.beforeToolCall = ")}\nreturn { asked, open, track, stopAll, approve };`)(agent, push, runToolCall, PI_HOST_ASK) as { asked: Open; open: Open; track: (ev: AgEvent) => void; stopAll: () => void; approve: (askId: string) => ReturnType<typeof runToolCall> | Promise<undefined> };
  agent.subscribe(push);
  const run = async (input: Parameters<Agent["prompt"]>[0] & {}): Promise<void> => {
    pi = createPiNormalizer({ invokeId: `run${++runs}`, threadId: "T" });
    await agent.prompt(input as never);
    send(pi.flush());
  };
  const asks = (): string[] => out.flatMap((e) => (e.type === "hitl.ask" ? [String(e["askId"])] : []));
  const message = (): unknown => out.flatMap((e) => (e.type === "hitl.ask" ? [e["message"]] : []))[0];
  return { agent, asked, open, stopAll, approve, run, paid, got, message, asks, ends: () => reduce(out).result.turns.map((t) => t.outcome?.type), stored: () => reduce(out).result.turns.flatMap((t) => (t.outcome?.type === "paused" ? t.outcome.asks : [])) };
}

describe("the approval example in the Pi README, when a call id repeats", () => {
  it("runs the approved call only, when one reply has both", async () => {
    const a = app([calls("Ann", "Bob"), fauxAssistantMessage("done")]);
    await a.run("go");
    await a.approve(a.asks()[0]!);
    await a.approve(a.asks()[0]!);
    expect(a.paid).toEqual(["Ann"]);
    expect(new Set(a.asks()).size).toBe(2);
    expect(a.stored().map((ask) => ask.askId)).toEqual(a.asks());
  });

  it("runs each call once, when some are answered and the rest is stored as JSON and loaded again", async () => {
    const first = app([calls("Ann", "Bob", "Cid")]);
    await first.run("go");
    let store = JSON.stringify({ messages: first.agent.state.messages, open: [...first.open] });
    const paid: string[] = [];
    // Each answer meets a new server, which saves what it loaded before anything runs.
    for (const [answer, runs] of [[1, "Bob"], [1, undefined], [0, "Ann"], [2, "Cid"], [0, undefined]] as const) {
      const askId = first.asks()[answer]!;
      const server = app([]);
      const { messages, open } = JSON.parse(store) as { messages: typeof server.agent.state.messages; open: [string, never][] };
      server.agent.state.messages = messages;
      for (const [id, call] of open) server.open.set(id, call);
      store = JSON.stringify({ messages, open: open.filter(([id]) => id !== askId) });
      await server.approve(askId);
      expect(server.paid).toEqual(runs === undefined ? [] : [runs]);
      paid.push(...server.paid);
    }
    expect(paid).toEqual(["Bob", "Ann", "Cid"]);
    expect(JSON.parse(store)).toMatchObject({ open: [] });
  });

  it("runs nothing for an old answer, when a later run has the second", async () => {
    const a = app([calls("Ann"), fauxAssistantMessage("ok"), calls("Bob"), fauxAssistantMessage("done")]);
    await a.run("go");
    const [first] = a.asks();
    const { result, isError } = (await a.approve(first!))!;
    a.agent.state.messages = a.agent.state.messages.slice(0, -1);
    await a.run([{ role: "toolResult", toolCallId: "c1", toolName: "pay", content: result.content, isError, timestamp: 1 }] as never);
    await a.run("again");
    const again = await a.approve(first!);
    expect(a.paid).toEqual(["Ann"]);
    expect(again).toBeUndefined();
    expect(new Set(a.asks()).size).toBe(2);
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
  // One reply has a good call and one with invalid arguments. Pi goes on, and the model asks for the good one again.
  const mixed = (): Reply => fauxAssistantMessage([pay("Ann"), fauxToolCall("pay", { to: { not: "a name" } }, { id: "c2" })], { stopReason: "toolUse" });

  it("runs the call once, when the run went on and the person says yes to both asks", async () => {
    const a = app([mixed(), calls("Ann")]);
    await a.run("go");
    const [first, second] = a.asks();
    expect(a.stored().map((ask) => ask.askId)).toEqual([second]);
    await a.approve(first!);
    expect(a.paid).toEqual([]);
    await a.approve(second!);
    expect(a.paid).toEqual(["Ann"]);
  });

  it("runs nothing for a yes that comes while the run goes on", async () => {
    const early: Promise<unknown>[] = [];
    const a: ReturnType<typeof app> = app([mixed(), () => (early.push(Promise.resolve(a.approve(a.asks()[0]!))), calls("Ann"))]);
    await a.run("go");
    expect(await Promise.all(early)).toEqual([undefined]);
    await a.approve(a.asks()[1]!);
    expect(a.paid).toEqual(["Ann"]);
  });

  it("runs the call once, when the person writes something else and the model asks again", async () => {
    const a = app([calls("Ann"), calls("Ann")]);
    await a.run("go");
    await a.run("well?");
    for (const askId of a.asks()) await a.approve(askId);
    expect(a.asks()).toHaveLength(2);
    expect(a.paid).toEqual(["Ann"]);
  });

  it("runs nothing for a yes after a stop, during the run or after it", async () => {
    const a = app([calls("Ann")]);
    await a.run("go");
    a.stopAll();
    await a.approve(a.asks()[0]!);
    expect(a.paid).toEqual([]);
    const b: ReturnType<typeof app> = app([mixed(), () => (b.stopAll(), calls("Ann"))]);
    await b.run("go");
    for (const askId of b.asks()) await b.approve(askId);
    expect(b.paid).toEqual([]);
    expect(b.stored()).toEqual([]);
  });

  it("runs nothing for a yes after the run failed, though it had stopped for the answer", async () => {
    const a = app([calls("Ann")]);
    a.agent.finishTurn = () => { throw new Error("later"); };
    await a.run("go");
    expect(a.ends()).toEqual(["paused", "error"]);
    await a.approve(a.asks()[0]!);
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
  const reply = (): Reply => fauxAssistantMessage([fauxToolCall("pay", written, { id: "c1" })], { stopReason: "toolUse" });
  const shown = 'Run pay with {"to":"Ann","amount":5}?';

  it("shows the person what a parked call gives the tool", async () => {
    const a = app([reply()], tool);
    await a.run("go");
    expect(a.message()).toBe(shown);
    expect([...a.open.values()].map((call) => call.toolCall.arguments)).toEqual([written]);
    await a.approve(a.asks()[0]!);
    expect(a.got).toEqual([{ to: "Ann", amount: 5 }]);
  });

  it("runs the hook's own arguments, with its changes, when the hook does not park", async () => {
    for (const to of ["Ann", "Eve"]) {
      const a = app([reply(), fauxAssistantMessage("done")], tool);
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
    expect(await limited(25)).toEqual({ requests: 20, ends: [{ type: "error", code: "max_turns", message: "Step limit reached" }] });
  });

  it("says nothing when the model finishes in time", async () => {
    expect(await limited(19)).toEqual({ requests: 20, ends: [{ type: "success" }] });
  });
});
