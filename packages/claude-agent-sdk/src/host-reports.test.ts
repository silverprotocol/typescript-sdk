// What an app says beside the SDK's messages: a live question, its end, and that the app stopped the run.
import { approvalAskId, AgEvent, AgOutcome, HOST_ASK_END, HOST_ASK, HOST_CANCELLED, HOST_COMPLETE, HOST_DENIED, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

/** The id of the question for the parked call. */
const PARKED = approvalAskId("t1", { pause: "s1", toolName: "mcp__app__pay", arguments: {} });
type Json = { [k: string]: JsonValue };
const usage = { input_tokens: 1, output_tokens: 1 };
const frame = (type: string, uuid: string, more: Json): Json => ({ type, uuid, session_id: "s1", parent_tool_use_id: null, ...more });
const says = (id: string, content: JsonValue[], more: Json = {}): Json => frame("assistant", `u-${id}`, { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage }, ...more });
const call = (id: string, name = "mcp__app__pay"): Json => ({ type: "tool_use", id, name, input: {} });
const answer = (id: string, more: Json = {}): Json => frame("user", `a-${id}`, { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] }, ...more });
const result: Json = frame("result", "r1", { subtype: "success", is_error: false, result: "r", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] });
const ask = (toolCallId?: string, askId = "a1", more: Json = {}): Json => ({ type: HOST_ASK, ask: { askId, kind: "approval", ...(toolCallId !== undefined ? { toolCallId } : {}), duringRun: true, ...more } });
/** The one sign for a question that nobody is asked. */
const signs = (evs: readonly AgEvent[]) => evs.flatMap((e) => (e.type === "ext.anthropic.unparsed" ? [{ ...e, seq: 0 }] : []));
const sign = (reason = "unplaced") => ({ type: "ext.anthropic.unparsed", seq: 0, unit: "event", reason, name: HOST_ASK });

function run(frames: readonly JsonValue[]) {
  const n = createClaudeNormalizer({ invokeId: "i" });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  for (const [at, e] of evs.entries()) expect(AgEvent.safeParse(e).success && e.seq === at, JSON.stringify(e)).toBe(true);
  const fold = new Reducer();
  for (const e of evs) fold.push(e);
  expect(fold.needsResync).toBe(false);
  return evs;
}
const asks = (evs: readonly AgEvent[]) => evs.flatMap((e) => (e.type === "hitl.ask" ? [[e.askId, e.turnId]] : []));
const closes = (evs: readonly AgEvent[]) => evs.flatMap((e) => (e.type === "turn.done" ? [String(Reflect.get(Object(e.outcome), "type"))] : e.type === "turn.abort" ? [`abort ${String(e.reason)}`] : e.type === "turn.error" ? ["error"] : []));

