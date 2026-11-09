/**
 * The aggregate window across a state record (§8.0 item 3): an event whose
 * only payload is `actions.stateDelta`.
 *
 * `@google/adk` 2.4.0's planning response processor yields one from inside a
 * model call whenever a planner writes state (dist/esm/agents/processors/
 * nl_planning_processor.js :77-84), before the call's next chunk or its
 * repeat, and once per LlmResponse, so it can fall before any chunk and before
 * the aggregate. The record ends no call: the call's text renders once and the
 * record still maps to its state.delta. ADK's after-agent state record has the
 * same shape and ends the call it follows; the record holds the window and the
 * source's next event decides. ADK marks its chunks `partial: true` and its
 * repeat `partial: false` (dist/esm/utils/streaming_utils.js :244, :255, :355
 * at 2.4.0; :243, :254, :355 at 2.2.1), and llm_agent.js mints a fresh id
 * after every non-partial event, the record included (:1010-1012 at 2.4.0;
 * 2.2.1 mints after every event, :945), so the rows below rotate ids the same
 * way. This line keys the window by turn, so a record holds it only when the
 * record's source streamed its last chunk.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, Reducer } from "@silverprotocol/core";
import { ADK_HOST_COMPLETE_TYPE, createAdkNormalizer, type AdkEvent } from "./index.js";

const INV = "e-inv-1";
const actions = (stateDelta: Record<string, number>) => ({
  stateDelta,
  artifactDelta: {},
  requestedAuthConfigs: {},
  requestedToolConfirmations: {},
});

/** One streamed call as ADK yields it: S a planner's state record, P a chunk, F the call's repeat. */
function call(shape: string, opts: { branch?: string; finalText?: string } = {}): AdkEvent[] {
  const chunks = ["Hel", "lo"];
  const where = { invocationId: INV, author: "planner_agent", ...(opts.branch !== undefined ? { branch: opts.branch } : {}) };
  let ids = 0;
  let current = `m${ids++}`;
  let step = 0;
  let chunk = 0;
  const out: AdkEvent[] = [];
  for (const c of shape) {
    if (c === "S") {
      out.push({ ...where, id: `s${ids++}`, actions: actions({ step: step++ }), longRunningToolIds: [] });
      current = `m${ids++}`;
    } else if (c === "P") {
      out.push({ ...where, id: current, partial: true, content: { role: "model", parts: [{ text: chunks[chunk++] }] }, actions: actions({}), longRunningToolIds: [] });
    } else {
      out.push({
        ...where,
        id: current,
        partial: false,
        finishReason: "STOP",
        content: { role: "model", parts: [{ text: opts.finalText ?? "Hello" }] },
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
        actions: actions({}),
        longRunningToolIds: [],
      });
    }
  }
  return out;
}

function run(natives: readonly AdkEvent[], hostCompletion: boolean): AgEvent[] {
  const n = createAdkNormalizer({ invokeId: "planner", ...(hostCompletion ? { hostCompletion: true } : {}) });
  return [
    ...natives.flatMap((e) => n.push(e)),
    ...(hostCompletion ? n.push({ type: ADK_HOST_COMPLETE_TYPE }) : []),
    ...n.flush(),
  ];
}
const deltas = (out: AgEvent[]) => out.flatMap((e) => (e.type === "text.delta" ? [e.delta] : []));
const stateKeys = (out: AgEvent[]) => out.flatMap((e) => (e.type === "state.delta" ? [JSON.stringify(e.patch)] : []));
/** Every text block of the folded result, in order. */
function foldedTexts(out: AgEvent[]): string[] {
  const r = new Reducer();
  for (const e of out) r.push(e);
  return r.result().messages.flatMap((m) => m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])));
}

const ROWS = ["PPF", "PPSF", "PSPF", "SPSPSF"] as const;

