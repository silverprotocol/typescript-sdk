/**
 * What the README says about a run that reaches its step limit, with the real Agents SDK and a
 * scripted model that calls its tool every time.
 */
import { describe, expect, it } from "vitest";
import { Agent, run, setTracingDisabled, tool } from "@openai/agents";
import { type AgEvent, Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { z } from "zod";

setTracingDisabled(true);

type Model = Exclude<ConstructorParameters<typeof Agent>[0]["model"], string | undefined>;
function loops(): Model {
  let count = 0;
  return {
    getResponse: () => Promise.reject(new Error("not streamed")),
    async *getStreamedResponse() {
      const id = ++count;
      yield { type: "response_started" };
      yield { type: "response_done", response: { id: `r${id}`, output: [{ type: "function_call", id: `f${id}`, callId: `c${id}`, name: "look_up", arguments: "{}", status: "completed" }], usage: { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2, inputTokensDetails: {}, outputTokensDetails: {} } } };
    },
  } as unknown as Model;
}
const agent = () => new Agent({ name: "A", model: loops(), tools: [tool({ name: "look_up", description: "d", parameters: z.object({}), execute: () => Promise.resolve("R") })] });

async function limited(answer?: string, says = false): Promise<{ events: AgEvent[]; final: unknown; thrown: boolean; answers: string[]; outcomes: unknown[] }> {
  const n = createOpenaiNormalizer({ invokeId: "i" });
  const events: AgEvent[] = [];
  const stream = await run(agent(), "x", { stream: true, maxTurns: 2, ...(answer !== undefined ? { errorHandlers: { maxTurns: () => ({ finalOutput: answer }) } } : {}) });
  let thrown = false;
  try {
    for await (const e of stream) events.push(...n.push(e as never));
    await stream.completed;
  } catch {
    thrown = true;
    events.push(...n.push({ type: "__host_error__", code: "step_limit", message: "It took too many steps." }));
  }
  if (says && !thrown) events.push(...n.push({ type: "__host_complete__", result: stream.finalOutput as never }));
  events.push(...n.flush());
  const r = new Reducer();
  for (const e of events) r.push(e);
  const answers = r.result().messages.flatMap((m) => m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])));
  return { events, final: thrown ? undefined : stream.finalOutput, thrown, answers, outcomes: r.result().turns.map((t) => t.outcome?.type) };
}

describe("a run that reaches its step limit", () => {
  it("with a handler: its answer is the last message of the run's turn, which the app's word closes", async () => {
    const { events, final, thrown, answers, outcomes } = await limited("That is all.", true);
    expect([thrown, final]).toEqual([false, "That is all."]);
    expect(answers).toEqual(["That is all."]);
    expect(events.filter((e) => e.type === "text.start")).toMatchObject([{ providerMetadata: { type: "synthesized" } }]);
    expect(outcomes).toEqual(["success"]);
  });

  it("with a handler and no word from the app: the answer is there, and the turn reads as cut off", async () => {
    const { answers, outcomes } = await limited("That is all.");
    expect(answers).toEqual(["That is all."]);
    expect(outcomes).toEqual(["aborted"]);
  });

  it("without one: the SDK throws, and the one turn closes with the app's error", async () => {
    const { thrown, outcomes } = await limited();
    expect(thrown).toBe(true);
    expect(outcomes).toEqual(["error"]);
  });
});
