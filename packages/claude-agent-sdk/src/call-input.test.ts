// The input of a call is the one that Claude Code asks about and runs, with partial messages as without.
// These messages are made, not recorded: their order and members are those that Claude Code was seen to send for a plan, SDK 0.2.76 to 0.3.358.
import { HOST_ASK, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const usage = { input_tokens: 1, output_tokens: 1 };
const base = { session_id: "s1", parent_tool_use_id: null };
const piece = (event: Json): Json => ({ type: "stream_event", uuid: "p", ...base, event });
const starts = piece({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage } });
const call = (id: string, input: JsonValue, name = "ExitPlanMode"): Json => ({ type: "tool_use", id, name, input });
const opens = (index: number, id: string): Json => piece({ type: "content_block_start", index, content_block: call(id, {}) });
const args = (index: number, text: JsonValue): Json => piece({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: text } });
const stops = (index: number): Json => piece({ type: "content_block_stop", index });
const says = (...content: Json[]): Json => ({ type: "assistant", uuid: "a", ...base, message: { id: "m1", type: "message", role: "assistant", model: "m", content, stop_reason: null, usage } });
const ends = [piece({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } }), piece({ type: "message_stop" })];
const parked = (id: string, input: Json): Json => ({ type: "result", subtype: "success", uuid: "r", session_id: "s1", is_error: false, num_turns: 1, result: "", stop_reason: "tool_deferred", usage, modelUsage: {}, permission_denials: [], deferred_tool_use: { id, name: "ExitPlanMode", input } });
const PLAN = { plan: "# Plan", planFilePath: "/srv/plans/a.md" };

function run(...natives: Json[]) {
  const n = createClaudeNormalizer({ invokeId: "i" });
  const events = [...natives.flatMap((one) => n.push(one)), ...n.flush()];
  const fold = new Reducer();
  for (const event of events) fold.push(event);
  expect(fold.needsResync).toBe(false);
  const stored = fold.result().messages.flatMap(({ content }) => content.flatMap((b) => (b.type === "tool-call" ? [[b.toolCallId, b.input]] : [])));
  return { events, inputs: events.flatMap((e) => (e.type === "tool.args.assembled" ? [[e.toolCallId, e.input]] : [])), stored };
}

describe("a call that Claude Code filled in", () => {
  it.each([["parked", [parked("t1", PLAN)]], ["live", []]])("%s: goes out once with the whole input, and is stored so", (_, end) => {
    const { events, inputs, stored } = run(starts, opens(0, "t1"), args(0, "{}"), says(call("t1", PLAN)), stops(0), ...ends, ...end);
    expect(inputs).toEqual([["t1", PLAN]]);
    expect(stored).toEqual([["t1", PLAN]]);
    expect(events.flatMap((e) => (e.type === "tool.args.delta" ? [e.delta] : [])).join("")).toBe("{}"); // the model's own pieces
    const asked = events.findIndex((e) => e.type === "hitl.ask");
    if (asked >= 0) expect(events.findIndex((e) => e.type === "tool.args.assembled")).toBeLessThan(asked);
  });
  it("goes out with the whole message, so before a question that is asked right after it, and the call's end adds nothing", () => {
    const n = createClaudeNormalizer({ invokeId: "i" });
    const push = (native: unknown): string[] => n.push(native).map((e) => e.type);
    for (const one of [starts, opens(0, "t1"), args(0, "{}")]) push(one);
    expect(push(says(call("t1", PLAN)))).toEqual(["tool.args.assembled"]);
    expect(push({ type: HOST_ASK, ask: { askId: "q", kind: "approval", toolCallId: "t1", duringRun: true } })).toEqual(["hitl.ask"]);
    expect(push(stops(0))).toEqual([]);
  });
  it("is there also when the run is cut right after the question", () => {
    const { inputs, stored } = run(starts, opens(0, "t1"), args(0, "{}"), says(call("t1", PLAN)), { type: HOST_ASK, ask: { askId: "q", kind: "approval", toolCallId: "t1", duringRun: true } });
    expect([inputs, stored]).toEqual([[["t1", PLAN]], [["t1", PLAN]]]);
  });
  it("what the model wrote itself gives way to it", () => {
    expect(run(starts, opens(0, "t1"), args(0, '{"plan":"OTHER"}'), says(call("t1", PLAN)), stops(0), ...ends).inputs).toEqual([["t1", PLAN]]);
  });
  it("each of several calls has its own", () => {
    const [a, b] = [{ command: "ls" }, { file_path: "b.txt", replace_all: false }];
    const { inputs } = run(starts, opens(0, "t1"), args(0, '{"command":"cd /x && ls"}'), says(call("t1", a, "Bash")), stops(0), opens(1, "t2"), args(1, '{"file_path":"b.txt"}'), says(call("t2", b, "Edit")), stops(1), ...ends);
    expect(inputs).toEqual([["t1", a], ["t2", b]]);
  });
});

describe("where the whole message doesn't give it", () => {
  it("the pieces do: none came before the end of the call, or it names another call", () => {
    for (const between of [[], [says(call("t9", PLAN))]]) expect(run(starts, opens(0, "t1"), args(0, '{"a":1}'), ...between, stops(0), ...ends).inputs).toContainEqual(["t1", { a: 1 }]);
  });
  it("Claude Code's mark for arguments that broke off is no input", () => {
    const { inputs, events } = run(starts, opens(0, "t1"), args(0, '{"command":"ec'), says(call("t1", { __unparsedToolInput: { raw: '{"command":"ec', len: 14 } }, "Bash")), stops(0), ...ends);
    expect(inputs).toEqual([["t1", {}]]);
    expect(JSON.stringify(events)).not.toContain("__unparsed");
  });
  it("a piece that can't be read leaves the call without a guess", () => {
    expect(run(starts, opens(0, "t1"), args(0, '{"a":1}'), args(0, 7), stops(0), ...ends).inputs).toEqual([["t1", {}]]);
    expect(run(starts, opens(0, "t1"), args(0, 7), says(call("t1", PLAN)), stops(0), ...ends).inputs).toEqual([["t1", PLAN]]);
  });
  it("a change of the app's own object afterwards changes no event", () => {
    const own = says(call("t1", { list: [{ a: 1 }] }));
    const n = createClaudeNormalizer({ invokeId: "i" });
    const events = [starts, opens(0, "t1"), args(0, "{}"), own, stops(0)].flatMap((one) => n.push(one));
    Object.assign(own, { message: null });
    expect(events.find((e) => e.type === "tool.args.assembled")).toMatchObject({ input: { list: [{ a: 1 }] } });
  });
});