describe("a question while the run goes on", () => {
  it("is an ask in the turn of its call; the call's result ends it", () => {
    const evs = run([says("m1", [call("t1")]), ask("t1", "a1", { message: "Pay?" }), answer("t1"), result]);
    expect(asks(evs)).toEqual([["a1", "turn_m1"]]);
    expect(evs.find((e) => e.type === "hitl.ask")).toMatchObject({ kind: "approval", toolCallId: "t1", message: "Pay?" });
    expect(closes(evs)).toEqual(["success"]);
  });
  it("one that comes after its call's result is no question, and leaves a sign", () => {
    const evs = run([says("m1", [call("t1")]), ask("t1"), answer("t1"), ask("t1", "a2"), result]);
    expect(asks(evs)).toEqual([["a1", "turn_m1"]]);
    expect(signs(evs)).toEqual([sign()]);
  });
  it("a subagent's belongs to the subagent's turn", () => {
    const evs = run([says("m1", [call("g1", "Agent")]), says("m2", [call("t1")], { parent_tool_use_id: "g1" }), ask("t1"), answer("t1", { parent_tool_use_id: "g1" }), answer("g1"), result]);
    expect(asks(evs)).toEqual([["a1", "turn_m2"]]);
  });
  it("a form without a call belongs to the turn that is open, and its answer ends it", () => {
    const form = ask(undefined, "f1", { kind: "form" });
    expect(closes(run([says("m1", [call("t1")]), form, { type: HOST_ASK_END, askId: "f1" }, answer("t1"), result]))).toEqual(["success"]);
    const open = run([says("m1", [call("t1")]), form, answer("t1"), result]);
    expect(closes(open)).toEqual(["paused"]);
    expect(open.find((e) => e.type === "turn.done")).toMatchObject({ outcome: { asks: [{ askId: "f1", kind: "form" }] }, finishReason: "paused" });
  });
  it("in an open turn it goes out at once, also before its call, and once; nobody answered, so the turn waits", () => {
    const n = createClaudeNormalizer({ invokeId: "i" });
    n.push(says("m1", [{ type: "text", text: "x" }]));
    expect(n.push(ask("t9"))).toMatchObject([{ type: "hitl.ask", askId: "a1", turnId: "turn_m1" }]);
    expect(n.push(ask("t9"))).toMatchObject([{ type: "ext.anthropic.unparsed", reason: "unplaced" }]);
    expect(n.push(result).at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [{ askId: "a1" }] } });
  });
  it.each([["seen first", false], ["seen after", true]])("a subagent's call, %s: one ask, named by one close", (_, isEarly) => {
    const inside = says("m2", [call("t1")], { parent_tool_use_id: "g1" });
    const evs = run([says("m1", [call("g1", "Agent")]), ...(isEarly ? [ask("t1"), inside] : [inside, ask("t1")]), answer("g1"), result]);
    expect(asks(evs)).toEqual([["a1", isEarly ? "turn_m1" : "turn_m2"]]);
    const naming = evs.flatMap((e) => (e.type === "turn.done" && JSON.stringify(e.outcome).includes('"askId":"a1"') ? [[e.turnId, e.finishReason]] : []));
    expect(naming).toEqual([[isEarly ? "turn_m1" : "turn_m2", "paused"]]);
  });
  it("a question under a used id is not asked, and the app hears it each time, also if it is the same question", () => {
    for (const early of [true, false]) {
      const text = says("m1", [{ type: "text", text: "x" }]);
      const reports = [ask(undefined, "f1"), ask(undefined, "f1"), ask(undefined, "f1", { message: "Another?" })];
      const evs = run([...(early ? [...reports, text] : [text, ...reports]), result]);
      expect(asks(evs)).toEqual([["f1", early ? "turn_i_asked_1_f1" : "turn_m1"]]);
      expect(signs(evs)).toEqual([sign(), sign()]);
      expect(JSON.stringify(evs)).not.toContain("Another?");
    }
  });
  it("one of an earlier turn does not pause a later one", () => {
    const failed: Json = { ...result, uuid: "r0", is_error: true, subtype: "error_during_execution", errors: ["x"] };
    expect(closes(run([says("m1", [call("t1")]), ask("t1"), failed, says("m2", [{ type: "text", text: "x" }]), result]))).toEqual(["error", "success"]);
  });
});

