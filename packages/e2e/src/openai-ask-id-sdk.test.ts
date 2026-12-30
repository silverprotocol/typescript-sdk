/**
 * The converter finds the reply that a request waits for in members of the SDK's `RunState` that the SDK doesn't document
 * (`runStateMember` in `sdk-surface.json`). Without one of them each answer would be refused. So this runs on the real SDK, and
 * has to be red where such a member is gone or has another shape. No key, no network: the model is made up.
 */
import { readFileSync } from "node:fs";
import { Agent, type Model, RunState, Runner, tool } from "@openai/agents";
import { type JsonValue, toJsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createOpenaiInput, createOpenaiNormalizer, OPENAI_HOST_ASK } from "@silverprotocol/openai-agents";

type AnyAgent = Agent<any, any>;
const call = (callId: string, name: string, args = "{}") => ({ type: "function_call" as const, id: `fc_${callId}`, callId, name, arguments: args, status: "completed" as const });
/** A model whose replies have the ids `<who>_1`, `<who>_2` … */
function model(who: string, ...replies: ReturnType<typeof call>[]): Model {
  let at = 0;
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2, requests: 1 };
  const next = () => {
    const output = replies[at] === undefined ? [{ type: "message" as const, id: `m_${who}`, role: "assistant" as const, status: "completed" as const, content: [{ type: "output_text" as const, text: "done" }] }] : [replies[at]!];
    return { id: `${who}_${++at}`, output, usage };
  };
  return {
    getResponse: async () => {
      const { id, ...reply } = next();
      return { ...reply, responseId: id };
    },
    async *getStreamedResponse() {
      const response = next();
      yield { type: "model", event: { type: "response.created", response: { id: response.id } } };
      yield { type: "response_done", response };
    },
  } as unknown as Model;
}
const pay = tool({ name: "pay", description: "d", parameters: z.object({ to: z.string() }), needsApproval: true, execute: async () => "paid" });
const ASKED = call("c", "pay", '{"to":"Ann"}');
const leaf = (): AnyAgent => new Agent({ name: "Leaf", model: model("leaf", ASKED), tools: [pay] });
const around = (who: string, inner: AnyAgent): AnyAgent => new Agent({ name: who, model: model(who, call(`to_${who}`, "ask", '{"input":"go"}')), tools: [inner.asTool({ toolName: "ask", toolDescription: "d" })] });

async function paused(agent: AnyAgent) {
  const stream = await new Runner({ tracingDisabled: true }).run(agent, "x", { stream: true });
  const n = createOpenaiNormalizer({ invokeId: "i" });
  const natives: JsonValue[] = [];
  for await (const event of stream) natives.push(toJsonValue(event));
  await stream.completed;
  const asked = natives.flatMap((one) => n.push(one)).flatMap((e) => (e.type === "hitl.ask" ? [e.askId] : []));
  return { state: stream.state, asked };
}
const askId = (state: object): string | undefined => createOpenaiInput().openAsks(state as never)[0]?.ask.askId;
const member = (of: unknown, name: string): unknown => Reflect.get(of as object, name);
/** The same state without one member. */
const without = (state: object, name: string): object => new Proxy(state, { get: (target, key) => (key === name ? undefined : bound(target, key)) });
const bound = (target: object, key: PropertyKey): unknown => {
  const value: unknown = Reflect.get(target, key);
  return typeof value === "function" ? value.bind(target) : value;
};

const DEPTHS = [
  ["the agent's own", leaf, "leaf_1", "_lastTurnResponse"],
  ["one in an agent used as a tool", () => around("outer", leaf()), "leaf_1", "_pendingAgentToolRuns"],
  ["one two agents deep", () => around("outer", around("middle", leaf())), "leaf_1", "_pendingAgentToolRuns"],
] as const;

describe("a request finds its reply in the state of the installed SDK", () => {
  it.each(DEPTHS)("%s: also after a restart, and after a second one", async (_, make, __, name) => {
    const agent = make();
    const { state, asked } = await paused(agent);
    const id = askId(state);
    // The run of the request alone, without agents around it, says what the id has to be.
    const alone = await paused(leaf());
    expect(alone.asked).toEqual([askId(alone.state)]);
    expect(id).toBe(alone.asked[0]);
    if (agent.name === "Leaf") expect(asked).toEqual([id]);
    const once = await RunState.fromString(agent, state.toString());
    const twice = await RunState.fromString(agent, once.toString());
    expect([askId(once), askId(twice)]).toEqual([id, id]);
    // Control: without the member the id is another one, so this test would be red.
    for (const one of [state, once, twice]) expect(askId(without(one, name))).not.toBe(id);
  });

  it("the members have the shape that the converter reads", async () => {
    const own = (await paused(leaf())).state;
    expect(member(member(own, "_lastTurnResponse"), "responseId")).toBe("leaf_1");
    const outer = (await paused(around("outer", around("middle", leaf())))).state;
    const runs = member(outer, "_pendingAgentToolRuns");
    expect(runs).toBeInstanceOf(Map);
    const [text] = [...(runs as Map<string, unknown>).values()];
    expect(typeof text).toBe("string");
    const middle: unknown = JSON.parse(String(text));
    expect(middle).toMatchObject({ lastModelResponse: { responseId: "middle_1" }, currentStep: { data: { interruptions: [{ rawItem: { callId: "c" } }] } } });
    const [deepest] = Object.values(member(middle, "pendingAgentToolRuns") as object);
    expect(JSON.parse(String(deepest))).toMatchObject({ lastModelResponse: { responseId: "leaf_1" }, currentStep: { data: { interruptions: [{ rawItem: { callId: "c", name: "pay" } }] } } });
  });

  it("`sdk-surface.json` names each of them", () => {
    const surface = JSON.parse(readFileSync(new URL("../../openai-agents/sdk-surface.json", import.meta.url), "utf8")) as { sections: { runStateMember: { members: object } } };
    expect(Object.keys(surface.sections.runStateMember.members)).toEqual(["_lastTurnResponse", "_pendingAgentToolRuns", "_context"]);
  });

  it("the stream's question takes a yes, and the call runs", async () => {
    const agent = leaf();
    const { state, asked } = await paused(agent);
    const n = createOpenaiNormalizer({ invokeId: "j" });
    expect(n.push({ type: OPENAI_HOST_ASK, ask: { askId: asked[0]!, kind: "approval", toolCallId: "c" } }).some((e) => e.type === "hitl.ask")).toBe(true);
    const { native } = createOpenaiInput().answers(state as never, [{ forInputId: "in", answers: [{ askId: asked[0]!, status: "resolved" }] }], { started: [], inputIds: ["in"] });
    const end = await new Runner({ tracingDisabled: true }).run(agent, native as never);
    expect(end.finalOutput).toBe("done");
  });
});
