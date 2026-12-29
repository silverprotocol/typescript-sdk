/**
 * The plugin on ADK's Interactions route with streaming, where ADK can give one call of the model more than once.
 * ADK's own Gemini class and runner; what the service sends is scripted: no key, no network.
 */
import * as adk from "@google/adk";
import type { AgEvent, AgGiven, AgPausedAsk } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkInput, createAdkNormalizer } from "./index.js";
import { createAdkPlugin } from "./plugin.js";

/** The id of ADK's own request behind a question, under which ADK takes the answer. */
const requestOf = (ask: AgPausedAsk | undefined): string => String(ask?.metadata?.["requestCallId"] ?? ask?.toolCallId ?? "");

adk.setLogLevel(adk.LogLevel.ERROR);
type Args = { readonly [k: string]: unknown };
type Call = { id: string; args: Args };

/** One answer of the model: its calls, or a text. */
function* answer(n: number, calls: readonly Call[]): Generator<object> {
  const id = `interaction-${n}`;
  yield { event_type: "interaction.created", interaction: { id, status: "in_progress" } };
  for (const [index, call] of calls.entries()) {
    yield { event_type: "step.start", index, step: { type: "function_call", id: call.id, name: "pay" } };
    yield { event_type: "step.delta", index, delta: { type: "arguments_delta", arguments: JSON.stringify(call.args) } };
    yield { event_type: "step.stop", index };
  }
  if (calls.length === 0) yield { event_type: "step.delta", index: 0, delta: { type: "text", text: "Done." } };
  yield { event_type: "interaction.completed", interaction: { id, status: calls.length > 0 ? "requires_action" : "completed" } };
}

async function app(answers: readonly (readonly Call[])[], { plugin = true, confirm = false, fails = false, reply }: { reply?: Args; plugin?: boolean; confirm?: boolean | "by the tool"; fails?: boolean } = {}) {
  const ran: Args[] = [];
  let asked = 0;
  class Scripted extends adk.Gemini {
    constructor() {
      super({ model: "gemini-scripted", apiKey: "stub-not-a-key", useInteractionsApi: true });
      const create = async () => {
        const n = ++asked;
        return (async function* () {
          yield* answer(n, answers[n - 1] ?? []);
        })();
      };
      Object.defineProperty(this, "_apiClient", { value: { interactions: { create } } });
    }
  }
  const tool = new adk.FunctionTool({
    name: "pay",
    description: "pay",
    ...(confirm === true ? { requireConfirmation: true } : {}),
    execute: (args: unknown, context?: adk.Context) => {
      if (confirm === "by the tool" && context?.toolConfirmation === undefined) {
        context?.requestConfirmation({ hint: "Pay?" });
        return { waits: true };
      }
      ran.push(args as Args);
      if (fails) throw new Error("The bank is closed.");
      return { receipt: ran.length };
    },
  });
  const ours = createAdkPlugin({ secret: "0123456789abcdef0123456789abcdef" });
  const runner = new adk.InMemoryRunner({ appName: "app", agent: new adk.LlmAgent({ name: "writer", model: new Scripted(), tools: [tool] }), plugins: plugin ? [ours] : [] });
  const { id: sessionId } = await runner.sessionService.createSession({ appName: "app", userId: "u" });
  const session = async () => {
    const found = await runner.sessionService.getSession({ appName: "app", userId: "u", sessionId });
    if (found === undefined) throw new Error("no session");
    return found;
  };
  const run = async (newMessage: Parameters<typeof runner.runAsync>[0]["newMessage"]): Promise<AgEvent[]> => {
    const n = createAdkNormalizer({ hostCompletion: true });
    const events: AgEvent[] = [];
    for await (const native of runner.runAsync({ userId: "u", sessionId, newMessage, runConfig: { streamingMode: adk.StreamingMode.SSE } })) events.push(...n.push(native));
    return [...events, ...n.push({ type: "__host_complete__" }), ...n.flush()];
  };
  const input = createAdkInput({ plugin: ours, editFits: () => true });
  return {
    ran, session, run, input,
    go: () => run({ role: "user", parts: [{ text: "Go." }] }),
    /** Each question for the one call, answered in its turn. */
    say: async (...statuses: ("resolved" | "declined")[]) => {
      const open = input.openAsks(await session());
      const given = open.map(({ ask }, i): AgGiven => ({ answers: [{ askId: ask.askId, status: statuses[i] ?? statuses[0], ...(reply !== undefined ? { reply } : {}) }] }) as AgGiven);
      await run(input.answers(await session(), given, { started: [] }).native.run.newMessage);
      return open.length;
    },
    results: async () => (await session()).events.flatMap((e) => (e.content?.parts ?? []).flatMap(({ functionResponse: r }) => (r?.name === "pay" ? [r.response] : []))),
  };
}
const pay = (id: string, amount = 5): Call => ({ id, args: { amount } });

