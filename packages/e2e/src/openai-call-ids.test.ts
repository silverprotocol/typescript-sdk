/**
 * One client that folds a whole conversation sees each call on a card of its own, each result at its call, and the answer after
 * them. On the real `@openai/agents` runner with a made-up model: no key, no network.
 */
import { Agent, type Model, RunState, Runner, tool } from "@openai/agents";
import { type AgEvent, Reducer, toJsonValue } from "@silverprotocol/core";
import { createOpenaiInput, createOpenaiNormalizer, OPENAI_HOST_ASK, OPENAI_HOST_COMPLETE } from "@silverprotocol/openai-agents";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

type AnyAgent = Agent<any, any>;
type Call = { type: "function_call"; id: string; callId: string; name: string; arguments: string; status: "completed" };
let item = 0;
const pay = (callId: string, n: number): Call => ({ type: "function_call", id: `fc_${++item}`, callId, name: "pay", arguments: JSON.stringify({ n }), status: "completed" });
let ran: number[] = [];
let reply = 0;
beforeEach(() => {
  [item, reply, ran] = [0, 0, []];
});

/** A model on the Responses API: each entry is the calls of a reply, or its text. */
const model = (script: (Call[] | string)[]): Model =>
  ({
    async *getStreamedResponse() {
      const next = script.shift() ?? "end";
      const id = `resp_${++reply}`;
      const raw = (event: object) => ({ type: "model", event });
      const text = { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: next }] };
      yield raw({ type: "response.created", response: { id } });
      const listed = typeof next === "string" ? [text] : next.map(({ callId, ...call }) => ({ ...call, call_id: callId }));
      for (const [output_index, one] of listed.entries()) {
        yield raw({ type: "response.output_item.added", output_index, item: one.type === "message" ? { ...one, content: [] } : { ...one, arguments: "" } });
        if ("call_id" in one) yield raw({ type: "response.function_call_arguments.done", output_index, item_id: one.id, arguments: one.arguments });
        else yield raw({ type: "response.output_text.delta", output_index, content_index: 0, item_id: one.id, delta: next });
        yield raw({ type: "response.output_item.done", output_index, item: one });
      }
      yield { type: "response_done", response: { id, output: typeof next === "string" ? [text] : next, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } };
      yield raw({ type: "response.completed", response: { id, status: "completed", output: listed, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    },
  }) as unknown as Model;

/** What the client has after the runs of `scripts`, each question answered with yes from a saved state. */
async function conversation(scripts: (Call[] | string)[][], { asks = false, stops = false } = {}) {
  const client = new Reducer();
  const runner = new Runner({ tracingDisabled: true });
  let runs = 0;
  let error = "";
  const show = async (stream: Awaited<ReturnType<typeof start>>) => {
    const n = createOpenaiNormalizer({ invokeId: `i${++runs}`, hostCompletion: true });
    const push = (events: AgEvent[]) => events.forEach((e) => client.push(e));
    try {
      for await (const e of stream) push(n.push(toJsonValue(e)));
      await stream.completed;
      push(n.push({ type: OPENAI_HOST_COMPLETE }));
    } catch (e) {
      error = (e as Error).constructor.name;
      push(n.push({ type: "__host_error__", code: "run_failed", message: "The run failed." }));
    }
    push(n.flush());
  };
  const start = (agent: AnyAgent, input: any) => runner.run(agent, input, { stream: true });
  let history: any[] = [];
  for (const script of scripts) {
    const agent: AnyAgent = new Agent({
      name: "A",
      model: model([...script]),
      ...(stops ? { toolUseBehavior: "stop_on_first_tool" as const } : {}),
      tools: [tool({ name: "pay", description: "d", parameters: z.object({ n: z.number() }), needsApproval: asks, execute: async ({ n }) => (ran.push(n), `R${n}`) })],
    });
    let stream = await start(agent, [...history, { role: "user", content: "x" }]);
    await show(stream);
    while (stream.interruptions.length > 0) {
      const state = await RunState.fromString(agent, stream.state.toString());
      state.getInterruptions().forEach((one) => state.approve(one));
      stream = await start(agent, state);
      await show(stream);
    }
    history = stream.history;
  }
  const { messages, turns } = client.result();
  const blocks = messages.flatMap((m) => m.content);
  return {
    error,
    lost: client.needsResync,
    calls: blocks.flatMap((b) => (b.type === "tool-call" ? [[b.toolCallId, b.input]] : [])),
    results: blocks.flatMap((b) => (b.type === "tool-result" ? [[b.toolCallId, b.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("")]] : [])),
    text: blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" "),
    ends: turns.map((t) => t.outcome?.type),
  };
}
const same = (n = 1) => pay("call_1", n);

