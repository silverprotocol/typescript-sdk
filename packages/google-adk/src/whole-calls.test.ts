/**
 * A call whose arguments are not complete does not run, on ADK's own runner with the plugin. The answers of the model are
 * scripted: no key, and nothing leaves this machine.
 */
import * as adk from "@google/adk";
import { type AgEvent, Reducer } from "@silverprotocol/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdkInput, createAdkNormalizer } from "./index.js";
import { createAdkPlugin } from "./plugin.js";

adk.setLogLevel(adk.LogLevel.ERROR);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
type Part = NonNullable<NonNullable<adk.Event["content"]>["parts"]>[number];
const NOT_WHOLE = { error: "The tool did not run: the arguments of this call are not complete." };

async function app(model: adk.BaseLlm, { needsYes = false, withPlugin = true, resumable = false } = {}) {
  const ran: unknown[] = [];
  const plugin = createAdkPlugin({ secret: "0123456789abcdef0123456789abcdef" });
  const pay = new adk.FunctionTool({ name: "pay", description: "pay", requireConfirmation: needsYes, execute: (args: unknown) => (ran.push(args), { paid: true }) });
  const sessionService = new adk.InMemorySessionService();
  const server = (plugins: adk.BasePlugin[]) => new adk.Runner({ appName: "app", sessionService, agent: new adk.LlmAgent({ name: "a", model, tools: [pay] }), plugins, ...(resumable ? { resumabilityConfig: { isResumable: true } } : {}) });
  let runner = server(withPlugin ? [plugin] : []);
  const { id: sessionId } = await runner.sessionService.createSession({ appName: "app", userId: "u" });
  const input = createAdkInput({ plugin, resumable, editFits: () => true });
  const session = async () => (await runner.sessionService.getSession({ appName: "app", userId: "u", sessionId }))!;
  const reader = new Reducer();
  const run = async (args: { newMessage: { role: string; parts: Part[] }; invocationId?: string }): Promise<AgEvent[]> => {
    const n = createAdkNormalizer({ hostCompletion: true });
    const events: AgEvent[] = [];
    for await (const native of runner.runAsync({ userId: "u", sessionId, ...args, runConfig: { streamingMode: adk.StreamingMode.SSE } })) events.push(...n.push(native));
    events.push(...n.push({ type: "__host_complete__" }), ...n.flush());
    for (const e of events) reader.push(e);
    expect(reader.needsResync).toBe(false);
    return events;
  };
  const events = await run({ newMessage: { role: "user", parts: [{ text: "Go." }] } });
  const answer = async (more: object = {}) => {
    const [one] = input.openAsks(await session());
    runner = server([plugin]);
    const { native } = input.answers(await session(), [{ answers: [{ askId: one?.ask.askId ?? "", status: "resolved", ...more }] }], { started: [] });
    return run(native.run);
  };
  return { ran, events, answer };
}
/** The outcome of each result of the tool, without the first word of a call that waits. */
const outcomes = (events: AgEvent[]): unknown[] => events.flatMap((e) => (e.type === "tool.done" ? [e.outcome] : []));

describe("with calls as the model gives them", () => {
  const scripted = (...calls: Part[]) => {
    const read: unknown[] = [];
    class Scripted extends adk.BaseLlm {
      constructor() {
        super({ model: "scripted" });
      }
      async *generateContentAsync({ contents }: adk.LlmRequest): AsyncGenerator<adk.LlmResponse, void> {
        read.push(...contents.flatMap((c) => (c.parts ?? []).flatMap((p) => (p.functionResponse === undefined ? [] : [p.functionResponse.response]))));
        const next = calls.shift();
        yield { content: { role: "model", parts: [next === undefined ? { text: "Done." } : structuredClone(next)] } };
      }
      async connect(): Promise<never> {
        throw new Error("not live");
      }
    }
    return { model: new Scripted(), read };
  };
  const whole: Part = { functionCall: { id: "c1", name: "pay", args: { amount: 5 } } };
  const none: Part = { functionCall: { id: "c1", name: "pay" } };
  const cut: Part[] = [{ functionCall: { id: "c1", name: "pay", willContinue: true } }, { functionCall: { id: "c1", name: "pay", args: { amount: 5 }, partialArgs: [{ jsonPath: "$.to", stringValue: "An" }] } }];

  it("one that ADK marks as unfinished does not run: the model reads why, and the client sees a failed call", async () => {
    for (const call of cut) {
      const { model, read } = scripted(call);
      const { ran, events } = await app(model);
      expect(ran).toEqual([]);
      expect(read).toEqual([NOT_WHOLE]);
      expect(outcomes(events)).toEqual(["error"]);
      expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
    }
  });

  it("nobody is asked to approve it", async () => {
    const { ran, events } = await app(scripted(cut[0]!).model, { needsYes: true });
    expect([ran, events.filter((e) => e.type === "hitl.ask"), outcomes(events)]).toEqual([[], [], ["error"]]);
  });

  it.each([false, true])("a yes to a question from before the plugin was there does not run it, also with changed arguments; resumable: %s", async (resumable) => {
    for (const more of [{}, { reply: { amount: 7 } }]) {
      const { model, read } = scripted(cut[0]!);
      const { ran, answer } = await app(model, { needsYes: true, resumable, withPlugin: false });
      const events = await answer(more);
      expect(ran).toEqual([]);
      expect(read.at(-1)).toEqual(NOT_WHOLE);
      expect(outcomes(events)).toEqual(["error"]);
    }
  });

  it("control: a whole call runs, one with no arguments at all too, before and after a yes, and beside an unfinished one with the same id", async () => {
    for (const [call, args] of [[whole, { amount: 5 }], [none, {}], [{ functionCall: { ...whole.functionCall, willContinue: false } }, { amount: 5 }]] as [Part, object][]) {
      expect((await app(scripted(call).model)).ran).toEqual([args]);
      const waits = await app(scripted(call).model, { needsYes: true });
      expect(waits.ran).toEqual([]);
      await waits.answer();
      expect(waits.ran).toEqual([args]);
    }
    expect((await app(scripted(cut[0]!, whole).model)).ran).toEqual([{ amount: 5 }]);
  });
});

describe("with arguments that stream through ADK's own Gemini class", () => {
  const chunk = (functionCall: object, more: object = {}): object => ({ candidates: [{ content: { role: "model", parts: [{ functionCall }] }, ...more }] });
  const stream = [chunk({ name: "pay", willContinue: true }), chunk({ partialArgs: [{ jsonPath: "$.amount", numberValue: 5 }], willContinue: true }), chunk({}, { finishReason: "STOP" })];
  const gemini = (): adk.BaseLlm => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      const answer = calls === 1 ? stream : [{ candidates: [{ content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" }] }];
      return new Response(answer.map((one) => `data: ${JSON.stringify(one)}\r\n\r\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    return new adk.Gemini({ model: "gemini-3.8-flash", apiKey: "none" });
  };

  it("with ADK's progressive mode on, the call runs once, as without the plugin", async () => {
    vi.stubEnv("ADK_ENABLE_PROGRESSIVE_SSE_STREAMING", "1");
    const [withIt, without] = [await app(gemini()), await app(gemini(), { withPlugin: false })];
    expect(withIt.ran).toEqual([{ amount: 5 }]);
    expect(without.ran).toEqual(withIt.ran);
    expect(withIt.events.map((e) => e.type)).toEqual(without.events.map((e) => e.type));
  });
});
