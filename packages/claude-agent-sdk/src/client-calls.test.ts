// A call that the client runs: the app names it by its id, and the turn waits for the client's result without a question.
import { type AgEvent, AgEvent as Event, AgInputRefusedError, HOST_ASK, HOST_ASK_END, JSON_SAFE_MAX_DEPTH, type JsonValue, openCalls, Reducer } from "@silverprotocol/core";
import type { HookCallback, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { CLAUDE_CLIENT_CALL, type ClaudeGiven, type ClaudePause, type ClaudeRun, createClaudeInput, createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const NAME = "mcp__app__pick";
const usage = { input_tokens: 1, output_tokens: 1 };
const base = { session_id: "s1", parent_tool_use_id: null };
const names = (id: string): Json => ({ type: CLAUDE_CLIENT_CALL, toolCallId: id });
const calls = (...ids: string[]): Json => ({ type: "assistant", uuid: "u0", ...base, message: { id: "m1", type: "message", role: "assistant", model: "m", content: ids.map((id) => ({ type: "tool_use", id, name: NAME, input: {} })), stop_reason: null, usage } });
const results = (id: string, more: Json = {}): Json => ({ type: "user", uuid: `r${id}`, ...base, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "picked", ...more }] } });
const ends = (more: Json): Json => ({ type: "result", uuid: "u9", session_id: "s1", subtype: "success", is_error: false, num_turns: 1, result: "", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], stop_reason: "end_turn", ...more });
const pauses = (id: string): Json => ends({ stop_reason: "tool_deferred", terminal_reason: "tool_deferred", deferred_tool_use: { id, name: NAME, input: {} } });
function run(...natives: Json[]) {
  const n = createClaudeNormalizer({ invokeId: "i" });
  const events: AgEvent[] = [...natives.flatMap((one) => n.push(one)), ...n.flush()];
  const fold = new Reducer();
  for (const e of events) {
    expect(Event.safeParse(e).success, JSON.stringify(e)).toBe(true);
    fold.push(e);
  }
  expect(fold.needsResync).toBe(false);
  const close = events.filter((e) => e.type === "turn.done").at(-1);
  return { asked: events.filter((e) => e.type === "hitl.ask").length, close: close?.type === "turn.done" ? close : undefined, open: openCalls(fold.result()).map((one) => one.toolCallId), events };
}
const SENTENCE = "Not all details of this call can be shown, so it shouldn't run. Please say no.";
const ASKED = { asked: 1, close: { outcome: { type: "paused", asks: [{ kind: "approval", toolCallId: "t1" }] } } };