describe("each call has its card, each result its call, and the answer is there", () => {
  it("in a run of several replies", async () => {
    const seen = await conversation([[[same()], [same()], [same()], [pay("call_2", 2)], "Done."]]);
    expect(ran).toEqual([1, 2]);
    expect(seen).toMatchObject({ error: "", lost: false, results: [["call_1", "R1"], ["call_2", "R2"]], text: "Done.", ends: ["success"] });
    expect(seen.calls.map(([, input]) => input)).toEqual([{ n: 1 }, { n: 1 }, { n: 1 }, { n: 2 }]);
    expect(new Set(seen.calls.map(([id]) => id)).size).toBe(4);
    expect(seen.calls[0]?.[0]).toBe("call_1"); // the provider's own
  });

  it("in one reply, also if the run ends at a tool's result", async () => {
    const seen = await conversation([[[same(), same()], "Done."]]);
    expect(seen).toMatchObject({ lost: false, results: [["call_1", "R1"]], text: "Done.", ends: ["success"] });
    expect(seen.calls).toHaveLength(2);
    expect(await conversation([[[same(), same()], "never"]], { stops: true })).toMatchObject({ lost: false, results: [["call_1", "R1"]], ends: ["success"] });
    expect(ran).toEqual([1, 1]);
  });

  it("in a run that goes on after a yes", async () => {
    const seen = await conversation([[[same()], [same()], "Done."]], { asks: true });
    expect(ran).toEqual([1]);
    expect(seen).toMatchObject({ lost: false, results: [["call_1", "R1"]], text: "Done.", ends: ["paused", "success"] });
    expect(seen.calls).toHaveLength(2);
  });

  it("in two runs that each go on after a yes; control: with ids that differ", async () => {
    for (const second of ["call_1", "call_2"]) {
      ran = [];
      const seen = await conversation([[[same()], "One."], [[pay(second, 2)], "Two."]], { asks: true });
      expect(ran).toEqual([1, 2]);
      expect(seen).toMatchObject({ lost: false, results: [["call_1", "R1"], [second, "R2"]], text: "One. Two.", ends: ["paused", "success", "paused", "success"] });
    }
  });

  it("in a run that the SDK ends with an error", async () => {
    const seen = await conversation([[[same(1)], [same(2)], "never"]]);
    expect(ran).toEqual([1]);
    expect(seen).toMatchObject({ error: "ModelBehaviorError", lost: false, results: [["call_1", "R1"]], ends: ["error"] });
    expect(seen.calls.map(([, input]) => input)).toEqual([{ n: 1 }, { n: 2 }]);
  });
});

