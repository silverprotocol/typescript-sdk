// The turn above a subagent's is the one that holds the call that started it, and the call is named.
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
let count = 0;
const frame = (type: string, more: Json): Json => ({ type, uuid: `u${++count}`, session_id: "s1", parent_tool_use_id: null, ...more });
const usage = { input_tokens: 1, output_tokens: 1 };
const says = (id: string, content: Json[], more: Json = {}): Json => frame("assistant", { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage }, ...more });
const agent = (id: string): Json => ({ type: "tool_use", id, name: "Agent", input: { prompt: "p", subagent_type: "helper" } });
const text: Json = { type: "text", text: "x" };
const under = (call: string): Json => ({ parent_tool_use_id: call, subagent_type: "helper" });
const answer = (id: string, more: Json = {}): Json => frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] }, ...more });
const result = (): Json => frame("result", { subtype: "success", is_error: false, num_turns: 1, result: "x", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] });
const launched = (id: string): Json => answer(id, { tool_use_result: { status: "async_launched", isAsync: true, agentId: "a1" } });

function run(frames: readonly Json[]) {
  const n = createClaudeNormalizer({ invokeId: "i" });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  const reducer = new Reducer();
  const opened = new Set<string>();
  const closed: string[] = [];
  for (const e of evs) {
    expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
    reducer.push(e);
    if (e.type === "subagent.start") {
      expect(opened, "the turn above was opened earlier in this run").toContain(e.parentTurnId);
      expect(e.parentTurnId).not.toBe(e.turnId);
      expect(e.agentName).toBe("helper");
    }
    if ((e.type === "turn.start" || e.type === "subagent.start") && typeof e.turnId === "string") opened.add(e.turnId);
    if ((e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort") && typeof e.turnId === "string") closed.push(e.turnId);
  }
  expect(reducer.needsResync).toBe(false);
  // Every turn that opened has closed once.
  expect(closed.sort()).toEqual([...opened].sort());
  const parents = (type: "subagent.start" | "subagent.done") => evs.flatMap((e) => (e.type === type ? [[e.turnId, e.parentTurnId]] : []));
  expect(parents("subagent.done").sort()).toEqual(parents("subagent.start").sort());
  return { evs, starts: evs.flatMap((e) => (e.type === "subagent.start" ? [{ turn: e.turnId, above: e.parentTurnId, call: e.toolCallId }] : [])), record: reducer.result() };
}

describe("the turn above a subagent's", () => {
  it("holds the call, also when the subagent starts another one", () => {
    const { starts, record } = run([
      says("top", [text, agent("c1")]), says("n1", [agent("c2")], under("c1")), says("n2", [text], under("c2")), answer("c2", under("c1")), answer("c1"), says("end", [text]), result(),
    ]);
    expect(starts).toEqual([{ turn: "turn_n1", above: "turn_top", call: "c1" }, { turn: "turn_n2", above: "turn_n1", call: "c2" }]);
    expect(record.turns.find((t) => t.turnId === "turn_n2")).toMatchObject({ parentTurnId: "turn_n1", toolCallId: "c2" });
  });
  it("is the same where the call came in a stream", () => {
    const event = (e: Json): Json => frame("stream_event", { event: e });
    const { starts } = run([
      event({ type: "message_start", message: { id: "top", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage } }),
      event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c1", name: "Agent", input: {} } }),
      event({ type: "content_block_stop", index: 0 }),
      says("n1", [text], under("c1")), answer("c1"), result(),
    ]);
    expect(starts).toEqual([{ turn: "turn_n1", above: "turn_top", call: "c1" }]);
  });
  it("stays the one of the call after it has closed, not a later one", () => {
    const { starts, evs } = run([says("top", [agent("c1")]), launched("c1"), result(), says("later", [text]), says("n1", [text], under("c1")), result()]);
    expect(starts).toEqual([{ turn: "turn_n1", above: "turn_top", call: "c1" }]);
    expect(evs.filter((e) => e.type === "turn.start").map((e) => e.turnId)).toEqual(["turn_top", "turn_later"]);
  });
  it("is the open one where this run never saw the call, else the last one", () => {
    expect(run([says("top", [text]), says("n1", [text], under("c9")), result()]).starts).toEqual([{ turn: "turn_n1", above: "turn_top", call: "c9" }]);
    expect(run([says("a", [text]), result(), says("b", [text]), result(), says("n1", [text], under("c9"))]).starts).toEqual([{ turn: "turn_n1", above: "turn_b", call: "c9" }]);
  });
  it("opens where the run has none, and the run's own messages join it", () => {
    const { evs, starts } = run([says("n1", [text], under("c9")), says("top", [text]), result()]);
    const [first] = evs;
    expect(first?.type).toBe("turn.start");
    expect(starts).toEqual([{ turn: "turn_n1", above: first?.turnId, call: "c9" }]);
    expect(evs.filter((e) => e.type === "turn.start")).toHaveLength(1);
    expect(evs.find((e) => e.type === "message.start" && e.id === "top")?.turnId).toBe(first?.turnId);
  });
  it("tells no trigger where a message only joins it, and the message's block still has the uuid", () => {
    const { evs } = run([says("n1", [text], under("c9")), says("top", [text], { user_message_uuid: "sent-1" })]);
    expect(evs.flatMap((e) => (e.type === "turn.start" ? [e.trigger] : []))).toEqual([undefined]);
    expect(evs.find((e) => e.type === "text.start" && e.messageId === "top")?._meta).toEqual({ user_message_uuid: "sent-1" });
  });
  it("is forgotten after 5,000 later calls, and then the open one stands for it", () => {
    const calls = (from: number, many: number): Json[] => Array.from({ length: many }, (_, i) => ({ type: "tool_use", id: `t${from + i}`, name: "Bash", input: {} }));
    const parentAfter = (many: number) => run([says("a", [agent("c1")]), launched("c1"), result(), says("b", calls(0, many)), says("n1", [text], under("c1"))]).starts[0]?.above;
    expect(parentAfter(4_999)).toBe("turn_a");
    expect(parentAfter(5_000)).toBe("turn_b");
  }, 120_000);
  it.each<[string, JsonValue]>([["a number", 5], ["an object", { a: 1 }], ["a list", []], ["an empty text", ""]])("names no call where the id is none: %s", (_, id) => {
    const n = createClaudeNormalizer({ invokeId: "i" });
    const evs = [answer("x", { parent_tool_use_id: id, subagent_type: "helper" }), says("n1", [text], { parent_tool_use_id: id })].flatMap((f) => n.push(f)).concat(n.flush());
    evs.forEach((e, i) => expect([e.seq, AgEvent.safeParse(e).success]).toEqual([i, true]));
    expect(evs.flatMap((e) => (e.type === "subagent.start" ? [e.toolCallId] : [])).every((call) => call === undefined)).toBe(true);
  });
  it("is another one in each run, also for the same call", () => {
    const [one, two] = [run([says("n1", [text], under("c9"))]), run([says("n2", [text], under("c9"))])];
    expect(one.starts[0]?.above).not.toBe(two.starts[0]?.above);
  });
});
