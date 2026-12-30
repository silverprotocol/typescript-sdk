// What a run used that failed without a result: its turn's close has the sum of its replies and of what the app's event reports.
import { type AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { CLAUDE_HOST_ERROR_TYPE, createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const frame = (type: string, more: Json): Json => ({ type, uuid: `u-${type}`, session_id: "s1", parent_tool_use_id: null, ...more });
const used = (input: number, output: number): Json => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 });
const says = (id: string, usage: Json, more: Json = {}): Json => frame("assistant", { message: { id, type: "message", role: "assistant", model: "m", content: [{ type: "text", text: id }], stop_reason: null, usage }, ...more });
const piece = (event: Json): Json => frame("stream_event", { event });
/** A reply that came in pieces: only then the count of its output is known. */
const streams = (id: string, input: number, output: number): Json[] => [
  piece({ type: "message_start", message: { id, type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: used(input, 1) } }),
  piece({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  piece({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: id } }),
  piece({ type: "content_block_stop", index: 0 }),
  says(id, used(input, 1)),
  piece({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: output } }),
  piece({ type: "message_stop" }),
];
const ends = (more: Json = {}): Json => frame("result", { subtype: "success", is_error: false, num_turns: 1, result: "", stop_reason: "end_turn", usage: used(10, 5), modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
const failed = (usage?: JsonValue): Json => ({ type: CLAUDE_HOST_ERROR_TYPE, code: "run_failed", message: "The run failed.", ...(usage !== undefined ? { usage } : {}) });
const REPORTED = { inputTokens: 100, outputTokens: 20 };
function run(frames: readonly Json[], options: { carryCost?: boolean } = {}): AgEvent[] {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const events = [...frames.flatMap((one) => n.push(one)), ...n.flush()];
  const reducer = new Reducer();
  for (const one of events) reducer.push(one);
  expect(reducer.needsResync).toBe(false);
  return events;
}
const closes = (frames: readonly Json[], options = {}): unknown[] => run(frames, options).flatMap((e) => (e.type === "turn.error" || e.type === "turn.done" ? [e.usage] : []));

describe("the usage of a run that threw", () => {
  it("is what its replies used and what the app's event reports", () => {
    expect(closes([...streams("m1", 10, 5), ...streams("m2", 7, 4), failed(REPORTED)])).toEqual([{ inputTokens: 127, outputTokens: 29, cacheReadTokens: 6, cacheWriteTokens: 4, cumulative: false }]);
  });
  it("is that of its replies alone where the event reports none", () => {
    expect(closes([...streams("m1", 10, 5), ...streams("m2", 7, 4), failed()])).toEqual([{ inputTokens: 27, outputTokens: 9, cacheReadTokens: 6, cacheWriteTokens: 4, cumulative: false }]);
  });
  it("is the event's alone where the run had no reply, also after an earlier run", () => {
    expect(closes([failed(REPORTED)])).toEqual([{ ...REPORTED, cumulative: false }]);
    expect(closes([...streams("m1", 10, 5), ends(), failed(REPORTED)]).at(-1)).toEqual({ ...REPORTED, cumulative: false });
    expect(closes([failed()])).toEqual([undefined]);
  });
  it("leaves out a count that not every reply gives: without pieces the output isn't known", () => {
    expect(closes([...streams("m1", 10, 5), says("m2", used(7, 1)), failed(REPORTED)])).toEqual([{ inputTokens: 127, cacheReadTokens: 6, cacheWriteTokens: 4, cumulative: false }]);
  });
  it("with a reply that broke off has its input, and the output only where the app's event tells the rest", () => {
    const broken = streams("m2", 7, 4).slice(0, 3);
    const cache = (n: number) => ({ cacheReadTokens: 3 * n, cacheWriteTokens: 2 * n, cumulative: false });
    expect(closes([...broken, failed()])).toEqual([{ inputTokens: 12, ...cache(1) }]);
    expect(closes([...streams("m1", 10, 5), ...broken, failed()])).toEqual([{ inputTokens: 27, ...cache(2) }]);
    expect(closes([...streams("m1", 10, 5), ...broken, failed(REPORTED)])).toEqual([{ inputTokens: 127, outputTokens: 25, ...cache(2) }]);
    expect(closes([...streams("m1", 10, 5), ...broken, failed({ inputTokens: 1 })])).toEqual([{ inputTokens: 28, ...cache(2) }]);
    expect(closes([...broken, failed({ outputTokens: 20, costUsd: 0.5, totalTokens: 30 })], { carryCost: true })).toEqual([{ inputTokens: 12, outputTokens: 20, costUsd: 0.5, ...cache(1) }]);
  });
  it("counts nothing twice: a reply in several messages, a subagent's, and a run that failed by its own result", () => {
    expect(closes([says("m1", used(10, 1)), says("m1", used(10, 1)), says("m1", used(10, 1)), failed()])).toEqual([{ inputTokens: 15, cacheReadTokens: 3, cacheWriteTokens: 2, cumulative: false }]);
    const call = frame("assistant", { message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id: "t1", name: "Agent", input: {} }], stop_reason: null, usage: used(10, 1) } });
    expect(closes([call, says("sub", used(500, 1), { parent_tool_use_id: "t1" }), failed()]).at(-1)).toMatchObject({ inputTokens: 15 });
    const events = run([...streams("m1", 10, 5), ends({ subtype: "error_during_execution", is_error: true, errors: ["x"] }), failed({ inputTokens: 15, outputTokens: 5 })]);
    expect(events.flatMap((e) => (e.type === "turn.error" ? [e.usage] : []))).toMatchObject([{ inputTokens: 15, outputTokens: 5 }]);
    expect(events.at(-1)).toMatchObject({ type: "ext.anthropic.frame", frame: { usage: { inputTokens: 15, outputTokens: 5 } } });
  });
  it("starts again with the next run of the session", () => {
    expect(closes([...streams("m1", 10, 5), ends(), ...streams("m2", 7, 4), failed()]).at(-1)).toMatchObject({ inputTokens: 12, outputTokens: 4 });
  });
  it("has an amount of money only where the app asked for it", () => {
    const cost = { ...REPORTED, costUsd: 0.5 };
    expect(closes([failed(cost)])).toEqual([{ ...REPORTED, cumulative: false }]);
    expect(closes([failed(cost)], { carryCost: true })).toEqual([{ ...cost, cumulative: false }]);
    const after = [...streams("m1", 10, 5), ends({ subtype: "error_during_execution", is_error: true, errors: ["x"] }), failed(cost)];
    expect(JSON.stringify(run(after).at(-1))).not.toContain("costUsd");
  });
  it("in another form is left out, and the output says so", () => {
    const events = run([failed({ inputTokens: "many" })]);
    expect(events.find((e) => e.type === "ext.anthropic.unparsed")).toMatchObject({ unit: "member", reason: "malformed", name: "usage" });
    expect(events.find((e) => e.type === "turn.error")).toMatchObject({ code: "run_failed", message: "The run failed." });
  });
});