describe("a call that the app names as its client's", () => {
  it("is left to the client: a paused turn lists it, and nobody is asked", () => {
    const { asked, close, open } = run(names("t1"), calls("t1"), pauses("t1"));
    expect([asked, close?.outcome, close?.finishReason, open]).toEqual([0, { type: "paused", asks: [], openCalls: [{ toolCallId: "t1" }] }, "paused", ["t1"]]);
    expect(run(calls("t1"), names("t1"), pauses("t1")).open).toEqual(["t1"]);
  });
  it("CONTROL: without the report, or with one for another call, a person is asked as before", () => {
    for (const before of [[], [names("t2")], [names(NAME)]]) {
      const got = run(...before, calls("t1"), pauses("t1"));
      expect(got).toMatchObject(ASKED);
      expect(got.close?.outcome).not.toHaveProperty("openCalls");
    }
  });
  it("keeps its question where the card hides a part, and is not listed", () => {
    const deep = (n: number): JsonValue => (n === 0 ? "x" : { a: deep(n - 1) });
    const withInput = (frame: Json, input: JsonValue): JsonValue => JSON.parse(JSON.stringify(frame).replace(/"input":\{\}/g, () => `"input":${JSON.stringify(input)}`));
    const sentence = { type: "paused", asks: [{ kind: "approval", toolCallId: "t1", message: SENTENCE }] };
    const closes = (...natives: JsonValue[]) => {
      const n = createClaudeNormalizer({ invokeId: "i" });
      return [...natives.flatMap((one) => n.push(one)), ...n.flush()].flatMap((e) => (e.type === "turn.done" ? [e.outcome] : []));
    };
    for (const input of [{ amount: 5, deep: deep(JSON_SAFE_MAX_DEPTH) }, JSON.parse('{"amount":5,"__proto__":{"b":1}}')]) {
      const given = closes(names("t1"), withInput(calls("t1"), input), withInput(pauses("t1"), input));
      expect(given).toMatchObject([sentence]);
      expect(given[0]).not.toHaveProperty("openCalls");
      // The same where a later run has no card.
      expect(closes(names("t1"), withInput(pauses("t1"), input))).toMatchObject([sentence]);
    }
    // The tool gets other arguments than the card shows; one normalizer that reads a second run still knows.
    const two = closes(names("t1"), withInput(calls("t1"), { amount: 5 }), withInput(pauses("t1"), { amount: 500 }), withInput({ ...pauses("t1"), uuid: "u10" }, { amount: 500 }));
    expect(two).toMatchObject([sentence, sentence]);
    expect(closes(names("t1"), withInput(calls("t1"), { amount: 5 }), withInput(pauses("t1"), { amount: 5 }))).toEqual([{ type: "paused", asks: [], openCalls: [{ toolCallId: "t1" }] }]);
  });
  it("is not open once it has a result, and one that was refused leaves no trace", () => {
    for (const more of [{ is_error: false }, { is_error: true }]) {
      const { asked, close, open } = run(names("t1"), calls("t1"), results("t1", more), ends({}));
      expect([asked, open]).toEqual([0, []]);
      expect(close?.outcome).toMatchObject({ type: "success" });
    }
    expect(run(names("t1"), calls("t1", "t2"), results("t1", { is_error: true }), pauses("t2")).close?.outcome).toMatchObject({ type: "paused", asks: [{ toolCallId: "t2" }] });
  });
  it("about which the app asks a question of its own is named by that question alone", () => {
    const asks = (more: Json): Json => ({ type: HOST_ASK, ask: { askId: "a1", kind: "form", ...more } });
    const ways: Json[] = [{ toolCallId: "t1" }, { metadata: { requestCallId: "t1" } }];
    for (const more of ways) {
      const { asked, close } = run(names("t1"), calls("t1"), asks(more), pauses("t1"));
      expect([asked, close?.outcome]).toEqual([1, { type: "paused", asks: [{ askId: "a1", kind: "form", ...more }] }]);
    }
    const other = run(names("t1"), calls("t1"), asks({}), pauses("t1"));
    expect(other.close?.outcome).toEqual({ type: "paused", asks: [{ askId: "a1", kind: "form" }], openCalls: [{ toolCallId: "t1" }] });
    expect(run(names("t1"), calls("t1"), asks({ toolCallId: "t1" }), { type: HOST_ASK_END, askId: "a1" }, pauses("t1")).open).toEqual(["t1"]);
  });
  it("reported again by a run that doesn't have the call: the turn waits, and names nothing twice", () => {
    expect(run(names("t1"), pauses("t1"))).toMatchObject({ asked: 0, close: { outcome: { type: "paused", asks: [] } } });
    expect(run(names("t1"), pauses("t1")).close?.outcome).not.toHaveProperty("openCalls");
  });
  it("named only in a later run, it is in no list, and the first run's question stands", () => {
    const fold = new Reducer();
    for (const natives of [[calls("t1"), pauses("t1")], [names("t1"), pauses("t1")]]) {
      const n = createClaudeNormalizer({ threadId: "T" });
      for (const e of [...natives.flatMap((one) => n.push(one)), ...n.flush()]) fold.push(e);
    }
    const { turns } = fold.result();
    expect([openCalls(fold.result()), turns.map((one) => one.asks?.map((ask) => ask.toolCallId) ?? [])]).toEqual([[], [["t1"], []]]);
  });
  it("its result, in a later run, closes it", () => {
    const [first, second] = [createClaudeNormalizer({ invokeId: "a" }), createClaudeNormalizer({ invokeId: "b" })];
    const fold = new Reducer();
    for (const e of [...[names("t1"), calls("t1"), pauses("t1")].flatMap((one) => first.push(one)), ...first.flush()]) fold.push(e);
    expect(openCalls(fold.result())).toHaveLength(1);
    for (const e of [...[results("t1"), ends({})].flatMap((one) => second.push(one)), ...second.flush()]) fold.push(e);
    expect([fold.needsResync, openCalls(fold.result())]).toEqual([false, []]);
  });
  it("a report in a wrong form says so", () => {
    for (const toolCallId of [undefined, 7, null]) expect(createClaudeNormalizer().push({ type: CLAUDE_CLIENT_CALL, toolCallId })).toMatchObject([{ type: "error", code: "malformed_host_report" }]);
  });
});

