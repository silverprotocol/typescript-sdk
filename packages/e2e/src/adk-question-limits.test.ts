/**
 * What the ADK package's README says doesn't work in ADK, on the installed ADK with a
 * scripted model. A test that turns red here is good news: ADK has repaired it, and the
 * README has to follow. Each limit stands beside the form that does work.
 */
import { FunctionNode, FunctionTool, InMemoryRunner, LlmAgent, LoopAgent, NodeTool, ParallelAgent, RequestInput, SequentialAgent, Workflow, BaseLlm, requestInputTool, type BaseAgent, type BaseLlmConnection, type Event, type LlmRequest, type LlmResponse } from "@google/adk";
import type { Content, FunctionCall, Part } from "@google/genai";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const ANSWER = "the blue one";
const PAY: Part = { functionCall: { id: "c1", name: "pay", args: { n: 1 } } };
const ASK: Part = { functionCall: { id: "q1", name: "adk_request_input", args: { message: "Which account?" } } };
const STEP: Part = { functionCall: { id: "n1", name: "ask", args: { request: "x" } } };

/** First the given calls, then a closing text; it keeps every request it gets. */
class Scripted extends BaseLlm {
  readonly requests: string[] = [];
  constructor(private readonly calls: Part[]) {
    super({ model: "scripted" });
  }
  override async *generateContentAsync(request: LlmRequest): AsyncGenerator<LlmResponse, void> {
    this.requests.push(JSON.stringify(request.contents));
    yield this.requests.length === 1
      ? { content: { role: "model", parts: structuredClone(this.calls) } }
      : { content: { role: "model", parts: [{ text: "Done." }] }, turnComplete: true };
  }
  override connect(): Promise<BaseLlmConnection> {
    throw new Error("not a live model");
  }
}

function setUp(calls: Part[]) {
  const model = new Scripted(calls);
  const ran: number[] = [];
  const pay = new FunctionTool({
    name: "pay",
    description: "Pays.",
    parameters: z.object({ n: z.number() }),
    requireConfirmation: true,
    execute: async ({ n }) => {
      ran.push(n);
      return { paid: n };
    },
  });
  const ask = new NodeTool(
    new FunctionNode(
      "ask",
      (context) => {
        const answer = context.resumeInputs["step"];
        return answer === undefined ? new RequestInput({ interruptId: "step", message: "Which account?" }) : { answer };
      },
      { rerunOnResume: true, inputSchema: z.object({ request: z.string() }) },
    ),
    "ask",
    "Asks.",
  );
  return { model, ran, pay, ask };
}

/** Runs the agent, then sends each message; the requests to the user, by kind, are at hand for the answers. */
async function drive(agent: BaseAgent | Workflow, resumable: boolean, messages: ((asked: Map<string, FunctionCall>) => Part[])[]) {
  const runner = new InMemoryRunner({ agent, appName: "app", ...(resumable ? { resumabilityConfig: { isResumable: true } } : {}) });
  const session = await runner.sessionService.createSession({ appName: "app", userId: "u" });
  const asked = new Map<string, FunctionCall>();
  const errors: string[] = [];
  let invocationId: string | undefined;
  let again = 0;
  const send = async (parts: Part[]) => {
    const newMessage: Content = { role: "user", parts };
    const answer = parts.some((part) => part.functionResponse !== undefined);
    const events: Event[] = [];
    try {
      for await (const event of runner.runAsync({ userId: "u", sessionId: session.id, newMessage, ...(resumable && answer && invocationId !== undefined ? { invocationId } : {}) })) events.push(event);
    } catch (error) {
      errors.push(String(error));
    }
    invocationId ??= events[0]?.invocationId;
    for (const { functionCall: call } of events.flatMap((event) => event.content?.parts ?? [])) {
      if (call?.name !== "adk_request_confirmation" && call?.name !== "adk_request_input") continue;
      if (asked.has(call.name) && asked.get(call.name)?.id !== call.id) again++;
      asked.set(call.name, call);
    }
  };
  await send([{ text: "Pay it." }]);
  for (const message of messages) await send(message(asked));
  return { errors, again };
}
const reply = (name: string, response: Record<string, unknown>) => (asked: Map<string, FunctionCall>): Part[] => {
  const id = asked.get(name)?.id;
  if (id === undefined) throw new Error(`nobody asked with ${name}`);
  return [{ functionResponse: { id, name, response } }];
};
const yes = reply("adk_request_confirmation", { confirmed: true });
const no = reply("adk_request_confirmation", { confirmed: false });
const typed = reply("adk_request_input", { result: ANSWER });

