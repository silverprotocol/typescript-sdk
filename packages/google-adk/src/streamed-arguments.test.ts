/**
 * A call whose arguments stream. ADK does it for a model on Google's Agent Platform, with its switch
 * ADK_ENABLE_PROGRESSIVE_SSE_STREAMING. The events have the form that ADK 2.7.0 gave in a run with a scripted model.
 */
import { AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (part: Obj, more: Obj = {}): Obj => ({ invocationId: "i", author: "a", partial: true, content: { role: "model", parts: [part] }, ...more });
const piece = (functionCall: Obj, more: Obj = {}): Obj => ev({ functionCall, ...more });
const args = { city: "Turin", days: 3 };
const pieces: Obj[] = [
  piece({ name: "weather", willContinue: true, id: "c1" }, { thoughtSignature: "U0lH" }),
  piece({ partialArgs: [{ jsonPath: "$.city", stringValue: "Tu", willContinue: true }], willContinue: true, id: "x2" }),
  piece({ partialArgs: [{ jsonPath: "$.city", stringValue: "rin" }], willContinue: true, id: "x3" }),
  piece({ partialArgs: [{ jsonPath: "$.days", numberValue: 3 }], willContinue: true, id: "x4" }),
  piece({ id: "x5" }),
];
const whole = ev({ functionCall: { name: "weather", args, id: "c1" }, thoughtSignature: "U0lH" }, { partial: false });
const result: Obj = { invocationId: "i", author: "a", content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "weather", response: { ok: true } } }] } };
const answer = ev({ text: "Sunny." }, { partial: false, turnComplete: true, finishReason: "STOP" });

function drive(natives: Obj[]): AgEvent[] {
  const n = createAdkNormalizer({ invokeId: "v" });
  const out = [...natives.flatMap((native) => n.push(structuredClone(native))), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  expect(reduce(out).needsResync).toBe(false);
  return out;
}

describe("a call whose arguments stream", () => {
  it("comes once, whole, with the arguments that ran", () => {
    const out = drive([...pieces, whole, result, answer]);
    expect(out.flatMap((e) => (e.type.startsWith("tool.") ? [e.type] : []))).toEqual(["tool.start", "tool.args.delta", "tool.args.assembled", "tool.done"]);
    expect(out.find((e) => e.type === "tool.args.assembled")).toMatchObject({ toolCallId: "c1", input: args, signature: "U0lH" });
    // No piece goes out raw, nor anything of a call that the stream cut: ADK ran nothing of it.
    expect(drive(pieces).filter((e) => e.type.startsWith("tool.") || e.type === "content.block")).toEqual([]);
    expect(drive(pieces).at(-1)).toMatchObject({ type: "turn.abort", reason: "stream-truncated" }); // that says that the stream ended early
    expect(out.filter((e) => e.type === "content.block")).toEqual([]);
    const blocks = reduce(out).result.messages.flatMap((m) => m.content);
    expect(blocks).toMatchObject([{ type: "tool-call", name: "weather", input: args }, { type: "tool-result" }, { type: "text" }]);
  });

  it("control: a whole call that comes in a partial event keeps its arguments, and one without a name is told", () => {
    const early = ev({ functionCall: { name: "weather", args, id: "c1" } });
    expect(drive([early, whole, result, answer]).find((e) => e.type === "tool.args.assembled")).toMatchObject({ input: args });
    expect(drive([piece({ id: "x" })]).filter((e) => e.type === "content.block")).toHaveLength(1);
  });
});