describe("the converter's report", () => {
  const signal = new AbortController().signal;
  const event = (id: string, tool = NAME): PreToolUseHookInput => ({ hook_event_name: "PreToolUse", session_id: "s1", transcript_path: "", cwd: "", tool_name: tool, tool_input: {}, tool_use_id: id });
  async function heard(of: ReturnType<typeof createClaudeInput>, more: Partial<ClaudeRun> = {}, tool = NAME) {
    const reports: JsonValue[] = [];
    const { hooks } = of.calls({ paused: [], remember: () => {}, report: (one) => void reports.push(one), ...more });
    const said = await hooks.PreToolUse[0].hooks[0](event("t1", tool), "t1", { signal });
    const output = "hookSpecificOutput" in said ? said.hookSpecificOutput : undefined;
    return [output?.hookEventName === "PreToolUse" ? output.permissionDecision : undefined, reports];
  }
  const on = createClaudeInput({ clientTools: [NAME], clientCalls: true });
  const says = (permissionDecision: "allow" | "deny"): HookCallback => async () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision } });

  it("names a call that it hands to the client, by its id alone", async () => {
    expect(await heard(on)).toEqual(["defer", [{ type: CLAUDE_CLIENT_CALL, toolCallId: "t1" }]]);
  });
  it("nothing without the app's own switch, and nothing for another tool", async () => {
    for (const of of [createClaudeInput({ clientTools: [NAME] }), createClaudeInput({ clientTools: [NAME], clientCalls: false }), createClaudeInput({ clientCalls: true })]) expect(await heard(of)).toEqual(["defer", []]);
    expect(await heard(on, {}, "mcp__app__pay")).toEqual(["defer", []]);
  });
  it("nothing for a call that doesn't go to the client", async () => {
    expect(await heard(on, { hook: says("deny") })).toEqual(["deny", []]);
    expect(await heard(on, { hook: says("allow") })).toEqual(["allow", []]);
    expect(await heard(on, { canUseTool: async () => ({ behavior: "deny", message: "no" }) })).toEqual(["deny", []]);
    expect(await heard(on, { remember: () => Promise.reject(new Error("full")) })).toEqual(["deny", []]);
    expect(await heard(on, { paused: ["t1"] })).toEqual(["deny", [{ type: "__host_started__", toolCallId: "t1" }]]);
  });
  it("says on the server that a part is hidden only where that is known", () => {
    const pause = (input: { [k: string]: unknown }, question?: AgEvent): Extract<ClaudePause, { type: "parked" }> => ({ type: "parked", sessionId: "s1", call: { id: "t1", name: NAME, input }, inputIds: ["in1"], ...(question !== undefined ? { question } : {}) });
    const words = (of: ReturnType<typeof createClaudeInput>, one: ClaudePause) => of.openAsks(one)[0]?.ask.message;
    const cut: { [k: string]: unknown } = { amount: Number.POSITIVE_INFINITY };
    expect([words(on, pause({ amount: 5 })), words(on, pause(cut))]).toEqual([undefined, SENTENCE]);
    const first = "Not all details of this call can be shown. If you say yes, it runs with those too.";
    expect(words(createClaudeInput({ clientTools: [NAME] }), pause({ amount: 5 }))).toBe(first);
    // A question that went out with the sentence was saved with it, and keeps it once.
    const n = createClaudeNormalizer({ invokeId: "i" });
    const frames: Json[] = [names("t1"), calls("t1"), ends({ stop_reason: "tool_deferred", terminal_reason: "tool_deferred", deferred_tool_use: { id: "t1", name: NAME, input: { amount: 500 } } })];
    const asked = frames.flatMap((one) => n.push(one)).find((e) => e.type === "hitl.ask");
    expect(asked).toMatchObject({ message: SENTENCE });
    for (const of of [on, createClaudeInput()]) expect(words(of, pause({ amount: 500 }, asked))).toBe(SENTENCE);
    const old = pause({ amount: 500 }, asked);
    const step = on.answers(old, [{ forInputId: "in1", results: [{ toolCallId: "t1", content: [{ type: "text", text: "x" }] }] }], { started: [] }).native;
    if (step.type !== "parked") throw new Error("no step");
    const again = on.askAgain({ ...old, resumedWith: step }, [on.openAsks(old)[0]?.key ?? ""]);
    expect(words(on, again.native)?.split(SENTENCE)).toHaveLength(2);
  });
  it("a report that fails stops nothing", async () => {
    expect(await heard(on, { report: () => { throw new Error("x"); } })).toEqual(["defer", []]);
  });
  it("a client's result is taken only where the app says that its handler returns it, and else nothing has changed", () => {
    const pause: ClaudePause = { type: "parked", sessionId: "s1", call: { id: "t1", name: NAME, input: {} }, inputIds: ["in1"] };
    const given: ClaudeGiven[] = [{ forInputId: "in1", results: [{ toolCallId: "t1", content: [{ type: "text", text: "picked" }] }] }];
    expect(on.answers(pause, given, { started: [] }).native).toMatchObject({ hook: { permissionDecision: "allow" }, result: { content: [{ type: "text", text: "picked" }] } });
    const off = createClaudeInput({ clientTools: [NAME] });
    expect(() => off.answers(pause, given, { started: [] })).toThrow(AgInputRefusedError);
    expect(off.check(pause, given, { started: [] }).refused).toMatchObject([{ code: "not-offered", reason: expect.stringContaining("clientCalls: true") }]);
    const stopped: ClaudePause = Object.assign({ ...pause }, { resumedWith: on.answers(pause, given, { started: [] }).native });
    const host = { started: [], finished: [{ key: off.openAsks(stopped)[0]?.key ?? "", outcome: { content: [], isError: false } }] };
    expect(off.check(stopped, [], host).refused).toMatchObject([{ code: "not-offered", path: ["host", "finished"], reason: expect.stringContaining("clientCalls: true") }]);
    expect(on.check(stopped, [], host).refused).toEqual([]);
  });
});