const stopped: Json = { type: HOST_CANCELLED };
describe("a question with no turn open", () => {
  const form = (askId = "f1"): Json => ask(undefined, askId, { kind: "form" });
  const text = says("m1", [{ type: "text", text: "x" }]);
  const waits = (evs: readonly AgEvent[]) => evs.flatMap((e) => {
    const read = e.type === "turn.done" ? AgOutcome.safeParse(e.outcome) : undefined;
    return read?.success === true && read.data.type === "paused" ? [read.data.asks.map((one) => one.askId)] : [];
  });
  it("before the run's first message it opens a turn at once, and the run joins it: question, call and result in one turn", () => {
    const evs = run([ask("t1"), says("m1", [call("t1")]), { type: HOST_ASK_END, askId: "a1" }, answer("t1"), result]);
    expect(evs.filter((e) => e.type === "turn.start")).toHaveLength(1);
    expect(evs.slice(0, 2)).toMatchObject([{ type: "turn.start", turnId: "turn_i_asked_1_a1" }, { type: "hitl.ask", askId: "a1", toolCallId: "t1" }]);
    expect(evs.find((e) => e.type === "tool.start")).toMatchObject({ turnId: "turn_i_asked_1_a1" });
    expect(closes(evs)).toEqual(["success"]);
    expect(waits(run([ask("t1"), says("m1", [call("t1")]), result]))).toEqual([["a1"]]);
  });
  it("a turn that began before the session's id was known keeps its thread to its end; with `threadId` it is the app's from the start", () => {
    const threads = (evs: readonly AgEvent[]) => [...new Set(evs.flatMap((e) => (e.type === "turn.start" || e.type === "message.start" ? [e.threadId] : [])))];
    expect(threads(run([ask("t1"), says("m1", [call("t1")]), answer("t1"), result]))).toEqual(["turn_i_asked_1_a1"]);
    const n = createClaudeNormalizer({ threadId: "mine" });
    expect(threads([ask("t1"), says("m1", [call("t1")]), result].flatMap((f) => n.push(f)))).toEqual(["mine"]);
  });
  it("another session's run does not join it, and neither does a subagent's message", () => {
    const n = createClaudeNormalizer({ invokeId: "i" });
    for (const f of [text, result]) n.push(f);
    const other: Json = { ...says("m9", [{ type: "text", text: "x" }]), session_id: "s2" };
    const evs = [ask("t2", "a2"), other].flatMap((f) => n.push(f));
    expect(waits(evs)).toEqual([["a2"]]);
    expect(evs.filter((e) => e.type === "turn.start").map((e) => e.type === "turn.start" && e.threadId)).toEqual(["s1", "s2"]);
  });
  it("a question first, then a failed result and no run: the failed turn holds it, and it does not wait", () => {
    const evs = run([ask("t1"), { ...result, is_error: true, subtype: "error_during_execution", errors: ["x"] }]);
    expect([asks(evs).length, waits(evs), closes(evs)]).toEqual([1, [], ["error"]]);
  });
  it("the app says nothing more, and the question is out all the same", () => {
    const n = createClaudeNormalizer({ invokeId: "i" });
    expect(asks(n.push(ask("never")))).toHaveLength(1);
  });
  it.each<[string, Json[]]>([["the end of the stream", []], ["the app's word that no run follows", [{ type: HOST_COMPLETE }]]])("no run comes: at %s the turn closes as paused, with every question", (_, word) => {
    const n = createClaudeNormalizer({ invokeId: "i" });
    const evs = [...n.push(form("f1")), ...n.push(ask("never", "f2")), ...word.flatMap((w) => n.push(w)), ...n.flush()];
    expect(evs.map((e) => e.type)).toEqual(["turn.start", "hitl.ask", "hitl.ask", "turn.done"]);
    expect(waits(evs)).toEqual([["f1", "f2"]]);
    expect(evs.map((e) => e.seq)).toEqual([0, 1, 2, 3]);
  });
  it("one that was answered, and no run came: a success only if the app says that none follows", () => {
    const answered = [form(), { type: HOST_ASK_END, askId: "f1" }];
    expect(closes(run([...answered, { type: HOST_COMPLETE }]))).toEqual(["success"]);
    expect(closes(run(answered))).toEqual(["abort stream-truncated"]);
  });
  const own = (askId = "f1", more: Json = {}): Json => ask(undefined, askId, { kind: "form", duringRun: false, ...more });
  const plain = () => run([text, result]);
  const bare = (evs: readonly AgEvent[]) => evs.map((e) => ({ ...e, seq: 0 }));
  it("one that no run waits in stands in a turn of its own, and the run is what it is without it", () => {
    const evs = run([own(), text, result]);
    expect([closes(evs), waits(evs)]).toEqual([["paused", "success"], [["f1"]]]);
    expect(evs.find((e) => e.type === "turn.done")).not.toHaveProperty("usage");
    expect(bare(evs.slice(3))).toEqual(bare(plain()));
    const ended = run([own(), { type: HOST_ASK_END, askId: "f1" }, text, result]);
    expect([closes(ended), waits(ended)]).toEqual([["success", "success"], []]);
    expect(ended.find((e) => e.type === "turn.done")).toMatchObject({ finishReason: "unknown" });
  });
  it("a run that throws fails in a turn of its own beside such a question, and in the turn of one that it waited in", () => {
    const threw: Json = { type: "__host_error__", code: "run_failed", message: "x" };
    const alone = run([own(), threw]);
    expect([closes(alone), waits(alone)]).toEqual([["paused", "error"], [["f1"]]]);
    for (const before of [[form()], [form(), text], [text, form()], [text, own()]]) expect(closes(run([...before, threw]))).toEqual(["error"]);
  });
  it("one of its own and then one that the run waits in: two turns, and the second is the run's", () => {
    const evs = run([own(), form("f2"), text, result]);
    expect([closes(evs), waits(evs)]).toEqual([["paused", "paused"], [["f1"], ["f2"]]]);
    expect(evs.at(-1)).toHaveProperty("usage");
  });
  it("whichever is read first, the question or the run, the turns are the same", () => {
    const said = (evs: readonly AgEvent[]) => [closes(evs), waits(evs), evs.at(-1)?.type === "turn.done" && "usage" in Object(evs.at(-1))];
    expect(said(run([form(), text, result]))).toEqual(said(run([text, form(), result])));
  });
  it("between two runs of a session it has a turn of its own, with a call or without, and the next run keeps its close", () => {
    for (const one of [form(), ask("t2")]) {
      const evs = run([text, result, one, says("m2", [call("t2")]), answer("t2"), { ...result, uuid: "r2" }]);
      expect([closes(evs), waits(evs).length]).toEqual([["success", "paused", "success"], 1]);
    }
    const n = createClaudeNormalizer({ invokeId: "i" });
    for (const f of [text, result]) n.push(f);
    expect(waits(n.push(form()))).toEqual([["f1"]]); // at once, since nothing need follow
  });
  const failed: Json = { ...result, is_error: true, subtype: "error_during_execution", errors: ["x"] };
  it.each<[string, Json[]]>([
    ["was stopped, in the turn still open", [text, stopped]],
    ["was stopped before its first message", [stopped]],
    ["failed", [text, failed]],
  ])("after a run that %s nobody is asked, and the app hears it", (_, frames) => {
    const evs = run([...frames, form()]);
    expect([asks(evs), signs(evs)]).toEqual([[], [sign()]]);
  });
  it("after an error that the app reports nobody is asked, also not about a call that nobody has read", () => {
    const threw: Json = { type: "__host_error__", code: "run_failed", message: "x" };
    for (const before of [[text], [text, failed], []]) for (const late of [form(), ask("t9")]) {
      const evs = run([...before, threw, late]);
      expect([asks(evs), signs(evs)]).toEqual([[], [sign()]]);
    }
  });
  it("after a failed run also one for a call that nobody has read yet is not asked; one in the next run's turn is", () => {
    const evs = run([text, failed, ask("t2"), says("m2", [call("t2")]), { ...result, uuid: "r2" }]);
    expect([asks(evs), signs(evs)]).toEqual([[], [sign()]]);
    expect(asks(run([text, failed, says("m2", [{ type: "text", text: "y" }]), form(), { ...result, uuid: "r2" }]))).toEqual([["f1", "turn_m2"]]);
    expect(asks(run([text, stopped, result, says("m2", [{ type: "text", text: "y" }]), form(), { ...result, uuid: "r2" }]))).toEqual([["f1", "turn_m2"]]);
  });
  it("the app's stop counts for the run that it was said of, not for the next one", () => {
    expect(closes(run([text, result, stopped, says("m2", [{ type: "text", text: "y" }])]))).toEqual(["success", "abort stream-truncated"]);
    expect(closes(run([stopped, text]))).toEqual(["abort cancelled"]);
  });
  it("a question of another session, asked again, stands in a turn of its own beside the open one", () => {
    const evs = run([text, { type: "__host_asked_again__", sessionId: "s2", ask: { askId: "again", kind: "approval", toolCallId: "t9" } }, says("m1", [{ type: "text", text: "y" }]), result]);
    expect(waits(evs)).toEqual([["again"]]);
    expect(evs.filter((e) => e.type === "turn.start").map((e) => e.type === "turn.start" && e.threadId)).toEqual(["s1", "s2"]);
    expect(closes(evs)).toEqual(["paused", "success"]);
  });
  it("a parked call whose question the app has reported under the package's id is asked once and named once", () => {
    const parks: Json = { ...result, stop_reason: "tool_deferred", deferred_tool_use: { id: "t1", name: "mcp__app__pay", input: {} } };
    for (const between of [[], [{ type: HOST_ASK_END, askId: PARKED }]]) {
      const evs = run([says("m1", [call("t1")]), ask("t1", PARKED), ...between, parks]);
      expect([asks(evs).length, waits(evs)]).toEqual([1, [[PARKED]]]);
    }
  });
  it("in a run that fails it stands in the failed turn, which does not wait", () => {
    const evs = run([form(), { ...result, is_error: true, subtype: "error_during_execution", errors: ["x"] }]);
    expect(closes(evs)).toEqual(["error"]);
    expect(evs.map((e) => e.type)).toContain("hitl.ask");
  });
  it("after the stream broke off nobody is asked, also after something that can't be read", () => {
    for (const late of [form(), ask("t1"), ask("t9")]) {
      const n = createClaudeNormalizer({ invokeId: "i" });
      const evs = [...n.push(says("m1", [call("t1")])), ...n.flush()];
      expect(closes(evs)).toEqual(["abort stream-truncated"]);
      const bad = new Proxy({}, { get: () => { throw new Error("x"); }, ownKeys: () => { throw new Error("x"); } });
      const after = [...n.push(bad), ...n.push(late), ...n.flush()];
      expect([asks(after), signs(after).at(-1)]).toEqual([[], sign()]);
      expect([...evs, ...after].map((e) => e.seq)).toEqual([...evs, ...after].map((_, i) => i));
    }
  });
});

