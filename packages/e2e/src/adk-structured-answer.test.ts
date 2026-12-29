/**
 * The structured answer of an agent, on the installed ADK. After an approval, the run that goes on
 * carries it as the turn's result; agents side by side give the turn none. The model is scripted:
 * no key, no network.
 */
import { BaseLlm, type Event, FunctionTool, InMemoryRunner, LlmAgent, type LlmRequest, type LlmResponse, LogLevel, ParallelAgent, SequentialAgent, setLogLevel } from "@google/adk";
import { type Part, Type } from "@google/genai";
import { type AgEvent, AgOutcome } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { describe, expect, it } from "vitest";

setLogLevel(LogLevel.ERROR);
const ANSWER = { city: "Turin" };

/** Calls `pay` first, and gives the answer once the history holds the end of that call. */
class Scripted extends BaseLlm {
  private calls = 0;
  constructor() {
    super({ model: "scripted" });
  }
  async *generateContentAsync(request: LlmRequest): AsyncGenerator<LlmResponse, void> {
    this.calls += 1;
    const answered = request.contents.some((c) => c.parts?.some((p) => p.functionResponse !== undefined));
    const functionCall = answered ? { id: `answer-${this.calls}`, name: "set_model_response", args: ANSWER } : { id: "c1", name: "pay", args: { amount: 1 } };
    yield { content: { role: "model", parts: [{ functionCall }] } };
  }
  async connect(): Promise<never> {
    throw new Error("not live");
  }
}

const outcomes = (events: AgEvent[]) => events.flatMap((e): Array<AgOutcome | string> => (e.type === "turn.done" ? [AgOutcome.parse(e.outcome)] : e.type === "turn.abort" || e.type === "turn.error" ? [e.type] : []));

describe("a structured answer after an approval", () => {
  for (const yes of [true, false])
    for (const resumable of [false, true])
      it(`stands in the result of the run that goes on: the user says ${yes ? "yes" : "no"}, ${resumable ? "a resumable" : "an ordinary"} runner`, async () => {
        let ran = 0;
        const pay = new FunctionTool({
          name: "pay",
          description: "pay",
          parameters: { type: Type.OBJECT, properties: { amount: { type: Type.NUMBER } } },
          requireConfirmation: true,
          execute: () => {
            ran += 1;
            return { done: true };
          },
        });
        const agent = new LlmAgent({ name: "assistant", model: new Scripted(), tools: [pay], outputSchema: { type: Type.OBJECT, properties: { city: { type: Type.STRING } }, required: ["city"] } });
        const runner = new InMemoryRunner({ appName: "app", agent, ...(resumable ? { resumabilityConfig: { isResumable: true } } : {}) });
        const session = await runner.sessionService.createSession({ appName: "app", userId: "u" });
        const run = async (invokeId: string, parts: Part[], invocationId?: string) => {
          const n = createAdkNormalizer({ invokeId, hostCompletion: true });
          const natives: Event[] = [];
          const events: AgEvent[] = [];
          for await (const native of runner.runAsync({ userId: "u", sessionId: session.id, newMessage: { role: "user", parts }, ...(invocationId !== undefined ? { invocationId } : {}) })) {
            natives.push(native);
            events.push(...n.push(native));
          }
          events.push(...n.push({ type: "__host_complete__" }), ...n.flush());
          return { natives, events };
        };

        const first = await run("first", [{ text: "Pay, and say where." }]);
        expect(outcomes(first.events)).toMatchObject([{ type: "paused" }]);
        const ask = first.natives.flatMap((e) => e.content?.parts ?? []).find((p) => p.functionCall?.name === "adk_request_confirmation")?.functionCall;
        if (ask?.id === undefined) throw new Error("ADK did not ask");
        const reply: Part = { functionResponse: { id: ask.id, name: "adk_request_confirmation", response: { confirmed: yes } } };
        const second = await run("second", [reply], resumable ? first.natives[0]?.invocationId : undefined);

        expect(ran).toBe(yes ? 1 : 0);
        expect(outcomes(second.events)).toEqual([{ type: "success", result: ANSWER }]);
        // The model wrote it, so it is the agent's text too, and ADK's own copy is not repeated.
        expect(second.events.flatMap((e) => (e.type === "text.delta" ? [e.delta] : [])).join("")).toBe(JSON.stringify(ANSWER));
        expect(JSON.stringify(second.events)).not.toContain("setModelResponse");
      });
});

describe("structured answers of agents side by side", () => {
  class After extends BaseLlm {
    constructor(private readonly before: Promise<void>, private readonly city: string) {
      super({ model: "scripted" });
    }
    async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {
      await this.before;
      yield { content: { role: "model", parts: [{ functionCall: { id: `answer-${this.city}`, name: "set_model_response", args: { city: this.city } } }] } };
    }
    async connect(): Promise<never> {
      throw new Error("not live");
    }
  }
  const run = async (slow: "one" | "two", then: boolean) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const look = new FunctionTool({ name: "look", description: "look", parameters: { type: Type.OBJECT, properties: {} }, execute: () => ({ done: true }) });
    const agent = (name: string, before: Promise<void>) => new LlmAgent({ name, model: new After(before, name), tools: [look], outputSchema: { type: Type.OBJECT, properties: { city: { type: Type.STRING } } } });
    const both = new ParallelAgent({ name: "both", subAgents: (["one", "two"] as const).map((name) => agent(name, name === slow ? gate : Promise.resolve())) });
    const runner = new InMemoryRunner({ appName: "app", agent: then ? new SequentialAgent({ name: "all", subAgents: [both, agent("last", Promise.resolve())] }) : both });
    const session = await runner.sessionService.createSession({ appName: "app", userId: "u" });
    const n = createAdkNormalizer({ invokeId: "i", hostCompletion: true });
    const events: AgEvent[] = [];
    const order: string[] = [];
    for await (const native of runner.runAsync({ userId: "u", sessionId: session.id, newMessage: { role: "user", parts: [{ text: "Where?" }] } })) {
      if (native.content?.parts?.some((p) => p.text !== undefined)) {
        order.push(native.author ?? "");
        release(); // the fast one is done
      }
      events.push(...n.push(native));
    }
    events.push(...n.push({ type: "__host_complete__" }), ...n.flush());
    return { order, outcomes: outcomes(events) };
  };

  it("are not the turn's result, whichever ends last; the answer of an agent after them is", async () => {
    expect(await run("two", false)).toEqual({ order: ["one", "two"], outcomes: [{ type: "success" }] });
    expect(await run("one", false)).toEqual({ order: ["two", "one"], outcomes: [{ type: "success" }] });
    expect(await run("two", true)).toEqual({ order: ["one", "two", "last"], outcomes: [{ type: "success", result: { city: "last" } }] });
  });
});
