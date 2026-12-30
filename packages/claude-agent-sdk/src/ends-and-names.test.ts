// The end of a turn, a tool's name for people, and the sign that Claude Code summed up the conversation.
import { approvalAskId, AgEvent, HOST_ASK, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

/** The id of the question for the parked call. */
const PARKED = approvalAskId("t1", { pause: "s1", toolName: "pay", arguments: {} });
type Json = { [k: string]: JsonValue };
let count = 0;
const frame = (type: string, more: Json): Json => ({ type, uuid: `u${++count}`, session_id: "s1", parent_tool_use_id: null, ...more });
const usage = { input_tokens: 1, output_tokens: 1 };
const says = (id: string, content: Json[], more: Json = {}): Json => frame("assistant", { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage }, ...more });
const text = (id: string, words: string): Json => says(id, [{ type: "text", text: words }]);
const ends = (more: Json = {}): Json => frame("result", { subtype: "success", is_error: false, num_turns: 1, result: "x", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
const boundary = (): Json => frame("system", { subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 120 } });
function run(frames: readonly Json[]) {
  const n = createClaudeNormalizer({ invokeId: "i" });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  const reducer = new Reducer();
  for (const [i, e] of evs.entries()) {
    expect([e.seq, AgEvent.safeParse(e).success], JSON.stringify(e)).toEqual([i, true]);
    reducer.push(e);
  }
  expect(reducer.needsResync).toBe(false);
  return { evs, fold: reducer.result() };
}

describe("the end of a turn", () => {
  const close = (more: Json) => {
    const { evs } = run([text("m1", "x"), ends(more)]);
    return { done: evs.find((e) => e.type === "turn.done"), meta: evs.find((e) => e.type === "ext.anthropic.result-meta") };
  };
  it("with a structured answer is a stop, although Claude Code got it by a tool of its own", () => {
    expect(close({ stop_reason: "tool_use", structured_output: { city: "Turin" } }).done).toMatchObject({ finishReason: "stop", outcome: { type: "success", result: { city: "Turin" } } });
    expect(close({ stop_reason: "tool_use" }).done).toMatchObject({ finishReason: "tool_call" });
    expect(close({ stop_reason: "max_tokens", structured_output: {} }).done).toMatchObject({ finishReason: "token_limit" });
  });
  it("by a hook says so, and an ordinary one says nothing", () => {
    expect(close({ terminal_reason: "hook_stopped" }).meta).toMatchObject({ terminalReason: "hook_stopped" });
    const others: Json[] = [{}, { terminal_reason: "completed" }, { terminal_reason: 7 }];
    for (const more of others) expect(JSON.stringify(close(more).meta ?? {})).not.toContain("terminalReason");
  });
});

describe("a turn that ends with an open question", () => {
  const close = (more: Json) => run([text("m1", "x"), { type: HOST_ASK, ask: { askId: "a1", kind: "form" } }, ends(more)]).evs.at(-1);
  it.each([["end_turn", "paused"], ["tool_use", "paused"], ["max_tokens", "token_limit"], ["model_context_window_exceeded", "context_window_exceeded"], ["refusal", "refusal"]])("after a reply that ended with %s says %s", (stop_reason, finishReason) => {
    expect(close({ stop_reason })).toMatchObject({ type: "turn.done", finishReason, outcome: { type: "paused", asks: [{ askId: "a1" }] } });
  });
  it("by a parked call is the pause itself", () => {
    expect(close({ stop_reason: "tool_deferred", deferred_tool_use: { id: "t1", name: "pay", input: {} } })).toMatchObject({ finishReason: "paused", outcome: { asks: [{ askId: "a1" }, { askId: PARKED }] } });
  });
});

describe("a tool's name for people", () => {
  const call = { type: "tool_use", id: "t1", name: "mcp__app__pay", input: { amount: 5 } };
  const named = (more: Json = {}): Json => says("m1", [call], { tool_use_meta: [{ id: "t1", display_name: "Pay a bill", server_display_name: "app", tool_name: "pay", ...more }] });
  const card = (frames: readonly Json[]) => run(frames).fold.messages.flatMap((m) => m.content).find((b) => b.type === "tool-call");
  it("is the title of the call, whole and streamed, and the name stays", () => {
    expect(card([named(), ends()])).toMatchObject({ name: "mcp__app__pay", title: "Pay a bill" });
    const stream = (event: Json): Json => frame("stream_event", { event });
    const streamed = [
      stream({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage } }),
      stream({ type: "content_block_start", index: 0, content_block: { ...call, input: {} } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"amount":5}' } }),
      named(),
      stream({ type: "content_block_stop", index: 0 }),
      stream({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage }),
      stream({ type: "message_stop" }),
      ends(),
    ];
    expect(card(streamed)).toMatchObject({ name: "mcp__app__pay", title: "Pay a bill", input: { amount: 5 } });
  });
  it("is left out where there is none", () => {
    const others: Json[] = [{ display_name: " " }, { display_name: 7 }, { id: "t2" }];
    for (const more of others) expect(card([named(more), ends()])).not.toHaveProperty("title");
  });
});

describe("a conversation that was summed up", () => {
  const signs = (fold: ReturnType<typeof run>["fold"]) => fold.messages.flatMap((m) => m.content.flatMap((b) => (b.type === "compaction" ? [[m.role, b]] : [])));
  it("has a block that says so, between the messages of its turn", () => {
    const { fold } = run([text("m1", "before"), boundary(), text("m2", "after"), ends()]);
    expect(signs(fold)).toEqual([["assistant", { type: "compaction" }]]);
    expect(fold.messages.map((m) => m.content[0]?.type)).toEqual(["text", "compaction", "text"]);
    expect(fold.turns.map((t) => t.outcome?.type)).toEqual(["success"]);
  });
  it("also where the user asked for it alone", () => {
    const { fold } = run([boundary(), ends({ result: "" })]);
    expect([signs(fold).length, fold.turns.length]).toEqual([1, 1]);
  });
});

it("a result that names no cost keeps its counts", () => {
  const { total_cost_usd: _, ...end } = ends();
  expect(run([text("m1", "x"), end]).fold.turns[0]?.usage).toMatchObject({ inputTokens: 1, outputTokens: 1 });
});

it("a command's state goes out with `idle`, and no notice comes with it", () => {
  const state = (idle: JsonValue): Json => frame("command_lifecycle", { command_uuid: "c1", state: "queued", idle });
  const { evs } = run([state(true), text("m1", "x"), ends()]);
  expect(evs.filter(({ type }) => type.startsWith("ext."))).toMatchObject([{ type: "ext.anthropic.frame", kind: "command_lifecycle", frame: { idle: true } }]);
});
