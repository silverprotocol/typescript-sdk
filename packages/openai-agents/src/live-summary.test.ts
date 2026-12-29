/** The model's summary of its thinking reaches clients as it is written, and nothing of it twice. */
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const raw = (event: Json): Json => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const created = raw({ type: "response.created", response: { id: "r1" } });
const item = (summary: string[], more: Json = {}): Json => ({ type: "reasoning", id: "rs_1", summary: summary.map((text) => ({ type: "summary_text", text })), ...more });
const added = raw({ type: "response.output_item.added", item: { type: "reasoning", id: "rs_1", summary: [] } });
const delta = (text: JsonValue, summary_index: JsonValue = 0, item_id: JsonValue = "rs_1"): Json => raw({ type: "response.reasoning_summary_text.delta", item_id, output_index: 0, summary_index, delta: text });
const text = raw({ type: "response.output_text.delta", item_id: "m1", delta: "Hi" });
const completed = (...output: Json[]): Json => raw({ type: "response.completed", response: { id: "r1", status: "completed", output } });
const FINAL: Json = { encrypted_content: "ENC" };

function run(...natives: Json[]) {
  const n = createOpenaiNormalizer({ invokeId: "i" });
  const pushes = natives.map((e) => n.push(e));
  const events = [...pushes.flat(), ...n.flush()];
  const r = new Reducer();
  for (const e of events) {
    expect(AgEvent.safeParse(e).success).toBe(true);
    r.push(e);
  }
  expect(r.needsResync).toBe(false);
  const blocks = r.result().messages.flatMap((m) => m.content);
  return { pushes, events, thinking: blocks.find((b) => b.type === "reasoning"), order: blocks.map((b) => b.type), notices: events.filter((e) => e.type === "ext.openai.unparsed") };
}

describe("a summary that streams", () => {
  it("goes out with each piece, before the answer, and is stored once", () => {
    const { pushes, thinking, order, notices } = run(created, added, delta("Let me "), delta("see."), text, completed(item(["Let me see."], FINAL)));
    expect(pushes[2]).toMatchObject([{ type: "reasoning.delta", id: "rs_1", delta: "Let me ", partIndex: 0 }]);
    expect(pushes[5]?.filter((e) => e.type === "reasoning.delta")).toEqual([]);
    expect(thinking).toMatchObject({ text: "Let me see.", opaque: { value: "ENC" }, itemId: "rs_1" });
    expect(order).toEqual(["reasoning", "text"]);
    expect(notices).toEqual([]);
  });

  it("is the same as one that came whole at the end, in one part and in two", () => {
    for (const parts of [["one"], ["one", "two"]]) {
      const live = run(created, added, ...parts.flatMap((p, i) => [delta(p.slice(0, 1), i), delta(p.slice(1), i)]), completed(item(parts, FINAL)));
      const whole = run(created, added, completed(item(parts, FINAL)));
      expect(live.thinking).toEqual(whole.thinking);
    }
  });

  it("what did not stream is added at the end", () => {
    expect(run(created, added, delta("Let "), completed(item(["Let me see.", "More."]))).thinking).toEqual(run(created, added, completed(item(["Let me see.", "More."]))).thinking);
  });

  it("a final text that differs is named; clients keep what they have", () => {
    const { thinking, notices } = run(created, added, delta("Hello"), completed(item(["Bye"])));
    expect(thinking).toMatchObject({ text: "Hello" });
    expect(notices).toMatchObject([{ unit: "part", reason: "unplaced", name: "summary_text" }]);
  });

  it("a stream that is cut keeps what came", () => {
    expect(run(created, added, delta("Let me ")).thinking).toMatchObject({ text: "Let me " });
  });

  it("with full reasoning beside it, the full text stays out as before", () => {
    const { events, thinking } = run(created, added, delta("Sum"), completed(item(["Sum"], { content: [{ type: "reasoning_text", text: "FULL" }] })));
    expect(JSON.stringify(events)).not.toContain("FULL");
    expect(thinking).toMatchObject({ text: "Sum", providerMetadata: { reasoningText: "omitted" } });
  });

  it("a piece for a block that is not open, or with a wrong value, adds nothing", () => {
    for (const odd of [delta("x", 0, "rs_9"), delta(""), delta(7), delta("x", 0, null)]) expect(run(created, added, odd, completed(item(["S"]))).thinking).toMatchObject({ text: "S" });
    expect(run(created, added, delta("S", "a"), completed(item(["S"]))).thinking).toMatchObject({ text: "S" });
  });
});
