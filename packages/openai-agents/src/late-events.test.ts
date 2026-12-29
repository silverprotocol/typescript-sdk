/**
 * An event that comes too late is only named: OpenAI repeats the request's settings in the events
 * of a reply, and none of them goes to a client.
 */
import { describe, expect, it } from "vitest";
import { type AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };

const MARK = "PLANTED";
/** What a reply repeats of its request, each with the mark. */
const SETTINGS: Json = {
  instructions: `You are ${MARK}`,
  tools: [{ type: "function", name: "f", description: MARK, parameters: { type: "object", properties: { a: { description: MARK } } } }, { type: "mcp", server_label: MARK, server_description: MARK }],
  metadata: { customer: MARK }, prompt: { id: MARK, variables: { a: MARK } }, user: MARK, safety_identifier: MARK, prompt_cache_key: MARK, temperature: 0.123, reasoning: { effort: MARK },
};
const sdk = (data: Json): Json => ({ type: "raw_model_stream_event", data });
const api = (type: string, response: Json): Json => sdk({ type: "model", event: { type, response: { ...SETTINGS, ...response } } });
const message = { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] };
const text = sdk({ type: "model", event: { type: "response.output_text.delta", item_id: "m1", delta: "Hello" } });
const reply = [api("response.created", { id: "r1" }), api("response.in_progress", { id: "r1" }), text, api("response.completed", { id: "r1", output: [message] })];
/** The reply as the SDK gives it for any model. */
const shown = sdk({ type: "response_done", response: { id: "r1", output: [message], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, providerData: SETTINGS } });
const stop: Json = { type: "__host_cancelled__" };

function run(natives: Json[]): { events: AgEvent[]; named: unknown[]; text: string } {
  // Also with the original asked for: what the request held never goes out.
  runWith(natives, true);
  return runWith(natives, false);
}
function runWith(natives: Json[], carryOriginal: boolean): { events: AgEvent[]; named: unknown[]; text: string } {
  const n = createOpenaiNormalizer({ invokeId: "i", carryOriginal });
  const events = [...natives.flatMap((native) => n.push(native)), ...n.flush()];
  const view = new Reducer();
  for (const event of events) view.push(event);
  const all = JSON.stringify([events, view.result()]);
  // The control: what is pushed does hold every setting.
  expect(JSON.stringify(natives)).toContain(MARK);
  expect(all).not.toContain(MARK);
  expect(all).not.toContain("0.123");
  return { events, named: events.flatMap((e) => (e.type === "ext.openai.unparsed" ? [[Reflect.get(e, "reason"), Reflect.get(e, "name")]] : [])), text: events.flatMap((e) => (e.type === "text.delta" ? [e.delta] : [])).join("") };
}

describe("the settings of a request that a reply repeats", () => {
  it("in its place: they are not read", () => {
    expect(run(reply)).toMatchObject({ named: [], text: "Hello" });
  });

  it("after a stop: each event is named by its type", () => {
    const [first, ...rest] = reply;
    if (first === undefined) throw new Error("no reply");
    const { events, named, text: seen } = run([first, stop, ...rest, shown, { type: "run_item_stream_event", name: "tool_output", item: { rawItem: { type: "function_call_result", callId: "c", output: "LATE" } } }]);
    expect(named).toEqual([...Array.from({ length: 4 }, () => ["unplaced", "raw_model_stream_event"]), ["unplaced", "run_item_stream_event"]]);
    expect(seen).toBe("");
    expect(JSON.stringify(events)).not.toContain("LATE");
  });

  it("a late copy of a reply that clients have already: each event is named by its type", () => {
    expect(run([shown, ...reply])).toMatchObject({ named: [["unplaced", "response.created"], ["unplaced", "response.in_progress"], ["unplaced", "response.output_text.delta"], ["unplaced", "response.completed"]], text: "Hello" });
    expect(run([shown, shown])).toMatchObject({ named: [["unplaced", "response_done"]], text: "Hello" });
  });

  it("a late copy can hold one thing the client doesn't have, why the reply ended: it stays unknown", () => {
    const { events } = run([shown, api("response.incomplete", { id: "r1", output: [message], incomplete_details: { reason: "max_output_tokens" } })]);
    expect(events.filter((e) => e.type === "turn.done")).toMatchObject([{ finishReason: "unknown" }]);
  });
});
