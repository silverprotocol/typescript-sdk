// A question of the main agent that comes between two runs: the next run waits in it, though none of its messages was read yet.
import { approvalAskId, AgEvent, HOST_ASK, HOST_ASK_END, HOST_CANCELLED, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

/** The id of the question for the parked call. */
const PARKED = approvalAskId("t1", { pause: "s1", toolName: "mcp__app__pay", arguments: {} });
type Json = { [k: string]: JsonValue };
const usage = { input_tokens: 1, output_tokens: 1 };
const frame = (type: string, uuid: string, more: Json): Json => ({ type, uuid, session_id: "s1", parent_tool_use_id: null, ...more });
const says = (id: string, content: JsonValue[], more: Json = {}): Json => frame("assistant", `u-${id}`, { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage }, ...more });
const call = (id: string, name = "mcp__app__pay"): Json => ({ type: "tool_use", id, name, input: {} });
const answer = (id: string): Json => frame("user", `a-${id}`, { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const ends = (id: string, more: Json = {}): Json => frame("result", id, { subtype: "success", is_error: false, result: "r", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
const fails = (id: string, more: Json = {}): Json => ends(id, { subtype: "error_during_execution", is_error: true, errors: ["x"], ...more });
const stopped = fails("r1", { terminal_reason: "aborted_streaming" });
const text = [{ type: "text", text: "x" }];
const ask = (askId = "a1", of: Json = { ofMainAgent: true }, more: Json = {}): Json => ({ type: HOST_ASK, ask: { askId, kind: "approval", toolCallId: "t2", duringRun: true, ...more }, ...of });
/** The next run: its call waits in the question, then has its result. */
const next = [says("m2", [call("t2")]), answer("t2"), ends("r2")];

function run(frames: readonly JsonValue[], options: { carryOriginal?: boolean } = {}) {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  for (const [at, e] of evs.entries()) expect(AgEvent.safeParse(e).success && e.seq === at, JSON.stringify(e)).toBe(true);
  const fold = new Reducer();
  for (const e of evs) fold.push(e);
  expect(fold.needsResync).toBe(false);
  const { turns } = fold.result();
  return {
    evs,
    turns: turns.map(({ outcome, usage: counted }) => `${outcome?.type}${counted === undefined ? "" : " counted"}`),
    asked: evs.flatMap((e) => (e.type === "hitl.ask" ? [[e.askId, turns.findIndex(({ turnId }) => turnId === e.turnId)]] : [])),
    signs: evs.flatMap((e) => (e.type === "ext.anthropic.unparsed" ? [`${String(Reflect.get(e, "reason"))} ${String(Reflect.get(e, "name"))}`] : [])),
  };
}
const REFUSED = [`unplaced ${HOST_ASK}`];

describe("a main agent's question between two runs", () => {
  it.each([["failed", fails("r1"), "error counted"], ["ended well", ends("r1"), "success counted"]])("after a run that %s it is asked in the turn of the run that starts", (_, end, first) => {
    const { turns, asked, signs } = run([says("m1", text), end, ask(), ...next]);
    expect({ turns, asked, signs }).toEqual({ turns: [first, "success counted"], asked: [["a1", 1]], signs: [] });
  });
  it("gives the same turns, asks and closes as one that is read after the run's first message", () => {
    const early = run([says("m1", text), fails("r1"), ask(), ...next]);
    const late = run([says("m1", text), fails("r1"), says("m2", [call("t2")]), ask(), answer("t2"), ends("r2")]);
    expect([early.turns, early.asked]).toEqual([late.turns, late.asked]);
  });
  it("if the run that starts fails too, that turn closes with its error", () => {
    expect(run([says("m1", text), fails("r1"), ask(), says("m2", [call("t2")]), fails("r2")]).turns).toEqual(["error counted", "error counted"]);
  });
  it("without a run after it, its turn waits", () => {
    expect(run([says("m1", text), fails("r1"), ask()]).turns).toEqual(["error counted", "paused"]);
  });
  it("closes the turn of a question alone that stands before it", () => {
    const alone: Json = { type: HOST_ASK, ask: { askId: "f1", kind: "form", toolCallId: "t9" } };
    const { turns, asked } = run([says("m1", text), ends("r1"), alone, ask(), ...next]);
    expect({ turns, asked }).toEqual({ turns: ["success counted", "paused", "success counted"], asked: [["f1", 1], ["a1", 2]] });
  });
  it("after a stop of the app, once the stopped run's end was read, it is asked", () => {
    const { turns, asked } = run([says("m1", text), { type: HOST_CANCELLED }, stopped, ask(), ...next]);
    expect({ turns, asked }).toEqual({ turns: ["aborted counted", "success counted"].map((one) => (one.startsWith("aborted") ? "aborted" : one)), asked: [["a1", 1]] });
  });
  it.each([["ended well", ends("r1"), "success"], ["failed", fails("r1"), "error"]])("a stop that comes only after a run that %s is not for the next one, and a later stop is", (_, end, first) => {
    const late = [says("m1", text), end, { type: HOST_CANCELLED }];
    expect(run([...late, ask(), ...next])).toMatchObject({ turns: [`${first} counted`, "success counted"], asked: [["a1", 1]], signs: [] });
    expect(run([...late, ask("a1", {}), ...next])).toMatchObject({ asked: [], signs: REFUSED });
    // One that is refused for another reason leaves the stop as it was.
    expect(run([says("m0", [call("t2")]), answer("t2"), ...late, ask(), ask("a2", {}, { toolCallId: "t3" })])).toMatchObject({ asked: [], signs: [...REFUSED, ...REFUSED] });
    expect(run([...late, ask(), says("m2", [call("t2")]), { type: HOST_CANCELLED }])).toMatchObject({ turns: [`${first} counted`, "aborted"], asked: [["a1", 1]] });
  });
  it("after a pause it is asked under an id of its own, and the pause keeps its question", () => {
    const parked = ends("r1", { stop_reason: "tool_deferred", terminal_reason: "tool_deferred", deferred_tool_use: { id: "t1", name: "mcp__app__pay", input: {} } });
    const { evs, turns, asked, signs } = run([says("m1", [call("t1")]), parked, ask(PARKED), ask(), ...next]);
    expect({ turns, asked, signs }).toEqual({ turns: ["paused counted", "success counted"], asked: [[PARKED, 0], ["a1", 1]], signs: REFUSED });
    expect(evs.find(({ type }) => type === "turn.done")).toMatchObject({ outcome: { asks: [{ askId: PARKED }] } });
  });
});

describe("who is not asked between two runs", () => {
  it.each([["says nothing of the agent", {}], ["says that it is not the main agent", { ofMainAgent: false }], ["says it in another form", { ofMainAgent: "yes" }]])("after a failed run, if the app %s", (_, of) => {
    const { turns, asked, signs } = run([says("m1", text), fails("r1"), ask("a1", of), ...next]);
    expect({ turns, asked, signs }).toEqual({ turns: ["error counted", "success counted"], asked: [], signs: REFUSED });
  });
  it("after a stop of the app whose run has not ended yet", () => {
    expect(run([says("m1", text), { type: HOST_CANCELLED }, ask(), stopped])).toMatchObject({ asked: [], signs: REFUSED });
  });
  it("after a failure that the app reported, also when Claude Code had said it before", () => {
    const threw = { type: "__host_error__", code: "E", message: "m" };
    for (const before of [[says("m1", text)], [says("m1", text), fails("r1")]]) expect(run([...before, threw, ask()])).toMatchObject({ asked: [], signs: REFUSED });
  });
  it("without `duringRun` nothing changes", () => {
    expect(run([says("m1", text), ends("r1"), ask("a1", { ofMainAgent: true }, { duringRun: false }), ...next]).turns).toEqual(["success counted", "paused", "success counted"]);
  });
  it("nothing of what the app said of the agent goes out", () => {
    for (const end of [ends("r1"), fails("r1")]) expect(JSON.stringify(run([says("m1", text), end, ask("a1", { ofMainAgent: true, agentID: "PLANTED" }), ...next], { carryOriginal: true }).evs)).not.toMatch(/PLANTED|ofMainAgent/);
  });
});

describe("the end of a question that can't be read", () => {
  it.each([["no id", {}], ["a number", { askId: 7 }], ["an id that throws", Object.defineProperty({}, "askId", { enumerable: true, get: () => { throw new Error("PLANTED"); } })]])("%s: one sign, no error, and the question goes on waiting", (_, given) => {
    const bad: Json = { type: HOST_ASK_END };
    Object.defineProperties(bad, Object.getOwnPropertyDescriptors(given));
    const { evs, turns, signs } = run([says("m2", [call("t2")]), ask(), bad, ends("r1")]);
    expect({ turns, signs }).toEqual({ turns: ["paused counted"], signs: [`malformed ${HOST_ASK_END}`] });
    expect(evs.filter(({ type }) => type === "error")).toEqual([]);
    expect(JSON.stringify(evs)).not.toContain("PLANTED");
  });
});
