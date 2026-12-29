// The server's own report on its inputs, pushed between the messages of Claude Code.
import { type AgEvent, HOST_ASK, HOST_INPUT_REPORT, type JsonValue, Reducer, StreamAssembler } from "@silverprotocol/core";
import { describe, expect, it, vi } from "vitest";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const frame = (type: string, more: Json): Json => ({ type, uuid: `u-${type}`, session_id: "s1", parent_tool_use_id: null, ...more });
const usage = { input_tokens: 1, output_tokens: 1 };
const says = (id: string): Json => frame("assistant", { message: { id, type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "x" }], stop_reason: null, usage } });
const ends = frame("result", { subtype: "success", is_error: false, num_turns: 1, result: "x", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] });
const report = (reportNumber: number, ...running: Json[]): Json => ({ type: HOST_INPUT_REPORT, inputs: [{ inputId: "in1", reportNumber, turnIds: ["turn_m1"], asks: [], running }] });

function run(natives: readonly Json[], threadId?: string) {
  const n = createClaudeNormalizer({ invokeId: "i", ...(threadId !== undefined ? { threadId } : {}) });
  const events = [...natives.flatMap((one) => n.push(one)), ...n.flush()];
  expect(events.map(({ seq }) => seq)).toEqual(events.map((_, i) => i));
  const reducer = new Reducer();
  for (const one of events) reducer.push(one);
  expect(reducer.needsResync).toBe(false);
  return { events, result: reducer.result() };
}

describe("the server's report on its inputs", () => {
  it("stands between two turns of a run, and a client finds the newest", () => {
    const { events, result } = run([says("m1"), ends, report(1, { id: "task1" }), says("m2"), ends, report(2)]);
    expect(events.filter(({ type }) => type === "input.update")).toHaveLength(2);
    expect(result.inputs).toEqual([{ inputId: "in1", reportNumber: 2, turnIds: ["turn_m1"], asks: [], running: [], threadId: "s1" }]);
    expect(result.turns.map(({ outcome }) => outcome?.type)).toEqual(["success", "success"]);
  });
  it("names the app's thread where the app has set one", () => {
    expect(run([says("m1"), ends, report(1)], "mine").result.inputs?.[0]?.threadId).toBe("mine");
  });
  it("stands in the question's thread where no message has named a session", () => {
    const { events, result } = run([{ type: HOST_ASK, ask: { askId: "a1", kind: "form", message: "?" } }, report(1)]);
    expect(result.inputs?.[0]?.threadId).toBe(events.flatMap((e) => (e.type === "turn.start" ? [e.threadId] : []))[0]);
  });
  it("draws nothing by chance for a message that is no report", () => {
    const random = vi.spyOn(globalThis.crypto, "randomUUID");
    createClaudeNormalizer().push({ type: "system", subtype: "made_up" });
    expect(random).not.toHaveBeenCalled();
    random.mockRestore();
  });
  it("is refused while a turn is open, and the run goes on as without it", () => {
    const { events, result } = run([says("m1"), report(1), ends]);
    expect(events.filter(({ type }) => type.startsWith("ext."))).toMatchObject([{ type: "ext.anthropic.unparsed", unit: "event", reason: "unplaced", name: HOST_INPUT_REPORT }]);
    expect([result.inputs, result.turns.map(({ outcome }) => outcome?.type)]).toEqual([undefined, ["success"]]);
  });
  it("closes the turn of a question alone, but not one that a run waits in", () => {
    const ask = (more: Json): Json => ({ type: HOST_ASK, ask: { askId: "a1", kind: "approval", toolCallId: "c1", message: "?", ...more } });
    const alone = run([says("m1"), ends, ask({}), report(1)]);
    expect([alone.result.inputs?.length, alone.result.turns.map(({ outcome }) => outcome?.type)]).toEqual([1, ["success", "paused"]]);
    const waits = run([ask({ duringRun: true }), report(1), says("m1"), ends]);
    expect([waits.result.inputs, waits.result.turns]).toMatchObject([undefined, [{}]]);
  });
});

describe("a report and a fault of the package", () => {
  const ask = (askId: string, more: Json = {}): Json => ({ type: HOST_ASK, ask: { askId, kind: "form", message: "?", ...more } });
  /** The events of a run in which the package fails at one native, and those of the same run without that native. */
  function atFault(before: readonly Json[], bad: Json, after: readonly Json[]) {
    const drain = StreamAssembler.prototype.drain;
    let isArmed = false;
    const spy = vi.spyOn(StreamAssembler.prototype, "drain").mockImplementation(function (this: StreamAssembler) {
      const out = drain.call(this);
      if (isArmed) {
        isArmed = false;
        throw new Error("planted");
      }
      return out;
    });
    try {
      const [n, twin] = [createClaudeNormalizer({ invokeId: "i" }), createClaudeNormalizer({ invokeId: "i" })];
      const first = before.flatMap((one) => n.push(one));
      isArmed = true;
      const fault = n.push(bad);
      expect(isArmed).toBe(false);
      expect(fault).toMatchObject([{ type: "error", message: "normalizer error" }]);
      const later: AgEvent[] = [...after.flatMap((one) => n.push(one)), ...n.flush()];
      expect(before.flatMap((one) => twin.push(one))).toEqual(first);
      const expected = [...after.flatMap((one) => twin.push(one)), ...twin.flush()];
      expect(later).toEqual(expected.map((one) => ({ ...one, seq: one.seq + 1 })));
      const all = [...first, ...fault, ...later];
      expect(all.map(({ seq }) => seq)).toEqual(all.map((_, i) => i));
      const reducer = new Reducer();
      for (const one of all) reducer.push(one);
      expect(reducer.needsResync).toBe(false);
      return { later, result: reducer.result() };
    } finally {
      spy.mockRestore();
    }
  }
  const updates = (events: readonly AgEvent[]): number => events.filter(({ type }) => type === "input.update").length;

  it("a report from before the fault is not sent again, and the next one is", () => {
    const { later, result } = atFault([says("m1"), ends, report(1, { id: "task1" })], says("mx"), [says("m2"), ends, report(2)]);
    expect([updates(later), result.inputs?.[0]?.reportNumber, result.turns.length]).toEqual([1, 2, 2]);
  });
  it("a fault at the report itself loses that report alone", () => {
    const { later, result } = atFault([says("m1"), ends], report(1), [report(2)]);
    expect([updates(later), result.inputs?.[0]?.reportNumber]).toEqual([1, 2]);
  });
  it("a refused report is not taken up after the fault", () => {
    const { later, result } = atFault([says("m1"), report(1)], says("mx"), [ends]);
    expect([updates(later), result.inputs]).toEqual([0, undefined]);
  });
  it("a question's turn that a report has closed stays closed", () => {
    const { later, result } = atFault([says("m1"), ends, ask("a1", { toolCallId: "c1" }), report(1)], says("mx"), [report(2), ask("a2")]);
    expect([updates(later), result.turns.map(({ outcome }) => outcome?.type)]).toEqual([1, ["success", "paused", "paused"]]);
  });
});