describe("the app stopped the run", () => {
  it("a turn that is still open at the end closes as cancelled; without the report the stream broke off", () => {
    expect(closes(run([says("m1", [call("t1")]), stopped]))).toEqual(["abort cancelled"]);
    expect(closes(run([says("m1", [call("t1")])]))).toEqual(["abort stream-truncated"]);
  });
  it("what Claude Code still finished stays finished, and a later run is not stopped by it", () => {
    expect(closes(run([says("m1", [{ type: "text", text: "x" }]), stopped, result, says("m2", [{ type: "text", text: "y" }])]))).toEqual(["success", "abort stream-truncated"]);
  });
});

describe("every other report", () => {
  it("that Claude Code's own messages make needless changes nothing", () => {
    const frames = [says("m1", [call("t1")]), answer("t1"), result];
    const said = run(frames);
    expect(run([says("m1", [call("t1")]), { type: HOST_DENIED, toolCallId: "t9" }, answer("t1"), result, { type: HOST_COMPLETE }, stopped])).toEqual(said);
  });
  it("of a question that is none leaves the one sign, and shows nothing of itself, also on request", () => {
    for (const bad of [{ planted: 1 }, "planted", { askId: "a", message: "planted" }]) {
      const evs = createClaudeNormalizer({ carryOriginal: true }).push({ type: HOST_ASK, ask: bad });
      expect(signs(evs)).toEqual([sign("malformed")]);
      expect([evs.length, JSON.stringify(evs).includes("planted")]).toEqual([1, false]);
    }
  });
  it("that is malformed is an error event, and shows nothing of itself", () => {
    for (const bad of [{ type: HOST_DENIED, toolCallId: 5, planted: 1 }]) {
      const evs = createClaudeNormalizer().push(bad);
      expect(evs).toMatchObject([{ type: "error", code: "malformed_host_report" }]);
      expect(JSON.stringify(evs)).not.toContain("planted");
    }
  });
});
