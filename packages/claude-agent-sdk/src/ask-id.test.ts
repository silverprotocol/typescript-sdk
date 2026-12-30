// The id of the question for a parked call: the same in the stream and in the converter, and another one for another call.
import { type AgEvent, approvalAskId, AgInputRefusedError, AgPausedAsk, HOST_ASK, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudeGiven, type ClaudePause, createClaudeInput, createClaudeNormalizer, type ClaudeNormalizerOptions } from "./index.js";

type Json = { [k: string]: JsonValue };
interface Call { readonly id: string; readonly name: string; readonly input: Json }
const PAY: Call = { id: "t1", name: "mcp__app__pay", input: { amount: 5, to: { b: 1, a: [1, 2] } } };
const usage = { input_tokens: 1, output_tokens: 1 };
const ends = (call: Call, session: string, uuid = "u1"): Json => ({ type: "result", uuid, session_id: session, subtype: "success", is_error: false, num_turns: 1, result: "", stop_reason: "tool_deferred", terminal_reason: "tool_deferred", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], deferred_tool_use: { ...call } });
const says = (call: Call, session: string): Json => ({ type: "assistant", uuid: "u0", session_id: session, parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", ...call }], stop_reason: null, usage } });
function inStream(frames: Json[], options: ClaudeNormalizerOptions = {}): string {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const events: AgEvent[] = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  const asked = events.flatMap((e) => (e.type === "hitl.ask" ? [e.askId] : []));
  const waits = events.flatMap((e) => (e.type === "turn.done" && typeof e.outcome === "object" && e.outcome !== null && "asks" in e.outcome && Array.isArray(e.outcome.asks) ? e.outcome.asks.map((one) => AgPausedAsk.parse(one).askId) : []));
  expect(waits).toEqual(asked);
  expect(asked).toHaveLength(1);
  return asked.join();
}
const pause = (call: Call, sessionId: string): ClaudePause => ({ type: "parked", sessionId, call: { ...call }, inputIds: ["in1"] });
const inConverter = (call: Call, session: string): string => createClaudeInput().openAsks(pause(call, session)).map(({ ask }) => ask.askId).join();
/** From both sides, which have to agree. */
function idOf(call: Call = PAY, session = "s1"): string {
  const id = inStream([says(call, session), ends(call, session)]);
  expect(inConverter(call, session)).toBe(id);
  return id;
}
const yes = (askId: string): ClaudeGiven[] => [{ forInputId: "in1", answers: [{ askId, status: "resolved" }] }];

describe("the id of the question for a parked call", () => {
  it("is core's, of the session, the tool and its arguments", () => {
    expect(idOf()).toBe(approvalAskId("t1", { pause: "s1", toolName: PAY.name, arguments: PAY.input }));
  });
  it("is the same when the pause is reported again, in another process and after a database", () => {
    expect(inStream([ends(PAY, "s1", "another")])).toBe(idOf());
    expect(idOf({ ...PAY, input: { to: { a: [1, 2], b: 1 }, amount: 5.0 } })).toBe(idOf());
  });
  it("is another one for other arguments, another tool, another session and another call", () => {
    const all = [idOf(), idOf({ ...PAY, input: { ...PAY.input, amount: 6 } }), idOf({ ...PAY, name: "mcp__app__refund" }), idOf(PAY, "s2"), idOf({ ...PAY, id: "t2" })];
    expect(new Set(all).size).toBe(all.length);
  });
  it("an answer to one of them counts for no other, nor does the form of an older version", () => {
    const converter = createClaudeInput();
    const other = pause({ ...PAY, input: { amount: 5000 } }, "s1");
    expect(converter.answers(pause(PAY, "s1"), yes(idOf()), { started: [] }).native).toMatchObject({ hook: { permissionDecision: "allow" } });
    for (const id of [idOf(), "approval_t1"]) expect(() => converter.answers(other, yes(id), { started: [] })).toThrow(AgInputRefusedError);
  });
  it("a question that was open under the older form is asked again, and the new answer counts", () => {
    const converter = createClaudeInput();
    const saved = pause(PAY, "s1");
    const n = createClaudeNormalizer({ threadId: "thread" });
    const events = [...converter.openAsks(saved).flatMap(({ ask }) => n.push({ type: HOST_ASK, ask: JSON.parse(JSON.stringify(ask)) })), ...n.flush()];
    expect(events.map((e) => e.type)).toEqual(["turn.start", "hitl.ask", "turn.done"]);
    expect(events.at(-1)).toMatchObject({ outcome: { type: "paused", asks: [{ askId: idOf(), toolCallId: "t1" }] } });
    const reducer = new Reducer();
    for (const one of events) reducer.push(one);
    expect(reducer.needsResync).toBe(false);
    expect(converter.answers(saved, yes(idOf()), { started: [] }).native).toMatchObject({ hook: { permissionDecision: "allow" } });
  });
  it("two calls that differ only deeper than 900 levels, or in `__proto__`, share one", () => {
    const deep = (end: number): Json => JSON.parse(`{"d":${"[".repeat(950)}${end}${"]".repeat(950)}}`);
    expect(idOf({ ...PAY, input: deep(1) })).toBe(idOf({ ...PAY, input: deep(2) }));
    expect(idOf({ ...PAY, input: JSON.parse('{"a":1,"__proto__":{"b":2}}') })).toBe(idOf({ ...PAY, input: { a: 1 } }));
  });
  it("both sides agree where a call's id has a sign of the form, and on arguments that a text can't hold plainly", () => {
    const inputs: Json[] = [{}, { a: "\ud800" }, { a: "ü€𝄞" }, JSON.parse('{"a":1,"__proto__":{"b":2}}'), { a: "x".repeat(2_000_000) }];
    for (const input of inputs) idOf({ ...PAY, input });
    expect(idOf({ ...PAY, id: "t1@00" })).toMatch(/^approval_t1@00@[0-9a-f]{32}$/);
  });
  it("both sides agree on arguments so deep that the event is cut", () => {
    for (const [levels, open, close] of [[899, '{"d":', "}"], [1100, '{"d":', "}"], [1100, "[", "]"], [3000, "[", "]"]] as const) {
      idOf({ ...PAY, input: JSON.parse(`{"d":${open.repeat(levels)}1${close.repeat(levels)}}`) });
    }
  });
  it("no option changes it", () => {
    const frames = [says(PAY, "s1"), ends(PAY, "s1")];
    const all: ClaudeNormalizerOptions = { carryOriginal: true, carryErrorText: true, carryCost: true, carryAccountState: true, carryToolList: true, carrySessionSettings: true, carryAgentInstructions: true, carrySummary: true, carryDiagnostics: true, carryDocumentAddress: true, progress: true, threadId: "mine" };
    expect(inStream(frames, all)).toBe(idOf());
  });
});