describe("createAdkNormalizer — a state record inside a streamed call (§8.0 item 3)", () => {
  for (const host of [false, true]) {
    for (const shape of ROWS) {
      it(`${shape}, hostCompletion=${host}: the call's text renders once: its chunks, and no block for the repeat`, () => {
        const out = run(call(shape), host);
        expect(deltas(out)).toEqual(["Hel", "lo"]);
        expect(foldedTexts(out)).toEqual(["Hel", "lo"]);
        expect(out.filter((e) => e.type === "turn.done")).toHaveLength(1);
      });
    }
  }

  it("each record still maps to its own state.delta, in place (absent records ⇒ the PPF stream)", () => {
    for (const shape of ROWS) {
      const records = [...shape].filter((c) => c === "S").length;
      const nonEmpty = stateKeys(run(call(shape), false)).filter((p) => p !== "{}");
      expect(nonEmpty, shape).toHaveLength(records);
    }
    const strip = (out: AgEvent[]) => out.filter((e) => e.type !== "state.delta").map((e) => e.type);
    for (const shape of ROWS) expect(strip(run(call(shape), true)), shape).toEqual(strip(run(call("PPF"), true)));
  });

  it("a record under a branch holds that branch's window the same way", () => {
    for (const shape of ROWS) expect(deltas(run(call(shape, { branch: "root.planner_agent" }), true)), shape).toEqual(["Hel", "lo"]);
  });

  it("the repeat's text beyond the streamed chunks still renders as its tail after a record", () => {
    expect(deltas(run(call("PPSF", { finalText: "HelloX" }), true))).toEqual(["Hel", "lo", "X"]);
  });

  it("control: a text without a partial flag after the record (an after-agent record, then a callback's text) is a new text and renders in full", () => {
    const callbackText: AdkEvent = { invocationId: INV, author: "planner_agent", id: "cb-1", content: { role: "model", parts: [{ text: "Hel" }] }, actions: actions({}), longRunningToolIds: [] };
    const natives = [...call("PPS"), callbackText];
    for (const host of [false, true]) expect(deltas(run(natives, host)), `host=${host}`).toEqual(["Hel", "lo", "Hel"]);
  });

  it("two records in a row hold the window as one: the call's text renders once", () => {
    for (const host of [false, true]) expect(deltas(run(call("PPSSF"), host)), `host=${host}`).toEqual(["Hel", "lo"]);
  });

  it("control: a record whose stateDelta is empty is not a state record: it closes the window as before, so a later repeat-looking text renders", () => {
    const [p1, p2] = call("PP");
    const empty: AdkEvent = { invocationId: INV, author: "planner_agent", id: "e-1", actions: actions({}), longRunningToolIds: [] };
    const later: AdkEvent = { invocationId: INV, author: "planner_agent", id: "t-1", partial: false, content: { role: "model", parts: [{ text: "Hel" }] }, actions: actions({}), longRunningToolIds: [] };
    for (const host of [false, true]) expect(deltas(run([p1!, p2!, empty, later], host)), `host=${host}`).toEqual(["Hel", "lo", "Hel"]);
  });

  it("control: a record of another source holds nothing: it ends the turn's window as any event without a partial flag did before", () => {
    const [p1, p2, f] = call("PPF");
    const other: AdkEvent = { invocationId: INV, author: "other_agent", id: "s-o", actions: actions({ k: 1 }), longRunningToolIds: [] };
    expect(deltas(run([p1!, p2!, other, f!], true))).toEqual(["Hel", "lo", "Hello"]);
  });

  it("control: another source's record during a hold closes the window: that source's next text renders in full", () => {
    const [p1, p2, s] = call("PPS");
    const other: AdkEvent = { invocationId: INV, author: "other_agent", id: "s-o", actions: actions({ k: 1 }), longRunningToolIds: [] };
    const otherText: AdkEvent = { invocationId: INV, author: "other_agent", id: "o-2", partial: false, content: { role: "model", parts: [{ text: "Hel" }] }, actions: actions({}), longRunningToolIds: [] };
    expect(deltas(run([p1!, p2!, s!, other, otherText], true))).toEqual(["Hel", "lo", "Hel"]);
  });

  it("control: a record under another branch of the same author holds nothing", () => {
    const [p1, p2, f] = call("PPF", { branch: "root.a" });
    const [s] = call("S", { branch: "root.b" });
    expect(deltas(run([p1!, p2!, s!, f!], true))).toEqual(["Hel", "lo", "Hello"]);
  });

  it("control: another source's record ends the turn's window as before: that source's repeat then renders", () => {
    const [p1, p2] = call("PP");
    const rec: AdkEvent = { invocationId: INV, author: "other_agent", id: "s-o", actions: actions({ k: 1 }), longRunningToolIds: [] };
    const bChunk: AdkEvent = { invocationId: INV, author: "other_agent", id: "o-1", partial: true, content: { role: "model", parts: [{ text: "Do" }] }, actions: actions({}), longRunningToolIds: [] };
    const bFinal: AdkEvent = { invocationId: INV, author: "other_agent", id: "o-1", partial: false, content: { role: "model", parts: [{ text: "Done." }] }, actions: actions({}), longRunningToolIds: [] };
    expect(deltas(run([p1!, p2!, rec, bFinal], true))).toEqual(["Hel", "lo", "Done."]);
    expect(deltas(run([p1!, p2!, rec, bChunk, bFinal], true))).toEqual(["Hel", "lo", "Do", "ne."]);
  });

  it("a same-source function-call chunk after a record keeps the window: the repeat renders nothing", () => {
    const [p1, p2, s, f] = call("PPSF");
    const callChunk: AdkEvent = { invocationId: INV, author: "planner_agent", id: "m9", partial: true, content: { role: "model", parts: [{ functionCall: { name: "lookup", args: {} } }] }, actions: actions({}), longRunningToolIds: [] };
    expect(deltas(run([p1!, p2!, s!, callChunk, f!], true))).toEqual(["Hel", "lo"]);
  });

  it("control: another source's text without a partial flag during a hold renders in full", () => {
    const [p1, p2, s] = call("PPS");
    const otherText: AdkEvent = { invocationId: INV, author: "other_agent", id: "o-3", content: { role: "model", parts: [{ text: "Hel" }] }, actions: actions({}), longRunningToolIds: [] };
    expect(deltas(run([p1!, p2!, s!, otherText], true))).toEqual(["Hel", "lo", "Hel"]);
  });

  it("a same-source chunk after a record, then another source's chunk: the first repeat renders nothing, the other renders in full (the window is per turn)", () => {
    const [p1, p2, s] = call("PPS");
    const x: AdkEvent = { invocationId: INV, author: "planner_agent", id: "m9", partial: true, content: { role: "model", parts: [{ text: "X" }] }, actions: actions({}), longRunningToolIds: [] };
    const wor: AdkEvent = { invocationId: INV, author: "other_agent", id: "o-4", partial: true, content: { role: "model", parts: [{ text: "Wor" }] }, actions: actions({}), longRunningToolIds: [] };
    const aFinal: AdkEvent = { invocationId: INV, author: "planner_agent", id: "m9", partial: false, content: { role: "model", parts: [{ text: "HelloX" }] }, actions: actions({}), longRunningToolIds: [] };
    const bFinal: AdkEvent = { invocationId: INV, author: "other_agent", id: "o-4", partial: false, content: { role: "model", parts: [{ text: "World" }] }, actions: actions({}), longRunningToolIds: [] };
    expect(deltas(run([p1!, p2!, s!, x, wor, aFinal, bFinal], true))).toEqual(["Hel", "lo", "X", "Wor", "World"]);
  });

  it("control: a held window closes first when the turn's next event comes from another source", () => {
    const [p1, p2, s, f] = call("PPSF");
    // Another source's repeat-looking text, even one marked `partial: false`, is not this call's: it renders in full.
    const otherRepeat: AdkEvent = { invocationId: INV, author: "other_agent", id: "o-1", partial: false, content: { role: "model", parts: [{ text: "Hel" }] }, actions: actions({}), longRunningToolIds: [] };
    expect(deltas(run([p1!, p2!, s!, otherRepeat, f!], true))).toEqual(["Hel", "lo", "Hel", "Hello"]);
  });
});
