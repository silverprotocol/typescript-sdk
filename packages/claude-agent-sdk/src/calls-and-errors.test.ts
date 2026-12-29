// A subagent says its name when it starts; a call has one start; an MCP tool says its server; an API error says its reason when the app asks for it.
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { type ClaudeNormalizerOptions, createClaudeNormalizer } from "./index.js";
import { serverOf } from "./tool-server.js";

type Json = { [k: string]: JsonValue };
const frame = (type: string, more: Json): Json => ({ type, uuid: "u1", session_id: "s1", parent_tool_use_id: null, ...more });
const usage = { input_tokens: 1, output_tokens: 1 };
const says = (id: string, content: JsonValue[], more: Json = {}): Json => frame("assistant", { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage }, ...more });
const call = (id: string, name: string): Json => ({ type: "tool_use", id, name, input: {} });
const answer = (id: string): Json => frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error: false }] } });
const denial = (id: string, name: string): Json => ({ tool_name: name, tool_use_id: id, tool_input: {} });
const result = (more: Json = {}): Json => frame("result", { subtype: "success", is_error: false, result: "r", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
const init = (...names: string[]): Json => frame("system", { subtype: "init", mcp_servers: names.map((name) => ({ name, status: "connected" })), tools: [] });

function run(frames: readonly Json[], options: ClaudeNormalizerOptions = {}) {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  for (const [at, e] of evs.entries()) expect(AgEvent.safeParse(e).success && e.seq === at, JSON.stringify(e)).toBe(true);
  const fold = new Reducer();
  for (const e of evs) fold.push(e);
  expect(fold.needsResync).toBe(false);
  return { evs, fold };
}
const starts = (evs: readonly AgEvent[]) => evs.flatMap((e) => (e.type === "tool.start" ? [e.toolCallId] : []));
const dones = (evs: readonly AgEvent[]) => evs.flatMap((e) => (e.type === "tool.done" ? [[e.toolCallId, e.outcome]] : []));

describe("a refusal that only the run's result lists", () => {
  const closes: [string, Json][] = [["success", {}], ["error_max_turns", { subtype: "error_max_turns", is_error: true, errors: [] }]];
  it.each(closes)("closes the call the stream has shown, without a second start (%s)", (_, more) => {
    const { evs, fold } = run([says("m1", [call("t1", "Bash")]), result({ ...more, permission_denials: [denial("t1", "Bash")] })]);
    expect(starts(evs)).toEqual(["t1"]);
    expect(dones(evs)).toEqual([["t1", "denied"]]);
    expect(evs.filter((e) => e.type === "turn.start")).toHaveLength(1);
    const blocks = fold.result().messages.flatMap((m) => m.content);
    expect(blocks.filter((b) => b.type === "tool-call")).toHaveLength(1);
    expect(blocks.filter((b) => b.type === "tool-result")).toMatchObject([{ toolCallId: "t1", outcome: "denied" }]);
  });
  it("a call the stream never showed gets both, and one with a result gets nothing more", () => {
    const { evs } = run([says("m1", [call("t1", "Bash")]), answer("t1"), result({ permission_denials: [denial("t1", "Bash"), denial("t2", "mcp__app__pay")] })]);
    expect(starts(evs)).toEqual(["t1", "t2"]);
    expect(dones(evs)).toEqual([["t1", "ok"], ["t2", "denied"]]);
    expect(evs.find((e) => e.type === "tool.start" && e.toolCallId === "t2")).toMatchObject({ serverName: "app" });
  });
  it("a call of the prompt before, whose turn is closed, is closed in the turn that ends now", () => {
    const { evs } = run([says("m1", [call("t1", "Bash")]), result(), says("m2", [{ type: "text", text: "x" }]), { ...result({ permission_denials: [denial("t1", "Bash")] }), uuid: "u2" }]);
    expect(starts(evs)).toEqual(["t1"]);
    expect(dones(evs)).toEqual([["t1", "denied"]]);
  });
  it("two refused calls of one message, listed twice", () => {
    const both = [denial("t1", "Bash"), denial("t2", "Bash"), denial("t1", "Bash")];
    const { evs } = run([says("m1", [call("t1", "Bash"), call("t2", "Bash")]), result({ permission_denials: both })]);
    expect(starts(evs)).toEqual(["t1", "t2"]);
    expect(dones(evs)).toEqual([["t1", "denied"], ["t2", "denied"]]);
  });
});

describe("a refused call of a subagent that only the run's result lists", () => {
  const inside = says("m2", [call("t2", "Bash")], { parent_tool_use_id: "t1" });
  const open = [says("m1", [call("t1", "Agent")]), inside];
  it.each([["the subagent still open", open], ["the subagent reported and closed", [...open, answer("t1")]]])("%s: one start, one refusal, and a fold that holds", (_, frames) => {
    const { evs, fold } = run([...frames, result({ permission_denials: [denial("t2", "Bash")] })]);
    expect(starts(evs)).toEqual(["t1", "t2"]);
    expect(dones(evs).filter(([id]) => id === "t2")).toEqual([["t2", "denied"]]);
    const done = evs.findIndex((e) => e.type === "tool.done" && e.toolCallId === "t2");
    const turnId = evs.flatMap((e) => (e.type === "subagent.start" ? [e.turnId] : []))[0];
    // Nothing may reach a turn after its close.
    const closed = evs.findIndex((e) => (e.type === "turn.done" || e.type === "turn.abort") && e.turnId === turnId);
    const at = evs[done];
    if (at?.type === "tool.done" && at.turnId === turnId && closed !== -1) expect(done).toBeLessThan(closed);
    expect(fold.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result" && b.toolCallId === "t2")).toHaveLength(1);
  });
});

describe("the server of an MCP tool", () => {
  it.each([
    ["mcp__app__weather", [], "app"],
    ["mcp__app__weather", ["app"], "app"],
    ["mcp__a__b__c", [], "a"],
    ["mcp__a__b__c", ["a__b"], "a__b"],
    ["mcp__a__b__c", ["a", "a__b"], "a__b"],
    ["mcp__my_app__x", ["my app"], "my app"],
    ["mcp__app__", [], undefined],
    ["mcp__app", ["app"], undefined],
    ["Bash", ["Bash"], undefined],
  ] as const)("%s with %j is %s", (tool, connected, server) => {
    expect(serverOf(tool, connected)).toBe(server);
  });
  it("is on the start of the call, complete or streamed; the name stays; other tools have none", () => {
    const stream = (event: Json): Json => frame("stream_event", { event });
    const streamed = [
      stream({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "m", content: [], usage } }),
      stream({ type: "content_block_start", index: 0, content_block: call("t1", "mcp__my_app__x") }),
      stream({ type: "content_block_stop", index: 0 }),
    ];
    for (const frames of [[says("m1", [call("t1", "mcp__my_app__x")])], streamed]) {
      const { evs } = run([init("my app"), ...frames]);
      expect(evs.filter((e) => e.type === "tool.start")).toMatchObject([{ name: "mcp__my_app__x", serverName: "my app" }]);
    }
    expect(JSON.stringify(run([init("app"), says("m1", [call("t1", "Bash")])]).evs)).not.toContain("serverName");
  });
});

describe("the close of a turn that an API error ended", () => {
  const failed = says("m1", [{ type: "text", text: "API Error: 429 slow down" }], { error: "rate_limit" });
  const close = (options?: ClaudeNormalizerOptions, frames: Json[] = [failed, result({ is_error: true })]) => run(frames, options).evs.find((e) => e.type === "turn.error");
  it("says a fixed text by default, and the reason with the option; the code stays", () => {
    expect(close()).toMatchObject({ message: "The request failed. Details are not shown.", code: "rate_limit", retriable: true });
    expect(close({ carryErrorText: true })).toMatchObject({ message: "API Error: 429 slow down", code: "rate_limit", retriable: true });
  });
  it("a frame without words has the fixed text with the option too", () => {
    expect(close({ carryErrorText: true }, [says("m1", [], { error: "server_error" }), result({ is_error: true })])).toMatchObject({ message: "The request failed. Details are not shown.", code: "server_error" });
  });
});

describe("the name of a subagent", () => {
  const inside = (more: Json = {}) => says("m2", [{ type: "text", text: "x" }], { parent_tool_use_id: "t1", ...more });
  const agent = (input: Json): Json => says("m1", [{ type: "tool_use", id: "t1", name: "Agent", input }]);
  const task = frame("system", { subtype: "task_started", task_id: "k1", tool_use_id: "t1", description: "d", subagent_type: "from the task" });
  const named = (...frames: Json[]) => run(frames).evs.flatMap((e) => (e.type === "subagent.start" ? [e.agentName] : []));
  it("is on its start: from its own message, else from the task, else from the call", () => {
    expect(named(agent({ subagent_type: "from the call" }), task, inside({ subagent_type: "its own" }))).toEqual(["its own"]);
    expect(named(agent({ subagent_type: "from the call" }), task, inside())).toEqual(["from the task"]);
    expect(named(agent({ subagent_type: "from the call" }), inside())).toEqual(["from the call"]);
  });
  it("is left out when nobody says it", () => {
    const inputs: Json[] = [{}, { subagent_type: 7 }, { subagent_type: "" }];
    for (const input of inputs) expect(named(agent(input), inside())).toEqual([undefined]);
  });
});

describe("a call that ran with other arguments than it shows", () => {
  it("says so on its result", () => {
    const changed = { ...answer("t1"), tool_result_meta: [{ id: "t1", input_changed: true, permission_decision: { decision: "accept", source: "user_temporary" } }] };
    const { evs } = run([says("m1", [call("t1", "Bash")]), changed]);
    expect(evs.find((e) => e.type === "tool.done")).toMatchObject({ _meta: { "anthropic/toolResultMeta": { input_changed: true } } });
  });
});
