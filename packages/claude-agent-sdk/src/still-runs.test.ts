// What still runs in the background, for a report on an input. Claude Code names it in a list of its own.
import { AgInputStanding, HOST_INPUT_REPORT, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const system = (subtype: string, more: Json): Json => ({ type: "system", subtype, uuid: "u", session_id: "s", ...more });
const started = (task: string, call?: string): Json => system("task_started", { task_id: task, description: "d", ...(call !== undefined ? { tool_use_id: call } : {}) });
const list = (...tasks: Json[]): Json => system("background_tasks_changed", { tasks });
const usage = { input_tokens: 1, output_tokens: 1 };
const RUN: Json[] = [
  { type: "assistant", uuid: "u1", session_id: "s", parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "x" }], stop_reason: "end_turn", usage } },
  { type: "result", uuid: "u2", session_id: "s", subtype: "success", is_error: false, num_turns: 1, result: "x", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] },
];
const after = (...natives: unknown[]) => {
  const n = createClaudeNormalizer({ invokeId: "i", threadId: "T" });
  for (const native of natives) n.push(native);
  return n;
};

describe("stillRuns", () => {
  it("names the work of the last list, with the call that started it", () => {
    const n = after(...RUN, started("k1", "t1"), started("k2"), list({ task_id: "k1" }, { task_id: "k2" }));
    expect(n.stillRuns()).toEqual([{ id: "k1", toolCallId: "t1" }, { id: "k2" }]);
    n.push(list({ task_id: "k2" }));
    expect(n.stillRuns()).toEqual([{ id: "k2" }]);
    const input = { inputId: "in", reportNumber: 1, running: n.stillRuns() };
    expect(AgInputStanding.parse(input)).toEqual(input);
    expect(n.push({ type: HOST_INPUT_REPORT, inputs: [input] })).toMatchObject([{ type: "input.update", inputs: [input] }]);
  });
  it("gives an empty list only once the run has ended", () => {
    for (const natives of [[], [started("k1", "t1"), list({ task_id: "k1" }), list()]]) expect([after(...natives).stillRuns(), after(...natives).stillRuns(true)]).toEqual([undefined, []]);
  });
  it("says nothing of work that still stood in the list at the end, or of which there never was a list", () => {
    expect(after(started("k1"), list({ task_id: "k1" })).stillRuns(true)).toBeUndefined();
    expect(after(started("k1")).stillRuns(true)).toBeUndefined();
    expect(after(started("k1")).stillRuns()).toBeUndefined();
  });
  it("knows the end of work that Claude waited for, which stands in no list", () => {
    const ended = (task: string): Json => system("task_notification", { task_id: task, status: "completed", summary: "d", output_file: "" });
    const n = after(...RUN, started("k1", "t1"), started("k2", "t2"), ended("k1"));
    expect([n.stillRuns(), n.stillRuns(true)]).toEqual([undefined, undefined]);
    n.push(ended("k2"));
    expect([n.stillRuns(), n.stillRuns(true)]).toEqual([undefined, []]);
    n.push(started("k1", "t3"));
    expect(n.stillRuns(true)).toBeUndefined();
  });
  it("leaves out what Claude Code calls no activity, and what it can't read", () => {
    expect(after(list({ task_id: "k1", ambient: true }, { task_id: 7 }, { task_id: "k2" })).stillRuns()).toEqual([{ id: "k2" }]);
    const throws = { type: "system", get subtype(): string { throw new Error("late"); } };
    expect(after(list({ task_id: "k1" }), throws, null, list().subtype).stillRuns()).toEqual([{ id: "k1" }]);
  });
});