describe.each([["an ordinary runner", false], ["a resumable runner", true]])("questions that ADK cannot take back, on %s", (_name, resumable) => {
  it.each([["yes", yes], ["no", no]])("an agent as a step of a Workflow, after a %s: the tool does not run, and the user is asked again", async (_word, answer) => {
    const { model, ran, pay } = setUp([PAY]);
    // The model repeats its call for as long as it has no result.
    model.generateContentAsync = async function* () {
      yield { content: { role: "model", parts: [structuredClone(PAY)] } };
    };
    const { again } = await drive(new Workflow({ name: "w", edges: [["START", new LlmAgent({ name: "payer", model, tools: [pay] })]] }), resumable, [answer]);
    expect(ran).toEqual([]);
    expect(again).toBe(1);
  });

  it.each([
    ["a SequentialAgent", (agent: BaseAgent) => new SequentialAgent({ name: "s", subAgents: [agent] })],
    ["a LoopAgent", (agent: BaseAgent) => new LoopAgent({ name: "s", subAgents: [agent], maxIterations: 1 })],
    ["a ParallelAgent", (agent: BaseAgent) => new ParallelAgent({ name: "s", subAgents: [agent] })],
  ])("%s as a step of a Workflow: the tool does not run, nobody is asked again, and the next step runs, also after a no", async (_kind, wrap) => {
    for (const [answer, confirmed] of [[yes, true], [no, false]] as const) {
      const { model, ran, pay } = setUp([PAY]);
      const next: unknown[] = [];
      const ship = new FunctionNode("ship", (_context, input) => {
        next.push(input);
        return { shipped: true };
      });
      const agent = wrap(new LlmAgent({ name: "payer", model, tools: [pay] }));
      const { errors, again } = await drive(new Workflow({ name: "w", edges: [["START", agent, ship]] }), resumable, [answer]);
      expect({ ran, again, errors, next }).toEqual({ ran: [], again: 0, errors: [], next: [{ confirmed }] });
    }
  });

  it.each([
    ["a SequentialAgent", (agent: BaseAgent) => new SequentialAgent({ name: "s", subAgents: [agent], rerunOnResume: true })],
    ["a LoopAgent", (agent: BaseAgent) => new LoopAgent({ name: "s", subAgents: [agent], maxIterations: 1, rerunOnResume: true })],
    ["a ParallelAgent", (agent: BaseAgent) => new ParallelAgent({ name: "s", subAgents: [agent], rerunOnResume: true })],
  ])("%s as a step, with rerunOnResume: the tool runs once after a yes and not after a no, and the next step runs after both", async (_kind, wrap) => {
    for (const [answer, paid] of [[yes, [1]], [no, []]] as const) {
      const { model, ran, pay } = setUp([PAY]);
      let next = 0;
      const ship = new FunctionNode("ship", () => {
        next++;
        return { shipped: true };
      });
      const { errors, again } = await drive(new Workflow({ name: "w", edges: [["START", wrap(new LlmAgent({ name: "payer", model, tools: [pay] })), ship]] }), resumable, [answer]);
      expect({ ran, again, errors, next }).toEqual({ ran: paid, again: 0, errors: [], next: 1 });
    }
  });

  it.each([
    ["one by one", [["c1"], ["c2"]], ["pay", "ship", "post", "ship"]],
    ["in one message", [["c1", "c2"]], ["pay", "post", "ship"]],
    ["in one message, sent twice", [["c1", "c2"], ["c1", "c2"]], ["pay", "post", "ship", "ship"]],
  ])("two approvals in one step, with rerunOnResume, answered %s: the next step runs after every message", async (_how, messages, order) => {
    const model = new Scripted([PAY, { functionCall: { id: "c2", name: "post", args: { n: 2 } } }]);
    const done: string[] = [];
    const tool = (name: string) =>
      new FunctionTool({
        name,
        description: name,
        parameters: z.object({ n: z.number() }),
        requireConfirmation: true,
        execute: async () => {
          done.push(name);
          return { ok: true };
        },
      });
    const step = new SequentialAgent({ name: "s", subAgents: [new LlmAgent({ name: "a", model, tools: [tool("pay"), tool("post")] })], rerunOnResume: true });
    const ship = new FunctionNode("ship", () => {
      done.push("ship");
      return { shipped: true };
    });
    const runner = new InMemoryRunner({ agent: new Workflow({ name: "w", edges: [["START", step, ship]] }), appName: "app", ...(resumable ? { resumabilityConfig: { isResumable: true } } : {}) });
    const session = await runner.sessionService.createSession({ appName: "app", userId: "u" });
    const send = async (parts: Part[], invocationId?: string): Promise<Event[]> => {
      const events: Event[] = [];
      for await (const event of runner.runAsync({ userId: "u", sessionId: session.id, newMessage: { role: "user", parts }, ...(invocationId !== undefined ? { invocationId } : {}) })) events.push(event);
      return events;
    };
    const first = await send([{ text: "Pay it and post it." }]);
    const questions = first.flatMap((event) => event.content?.parts ?? []).flatMap(({ functionCall }) => (functionCall?.name === "adk_request_confirmation" ? [functionCall] : []));
    expect(questions).toHaveLength(2);
    const answerTo = (call: string): Part => {
      const question = questions.find((asked) => JSON.stringify(asked.args?.["originalFunctionCall"]).includes(`"${call}"`));
      if (question?.id === undefined) throw new Error(`nobody asked about ${call}`);
      return { functionResponse: { id: question.id, name: "adk_request_confirmation", response: { confirmed: true } } };
    };
    for (const calls of messages) await send(calls.map(answerTo), resumable ? first[0]?.invocationId : undefined);
    expect(done).toEqual(order);
  });

  it("the next agent of a SequentialAgent waits for the answer only on a resumable runner, and runs after a no", async () => {
    for (const messages of [[], [no]]) {
      const { model, ran, pay } = setUp([PAY]);
      const shipper = new Scripted([{ text: "Shipped." }]);
      await drive(new SequentialAgent({ name: "s", subAgents: [new LlmAgent({ name: "payer", model, tools: [pay] }), new LlmAgent({ name: "shipper", model: shipper })] }), resumable, messages);
      expect(ran).toEqual([]);
      expect(shipper.requests).toHaveLength(resumable && messages.length === 0 ? 0 : 1);
    }
  });

  it("a step that asks with a RequestInput: the next step runs once, with the answer", async () => {
    const { model } = setUp([]);
    const next: unknown[] = [];
    const ask = new FunctionNode("ask", () => new RequestInput({ interruptId: "step", message: "Pay it?" }));
    const ship = new FunctionNode("ship", (_context, input) => {
      next.push(input);
      return { shipped: true };
    });
    const { errors } = await drive(new Workflow({ name: "w", edges: [["START", ask, ship]] }), resumable, [typed]);
    expect(errors).toEqual([]);
    expect(next).toEqual([ANSWER]);
    expect(model.requests).toEqual([]);
  });

  it("the same agent in a SequentialAgent runs its tool once", async () => {
    const { model, ran, pay } = setUp([PAY]);
    const { errors } = await drive(new SequentialAgent({ name: "s", subAgents: [new LlmAgent({ name: "payer", model, tools: [pay] })] }), resumable, [yes]);
    expect(errors).toEqual([]);
    expect(ran).toEqual([1]);
    expect(model.requests.at(-1)).toContain('"paid":1');
  });

  it("an answer to requestInputTool: as a function result the model never sees it, as a text it does", async () => {
    const asResult = setUp([ASK]);
    await drive(new LlmAgent({ name: "a", model: asResult.model, tools: [requestInputTool] }), resumable, [typed]);
    expect(asResult.model.requests).toHaveLength(2);
    expect(asResult.model.requests.join()).not.toContain(ANSWER);
    const asText = setUp([ASK]);
    await drive(new LlmAgent({ name: "a", model: asText.model, tools: [requestInputTool] }), resumable, [() => [{ text: ANSWER }]]);
    expect(asText.model.requests.at(-1)).toContain(ANSWER);
  });

  it.each([
    ["together", [(asked: Map<string, FunctionCall>) => [...yes(asked), ...typed(asked)]]],
    ["the approval first", [yes, typed]],
    ["the answer first", [typed, yes]],
  ])("requestInputTool beside an approval, %s: the tool runs, and the model never learns it", async (_order, messages) => {
    const { model, ran, pay } = setUp([PAY, ASK]);
    const { errors } = await drive(new LlmAgent({ name: "a", model, tools: [pay, requestInputTool] }), resumable, [...messages, () => [{ text: "And now?" }]]);
    expect(ran).toEqual([1]);
    expect(errors.join()).toContain("No function call event found");
    // The session goes on, without the result.
    expect(model.requests.at(-1)).toContain("And now?");
    expect(model.requests.join()).not.toContain('"paid":1');
  });

  it("a step used as a tool beside an approval: ADK takes both answers in one message", async () => {
    const { model, ran, pay, ask } = setUp([PAY, STEP]);
    const { errors } = await drive(new LlmAgent({ name: "a", model, tools: [pay, ask] }), resumable, [(asked) => [...yes(asked), ...typed(asked)]]);
    expect(errors).toEqual([]);
    expect(ran).toEqual([1]);
    expect(model.requests).toHaveLength(2);
    expect(model.requests.at(-1)).toContain('"paid":1');
    expect(model.requests.at(-1)).toContain(ANSWER);
  });
});
