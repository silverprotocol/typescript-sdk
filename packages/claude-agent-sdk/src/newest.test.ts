// What the package remembers of a run has a limit, and forgetting changes nothing a client can see.
import { describe, expect, it } from "vitest";
import { type JsonValue, Reducer, UnsupportedOptionError } from "@silverprotocol/core";
import { createClaudeNormalizer } from "./index.js";
import { forgetOldest, KEPT } from "./newest.js";

describe("forgetting the oldest", () => {
  it("keeps the newest, and what is open", () => {
    const kept = new Set([1, 2, 3, 4, 5]);
    forgetOldest(kept, 3);
    expect([...kept]).toEqual([3, 4, 5]);
    forgetOldest(kept, 1, (n) => n === 3);
    expect([...kept]).toEqual([3]);
    const all = new Map([[1, "a"], [2, "b"]]);
    forgetOldest(all, 0, () => true);
    expect(all.size).toBe(2);
  });
});

type Json = { [k: string]: JsonValue };
const usage = { input_tokens: 1, output_tokens: 1 };
const frame = (type: string, uuid: string, more: Json): Json => ({ type, uuid, session_id: "s1", parent_tool_use_id: null, ...more });
const says = (id: string, content: JsonValue[], more: Json = {}): Json => frame("assistant", `u-${id}`, { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage }, ...more });
const result = (n: number | string, more: Json = {}): Json => frame("result", `r-${n}`, { subtype: "success", is_error: false, result: "r", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
const call = (id: string, name: string): Json => ({ type: "tool_use", id, name, input: {} });
const answer = (id: string, more: Json = {}): Json => frame("user", `a-${id}`, { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] }, ...more });

/** More turns than are remembered, each with a subagent of its own. */
function long(between: (n: number) => Json[] = () => []): Json[] {
  return Array.from({ length: KEPT + 10 }, (_, n) => [says(`m${n}`, [call(`t${n}`, "Agent")]), says(`s${n}`, [{ type: "text", text: "x" }], { parent_tool_use_id: `t${n}` }), answer(`t${n}`), ...between(n), result(n)]).flat();
}

describe("a run longer than what is remembered", () => {
  it("a late message of a forgotten subagent, and a late refusal, still leave the stream in order", { timeout: 60_000 }, () => {
    const n = createClaudeNormalizer({ invokeId: "i" });
    const fold = new Reducer();
    const push = (native: Json) => {
      const events = n.push(native);
      for (const e of events) fold.push(e);
      return events;
    };
    push(says("early", [call("open", "Bash")]));
    push(result("early"));
    for (const native of long()) push(native);
    push(says("last", [{ type: "text", text: "x" }]));
    push(says("late", [{ type: "text", text: "late" }], { parent_tool_use_id: "t0" }));
    const denied = push(result("last", { permission_denials: [{ tool_name: "Bash", tool_use_id: "open", tool_input: {} }] }));
    for (const e of n.flush()) fold.push(e);
    expect(denied.filter((e) => e.type === "tool.start")).toEqual([]);
    expect(denied.filter((e) => e.type === "tool.done")).toMatchObject([{ toolCallId: "open", outcome: "denied" }]);
    expect(fold.needsResync).toBe(false);
  });
});

describe("the option spares", () => {
  it("takes a whole number from 0 to 16, and nothing else", () => {
    for (const spares of [0, 2, 16]) expect(() => createClaudeNormalizer({ spares })).not.toThrow();
    for (const spares of [-1, 17, 1.5, NaN]) expect(() => createClaudeNormalizer({ spares })).toThrow(UnsupportedOptionError);
  });
  it("says how many unreadable events a very long run survives", { timeout: 60_000 }, () => {
    const survives = (spares: number): number => {
      const n = createClaudeNormalizer({ spares });
      for (const native of long().slice(0, 7_000)) n.push(native);
      let count = 0;
      const bad = { ...says("bad", []), message: { id: "bad", content: [{ type: "text", get text() { throw new Error("x"); } }] } };
      while (count < 10 && !n.push(bad).some((e) => e.type === "turn.abort") && n.push(says(`after${count}`, [{ type: "text", text: "x" }])).length > 0) count++;
      return count;
    };
    expect([survives(0), survives(3)]).toEqual([0, 3]);
  });
});
