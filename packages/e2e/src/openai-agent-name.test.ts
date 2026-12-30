/**
 * Whose answer is it? With the real Agents SDK and a scripted model: the agent that took over is
 * named on its messages; the agent that began the run is from its second message on, because the SDK names it too late.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Agent, run, setTracingDisabled, tool, type RunStreamEvent } from "@openai/agents";
import { type AgEvent, Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";

setTracingDisabled(true);

type Item = { [k: string]: unknown };
type Model = Exclude<ConstructorParameters<typeof Agent>[0]["model"], string | undefined>;
const says = (text: string): Item => ({ type: "message", id: `m_${text}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] });
const hands = (to: string): Item => ({ type: "function_call", id: `fc_${to}`, callId: `c_${to}`, name: `transfer_to_${to}`, arguments: "{}", status: "completed" });

/** A model that gives one of `replies` after the other. */
function model(...replies: Item[][]): Model {
  let count = 0;
  return {
    getResponse: () => Promise.reject(new Error("not streamed")),
    async *getStreamedResponse() {
      const id = `r${++count}`;
      yield { type: "response_started" };
      const output = replies.shift() ?? [];
      yield { type: "response_done", response: { id, output, usage: { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2, inputTokensDetails: {}, outputTokensDetails: {} } } };
    },
  } as unknown as Model;
}

async function speakers(agent: Agent): Promise<{ natives: RunStreamEvent[]; events: AgEvent[]; said: [string | undefined, string][] }> {
  const stream = await run(agent, "x", { stream: true });
  const n = createOpenaiNormalizer({ invokeId: "i" });
  const natives: RunStreamEvent[] = [];
  const events: AgEvent[] = [];
  for await (const e of stream) {
    natives.push(e);
    events.push(...n.push(e as never));
  }
  await stream.completed;
  events.push(...n.flush());
  const r = new Reducer();
  for (const e of events) r.push(e);
  expect(r.needsResync).toBe(false);
  const said = r.result().messages.flatMap((m): [string | undefined, string][] => (m.role === "assistant" ? m.content.flatMap((c): [string | undefined, string][] => (c.type === "text" ? [[m.agentName, c.text]] : [])) : []));
  return { natives, events, said };
}

describe("the agent's name on a message", () => {
  it("is there for every agent that took over, and not for the first one", async () => {
    const m = model([says("one"), hands("Second")], [says("two"), hands("Third")], [says("three")]);
    const third = new Agent({ name: "Third", instructions: "PRIVATE", model: m });
    const second = new Agent({ name: "Second", instructions: "PRIVATE", model: m, handoffs: [third] });
    const { natives, events, said } = await speakers(new Agent({ name: "First", instructions: "PRIVATE", model: m, handoffs: [second] }));
    expect(said).toEqual([[undefined, "one"], ["Second", "two"], ["Third", "three"]]);
    // The SDK's event is used up, and nothing else of the agent goes out.
    expect(natives.filter((e) => e.type === "agent_updated_stream_event")).toHaveLength(2);
    expect(events.filter((e) => e.type.startsWith("ext."))).toEqual([]);
    expect(JSON.stringify(events)).not.toContain("PRIVATE");
  });

  const uses = (): Item => ({ type: "function_call", id: "fc_t", callId: "c_t", name: "t", arguments: "{}", status: "completed" });
  const t = tool({ name: "t", description: "d", parameters: z.object({}), execute: async () => "R" });

  it("the agent that begins has it from its second message on, and an agent that takes over has its own", async () => {
    expect((await speakers(new Agent({ name: "First", instructions: "PRIVATE", model: model([says("one"), uses()], [says("two")]), tools: [t] }))).said).toEqual([[undefined, "one"], ["First", "two"]]);
    const m = model([says("one"), uses()], [says("two"), hands("Second")], [says("three"), uses()], [says("four")]);
    const second = new Agent({ name: "Second", model: m, tools: [t] });
    const { said, events } = await speakers(new Agent({ name: "First", instructions: "PRIVATE", model: m, tools: [t], handoffs: [second] }));
    expect(said).toEqual([[undefined, "one"], ["First", "two"], ["Second", "three"], ["Second", "four"]]);
    expect(JSON.stringify(events)).not.toContain("PRIVATE");
  });

  it("in a run that goes on after an approval, the first message has it", async () => {
    const asks = tool({ name: "t", description: "d", parameters: z.object({}), needsApproval: true, execute: async () => "R" });
    const agent = new Agent({ name: "First", model: model([says("one"), uses()], [says("two")]), tools: [asks] });
    const first = await run(agent, "x", { stream: true });
    for await (const _ of first);
    await first.completed;
    first.state.approve(first.interruptions[0]!);
    const n = createOpenaiNormalizer({ invokeId: "i2" });
    const events: AgEvent[] = [];
    for await (const e of await run(agent, first.state, { stream: true })) events.push(...n.push(e as never));
    expect([...events, ...n.flush()].flatMap((e) => (e.type === "message.start" && e.role === "assistant" ? [e.agentName] : []))).toEqual(["First"]);
  });

  it("the SDK doesn't name the first agent before its reply", async () => {
    const { natives, said } = await speakers(new Agent({ name: "First", model: model([says("one")]) }));
    expect(said).toEqual([[undefined, "one"]]);
    expect(natives.some((e) => e.type === "agent_updated_stream_event")).toBe(false);
    const reply = natives.findIndex((e) => e.type === "raw_model_stream_event");
    const named = natives.findIndex((e) => JSON.stringify(e).includes('"First"'));
    expect(named).toBeGreaterThan(reply);
  });
});