describe("after a handoff", () => {
  const named = (callId: string, name: string, args = "{}"): Call => ({ ...pay(callId, 1), name, arguments: args });
  /** The run of an agent that hands over to B, which has `replies`. */
  async function handedOver(replies: (Call[] | string)[], asks = false) {
    const shared = model([[named("x", "transfer_to_B")], ...replies]);
    const tools = [tool({ name: "pay", description: "d", parameters: z.object({ n: z.number() }), needsApproval: asks, execute: async ({ n }) => (ran.push(n), `R${n}`) })];
    const c: AnyAgent = new Agent({ name: "C", model: shared });
    const a: AnyAgent = new Agent({ name: "A", model: shared, handoffs: [new Agent({ name: "B", model: shared, tools, handoffs: [c] })] });
    const stream = await new Runner({ tracingDisabled: true }).run(a, "x", { stream: true });
    const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
    const client = new Reducer();
    const events: AgEvent[] = [];
    for await (const e of stream) events.push(...n.push(toJsonValue(e)));
    await stream.completed;
    events.push(...n.push({ type: OPENAI_HOST_COMPLETE }), ...n.flush());
    events.forEach((e) => client.push(e));
    const blocks = client.result().messages.flatMap((m) => m.content);
    const cards = blocks.flatMap((b) => (b.type === "tool-call" ? [[b.name, blocks.some((r) => r.type === "tool-result" && r.toolCallId === b.toolCallId)]] : []));
    return { stream, events, cards, blocks, lost: client.needsResync, unread: events.filter((e) => e.type === "ext.openai.unparsed") };
  }

  it("a call has its result at its own card; control: with an id that differs", async () => {
    for (const id of ["x", "y"]) {
      ran = [];
      expect(await handedOver([[pay(id, 1)], "Done."])).toMatchObject({ lost: false, unread: [], cards: [["transfer_to_B", true], ["pay", true]] });
      expect(ran).toEqual([1]);
    }
  });

  it("so has a second handoff", async () => {
    expect(await handedOver([[named("x", "transfer_to_C")], "Done."])).toMatchObject({ lost: false, unread: [], cards: [["transfer_to_B", true], ["transfer_to_C", true]] });
  });

  it("a question is on the card of its call, and the converter lists it under the same id", async () => {
    const { stream, events, blocks } = await handedOver([[pay("x", 1)]], true);
    const [ask] = events.flatMap((e) => (e.type === "hitl.ask" ? [e] : []));
    expect(blocks.find((b) => b.type === "tool-call" && b.toolCallId === ask?.toolCallId)).toMatchObject({ name: "pay" });
    expect(createOpenaiInput().openAsks(stream.state).map((one) => one.ask.askId)).toEqual([ask?.askId]);
    expect(ran).toEqual([]);
  });

  it("OpenAI's own shell, on made-up run-items", () => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const said = (name: string, rawItem: object, more: object = {}) => toJsonValue({ type: "run_item_stream_event", name, item: { type: "x", rawItem, ...more } });
    const shell = { type: "shell_call", id: "sh_1", callId: "x", status: "completed", action: { commands: ["ls"] } };
    const events = [
      said("handoff_requested", { type: "function_call", id: "f", callId: "x", name: "transfer_to_B", arguments: "{}", status: "completed" }, { agent: { name: "A" } }),
      said("handoff_occurred", { type: "function_call_result", callId: "x", name: "transfer_to_B", status: "completed", output: "ok" }, { sourceAgent: { name: "A" }, targetAgent: { name: "B" } }),
      said("tool_called", shell),
      said("tool_output", { type: "shell_call_output", callId: "x", output: [{ stdout: "o", stderr: "", outcome: { type: "exit", exitCode: 0 } }] }, { output: "o" }),
    ].flatMap((e) => n.push(e));
    const [start] = events.flatMap((e) => (e.type === "tool.start" ? [e.toolCallId] : []));
    expect(start).not.toBe("x");
    expect(events.flatMap((e) => (e.type === "tool.done" ? [e.toolCallId] : []))).toEqual(["x", start]);
  });
});

it("a question's `toolCallId` is the id of the card that it is about, in the stream and in the list", async () => {
  const agent: AnyAgent = new Agent({ name: "A", model: model([[same(), same()]]), tools: [tool({ name: "pay", description: "d", parameters: z.object({ n: z.number() }), needsApproval: true, execute: async () => "R" })] });
  const stream = await new Runner({ tracingDisabled: true }).run(agent, "x", { stream: true });
  const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
  const events: AgEvent[] = [];
  for await (const e of stream) events.push(...n.push(toJsonValue(e)));
  await stream.completed;
  const [listed] = createOpenaiInput().openAsks(stream.state).map(({ ask }) => ask);
  expect(events.flatMap((e) => (e.type === "hitl.ask" ? [[e.askId, e.toolCallId]] : []))).toEqual([[listed?.askId, "call_1"]]);
  expect(n.push({ type: OPENAI_HOST_ASK, ask: listed }).some((e) => e.type === "hitl.ask")).toBe(false);
  expect(events.some((e) => e.type === "tool.start" && e.toolCallId === "call_1")).toBe(true);
});

it("a listed item that comes twice is one call", () => {
  const n = createOpenaiNormalizer({ invokeId: "i" });
  const raw = (event: object) => toJsonValue({ type: "raw_model_stream_event", data: { type: "model", event } });
  const { callId, ...call } = same();
  const added = raw({ type: "response.output_item.added", output_index: 0, item: { ...call, call_id: callId, arguments: "" } });
  const events = [raw({ type: "response.created", response: { id: "r" } }), added, added].flatMap((e) => n.push(e));
  expect(events.filter((e) => e.type === "tool.start")).toHaveLength(1);
});
