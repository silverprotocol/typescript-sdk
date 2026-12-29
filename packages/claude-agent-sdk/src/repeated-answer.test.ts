// The run's result repeats the text of its last message; the turn goes without the copy.
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@silverprotocol/core";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const frame = (type: string, more: Json): Json => ({ type, uuid: "u1", session_id: "s1", parent_tool_use_id: null, ...more });
const usage = { input_tokens: 1, output_tokens: 1 };
const says = (id: string, ...texts: string[]): Json => frame("assistant", { message: { id, type: "message", role: "assistant", model: "m", content: texts.map((text) => ({ type: "text", text })), stop_reason: null, usage } });
const inside = (id: string, text: string): Json => ({ ...says(id, text), parent_tool_use_id: "t1" });
const result = (text: string, more: Json = {}): Json => frame("result", { subtype: "success", is_error: false, result: text, stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
const outcomes = (...frames: Json[]) => {
  const n = createClaudeNormalizer({ carryErrorText: true });
  return [...frames.flatMap((f) => n.push(f)), ...n.flush()].flatMap((e) => (e.type === "turn.done" ? [e.outcome] : []));
};

describe("the result of a turn", () => {
  it("is left out when it repeats the last message", () => {
    expect(outcomes(says("m1", "hi"), result("hi"))).toEqual([{ type: "success" }]);
    expect(outcomes(says("m1", "first"), says("m2", "last"), result("last"))).toEqual([{ type: "success" }]);
    expect(outcomes(says("m1", "one", "two"), result("onetwo"))).toEqual([{ type: "success" }]);
    expect(outcomes(says("m1", "one", "two"), result("one\n\ntwo"))).toEqual([{ type: "success" }]);
  });
  it("stays when it is anything else", () => {
    expect(outcomes(says("m1", "first"), says("m2", "last"), result("first"))).toEqual([{ type: "success", result: "first" }]);
    expect(outcomes(says("m1", "hi"), result("hi."))).toEqual([{ type: "success", result: "hi." }]);
    expect(outcomes(says("m1", "one", "two"), result("two"))).toEqual([{ type: "success", result: "two" }]);
    expect(outcomes(result("words in no message"))).toEqual([{ type: "success", result: "words in no message" }]);
    expect(outcomes(says("m1", ""), result(""))).toEqual([{ type: "success", result: "" }]);
  });
  it("a structured value stays, also one that is a text", () => {
    expect(outcomes(says("m1", "{}"), result("{}", { structured_output: { a: 1 } }))).toEqual([{ type: "success", result: { a: 1 } }]);
    expect(outcomes(says("m1", "x"), result("x", { structured_output: "y" }))).toEqual([{ type: "success", result: "y" }]);
  });
  it("a subagent's message is not the run's last one, and each run has its own", () => {
    expect(outcomes(says("m1", "hi"), inside("m2", "other"), result("hi")).at(-1)).toEqual({ type: "success" });
    expect(outcomes(says("m1", "hi"), inside("m2", "other"), result("other")).at(-1)).toEqual({ type: "success", result: "other" });
    expect(outcomes(says("m1", "hi"), result("hi"), result("hi")).at(-1)).toEqual({ type: "success", result: "hi" });
  });
});
