// Estimates of the thinking: the first at once, then one for every so many tokens, and the last when the thinking ends.
import type { AgEvent, JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const frame = (type: string, more: Json): Json => ({ type, uuid: "u1", session_id: "s1", parent_tool_use_id: null, ...more });
const estimate = (total: JsonValue): Json => frame("system", { subtype: "thinking_tokens", estimated_tokens: total, estimated_tokens_delta: 1 });
const usage = { input_tokens: 1, output_tokens: 1 };
const thinking = (id = "m1", parent: string | null = null): Json => ({ ...frame("assistant", { message: { id, type: "message", role: "assistant", model: "m", content: [{ type: "thinking", thinking: "x", signature: "s" }], stop_reason: null, usage } }), parent_tool_use_id: parent });
const stream = (event: Json): Json => frame("stream_event", { event });
const piece = stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "x" } });
const result = frame("result", { subtype: "success", is_error: false, result: "r", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] });

/** The totals that each push let go, and the flush. */
function totals(frames: readonly JsonValue[]): JsonValue[][] {
  const n = createClaudeNormalizer({ invokeId: "i" });
  const all: AgEvent[] = [];
  const read = (evs: AgEvent[]): JsonValue[] => {
    all.push(...evs);
    return evs.flatMap((e) => {
      if (e.type !== "ext.anthropic.frame" || !("kind" in e) || e.kind !== "thinking_tokens" || typeof e.frame !== "object" || e.frame === null || Array.isArray(e.frame)) return [];
      expect(frames).toContainEqual(e.frame); // as Claude Code sent it
      return [e.frame["estimated_tokens"] ?? null];
    });
  };
  const out = [...frames.map((native) => read(n.push(native))), read(n.flush())];
  expect(all.map((e) => e.seq)).toEqual(all.map((_, i) => i));
  return out;
}

describe("the estimate of the thinking", () => {
  it("the first goes at once, then one for every 250 tokens, and the last when the message comes", () => {
    expect(totals([estimate(1), estimate(2), estimate(250), estimate(251), estimate(300), estimate(500), estimate(501), estimate(502), thinking()])).toEqual([[1], [], [], [251], [], [], [501], [], [502], []]);
  });
  it("a piece of thinking lets none go, and the end of its block the last one", () => {
    expect(totals([estimate(1), estimate(2), piece, estimate(3), piece, stream({ type: "content_block_stop", index: 0 })])).toEqual([[1], [], [], [], [], [3], []]);
  });
  it("the last is never lost: the result, or the end of the stream; and none goes twice", () => {
    expect(totals([estimate(1), estimate(2), result])).toEqual([[1], [], [2], []]);
    expect(totals([estimate(1), estimate(2)])).toEqual([[1], [], [2]]);
    expect(totals([estimate(1), estimate(400), result])).toEqual([[1], [400], [], []]);
  });
  it("each stretch of thinking begins anew, also where nothing stands between two", () => {
    expect(totals([estimate(50), estimate(200), thinking(), estimate(50), estimate(90), thinking("m2")])).toEqual([[50], [], [200], [50], [], [90], []]);
    expect(totals([estimate(50), estimate(200), estimate(7), estimate(9), result])).toEqual([[50], [], [200, 7], [], [9], []]);
  });
  it("a subagent's message does not end the thinking", () => {
    expect(totals([estimate(1), estimate(2), thinking("m2", "t1"), thinking()])).toEqual([[1], [], [], [2], []]);
  });
  it("a total that is no number holds nothing back", () => {
    expect(totals([estimate("a"), estimate(null), estimate(3), estimate(4)])).toEqual([["a"], [null], [3], [], [4]]);
  });
  it("a frame that throws when it is read does not throw out of push", () => {
    const bad = { get type() { throw new Error("x"); } };
    expect(createClaudeNormalizer().push(bad)).toHaveLength(1);
  });
});