describe("the plugin, when ADK gives one call more than once", () => {
  it("ADK does it, without the plugin (when this fails, ADK is repaired and the guard can go)", async () => {
    const a = await app([[pay("c1")]], { plugin: false });
    await a.go();
    expect(a.ran.length).toBeGreaterThan(1);
  });

  it("the call runs once, and each repeat has its result", async () => {
    const a = await app([[pay("c1")]]);
    const events = await a.go();
    expect(a.ran).toEqual([{ amount: 5 }]);
    for (const result of await a.results()) expect(result).toEqual({ receipt: 1 });
    expect(events.filter((e) => e.type === "tool.done")).toHaveLength(1);
  });

  it("a call that failed does not run again either", async () => {
    const a = await app([[pay("c1")]], { fails: true });
    await a.go();
    expect(a.ran).toHaveLength(1);
  });

  it("a new call runs: with the same id and arguments in the model's next answer, and beside another one", async () => {
    const same = await app([[pay("c1")], [pay("c1")], [pay("c1", 6)]]);
    await same.go();
    expect(same.ran).toEqual([{ amount: 5 }, { amount: 5 }, { amount: 6 }]);
    const two = await app([[pay("c1"), pay("c2")]]);
    await two.go();
    expect(two.ran).toHaveLength(2);
    await two.go(); // the next run
    expect(two.ran).toHaveLength(2);
  });

  it("the same id in one answer with other arguments is another call", async () => {
    const a = await app([[pay("c1", 5), pay("c1", 6)]]);
    await a.go();
    expect(a.ran).toEqual(expect.arrayContaining([{ amount: 5 }, { amount: 6 }]));
  });

  describe("with an approval", () => {
    it("the call runs after the yes, once, however often it was asked for", async () => {
      const a = await app([[pay("c1")]], { confirm: true });
      await a.go();
      expect(a.ran).toEqual([]);
      expect(await a.say("resolved")).toBeGreaterThan(1);
      expect(a.ran).toEqual([{ amount: 5 }]);
      expect(a.input.openAsks(await a.session())).toEqual([]);
    });

    it("with changed arguments too", async () => {
      const a = await app([[pay("c1")]], { confirm: true, reply: { amount: 1 } });
      await a.go();
      await a.say("resolved");
      expect(a.ran).toEqual([{ amount: 1 }]);
    });

    it("after a no it does not run, also when another question for it got a yes", async () => {
      const no = await app([[pay("c1")]], { confirm: true });
      await no.go();
      await no.say("declined");
      expect(no.ran).toEqual([]);
      for (const both of [["resolved", "declined", "declined"], ["declined", "resolved", "declined"], ["declined", "declined", "resolved"]] as const) {
        const a = await app([[pay("c1")]], { confirm: true });
        await a.go();
        await a.say(...both);
        expect(a.ran, both.join()).toEqual([]);
      }
    });

    it("a server that stopped after the yes: one word of the app for each question, or for one of them, ends the call", async () => {
      for (const all of [true, false]) {
        const a = await app([[pay("c1")]], { confirm: true });
        await a.go();
        const open = a.input.openAsks(await a.session());
        const parts = open.map(({ ask }) => ({ functionResponse: { id: requestOf(ask), name: "adk_request_confirmation", response: { confirmed: true } } }));
        const { events, id } = await a.session();
        const stopped = { id, events: [...events, adk.createEvent({ author: "user", invocationId: "next", content: { role: "user", parts } })] };
        const keys = a.input.openAsks(stopped).map(({ key }) => key);
        expect(keys).toEqual(open.map(({ key }) => key));
        const { native, report } = a.input.answers(stopped, [], { started: all ? keys : keys.slice(0, 1) });
        expect(report).toHaveLength(1);
        expect(native.append.map(({ author, content }) => [author, content.parts.length])).toEqual([["writer", 1]]);
        expect(native.run.newMessage.parts).toHaveLength(open.length); // each of ADK's questions is closed
      }
    });

    it("a tool that asks for the yes itself", async () => {
      const a = await app([[pay("c1")]], { confirm: "by the tool" });
      await a.go();
      expect(a.ran).toEqual([]);
      await a.say("resolved");
      expect(a.ran).toEqual([{ amount: 5 }]);
    });

    it("a result that only says that the call waits is none, and a real one is", async () => {
      const part = (functionResponse: Args) => ({ role: "user", parts: [{ functionResponse: { id: "c1", name: "pay", ...functionResponse } }] });
      const call = adk.createEvent({ author: "writer", invocationId: "i", interactionId: "n1", content: { role: "model", parts: [{ functionCall: { id: "c1", name: "pay", args: { amount: 5 } } }] } });
      const waits = adk.createEvent({ author: "writer", invocationId: "i", content: part({ response: { waits: true } }), actions: adk.createEventActions({ requestedToolConfirmations: { c1: new adk.ToolConfirmation({ confirmed: false }) } }) });
      const done = adk.createEvent({ author: "writer", invocationId: "i", content: part({ response: { receipt: 1 } }) });
      const guarded = (events: adk.Event[]) => createAdkPlugin({ secret: "0123456789abcdef0123456789abcdef" }).beforeToolCallback({ tool: {} as adk.BaseTool, toolArgs: {}, toolContext: { functionCallId: "c1", invocationContext: { session: { id: "s", events } } } as unknown as adk.Context });
      expect(await guarded([call, waits])).toBeUndefined();
      expect(await guarded([call, waits, call])).toBeUndefined();
      expect(await guarded([call, waits, done, call])).toEqual({ receipt: 1 });
      expect(await guarded([done, call])).toBeUndefined(); // an older result of another call
    });

    it("two calls that share an id in one answer are still unclear, and neither runs", async () => {
      const a = await app([[pay("c1", 5), pay("c1", 6)]], { confirm: true });
      await a.go();
      await a.say("resolved");
      expect(a.ran).toEqual([]);
    });
  });
});
