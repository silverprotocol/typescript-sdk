/**
 * What still comes of a run after its turn has ended: a turn takes nothing after its end and has only one, so that a
 * reader never has to load the conversation again.
 */
import { type AgEvent, AgEvent as AgEventSchema, HOST_ASK, HOST_CANCELLED, HOST_COMPLETE, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (parts: Obj[] | undefined, extra: Obj = {}): Obj => ({ invocationId: "i", author: "a", ...(parts !== undefined ? { content: { role: "model", parts } } : {}), ...extra });
const chunk = ev([{ text: "Hel" }], { partial: true });
const call = (id: string): Obj => ev([{ functionCall: { id, name: "pay", args: {} } }]);
const result = (id: string): Obj => ev([{ functionResponse: { id, name: "pay", response: { ok: true } } }]);
const seal = ev(undefined, { errorCode: "INVOCATION_ABORTED", errorMessage: "Invocation was aborted by client." });
const failed: Obj = { type: "__host_error__", code: "E", message: "m" };
const cancelled: Obj = { type: HOST_CANCELLED };
const complete: Obj = { type: HOST_COMPLETE };
const final = ev([{ text: "Done." }], { finishReason: "STOP", turnComplete: true });
const LATE: { [name: string]: Obj } = {
  "a piece of text": chunk, "a text": ev([{ text: "Late" }]), "a call": call("c9"), "a call's result": result("c1"), "speech": ev(undefined, { outputTranscription: { text: "Hi", finished: true } }),
  "a signature": ev([{ thoughtSignature: "s" }]), "a final answer": final, "a record": ev(undefined, { citationMetadata: { citations: [{ title: "t" }] } }),
  "the end of a Live answer": ev(undefined, { turnComplete: true }), "an interruption": ev(undefined, { interrupted: true }), "an error": ev(undefined, { errorCode: "E2", errorMessage: "m" }), "the seal": seal,
  "a token count": ev(undefined, { usageMetadata: { promptTokenCount: 1, responseTokenCount: 1, totalTokenCount: 2 } }), "shared state": ev(undefined, { actions: { stateDelta: { a: 1 } } }),
};
const ENDS: { [name: string]: Obj[] } = {
  "the app's stop": [call("c1"), chunk, cancelled],
  "the app's stop after an interruption": [chunk, ev(undefined, { interrupted: true }), cancelled],
  "an error that the app reports": [call("c1"), chunk, failed],
  "ADK's seal of an aborted run": [chunk, seal],
  "an error of ADK's and the run's end": [chunk, ev(undefined, { errorCode: "E", errorMessage: "m" }), complete],
  "the run's end": [chunk, complete],
  "a pause": [call("c1"), { type: HOST_ASK, ask: { askId: "q1", kind: "approval", toolCallId: "c1" } }, complete],
};

function drive(natives: Obj[]): { out: AgEvent[]; ends: string[] } {
  const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true });
  const out = [...natives.flatMap((e) => n.push(structuredClone(e))), ...n.flush()];
  const reader = new Reducer();
  const ended = new Map<string, number>();
  for (const e of out) {
    expect(AgEventSchema.safeParse(e).success, e.type).toBe(true);
    reader.push(e);
    if (e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort") ended.set(String(e.turnId), (ended.get(String(e.turnId)) ?? 0) + 1);
  }
  expect(reader.needsResync).toBe(false);
  expect([...ended.values()].every((times) => times === 1)).toBe(true);
  return { out, ends: out.flatMap((e) => (e.type === "turn.done" ? ["done"] : e.type === "turn.error" ? ["error"] : e.type === "turn.abort" ? [String(e.reason)] : [])) };
}

describe.each(Object.entries(ENDS))("after %s", (_name, run) => {
  it.each(Object.entries(LATE))("%s stops no reader, and no turn ends twice", (_late, event) => {
    for (const natives of [[...run, event], [...run, event, event], [ev(undefined, { liveSessionResumptionUpdate: { newHandle: "h" } }), ...run, event]]) drive(natives);
  });
});

describe("a run that was stopped or failed", () => {
  it.each(["the app's stop", "an error that the app reports", "ADK's seal of an aborted run"])("%s: later content opens no turn, and one notice says that something came", (name) => {
    const run = ENDS[name]!;
    const { ends } = drive(run);
    const { out, ends: later } = drive([...run, LATE["a text"]!, LATE["a call"]!, final]);
    expect(later).toEqual(ends);
    expect(JSON.stringify(out)).not.toMatch(/Late|"c9"|Done/);
    expect(out.filter((e) => e.type === "ext.google.unparsed")).toMatchObject([{ unit: "event", reason: "unplaced" }]);
    // ADK's own word that the run was aborted adds nothing, and shared state still counts.
    expect(drive([...run, seal]).out).toEqual(drive(run).out);
    expect(drive([...run, LATE["shared state"]!]).out.at(-1)).toMatchObject({ type: "state.delta" });
  });

  it("the next run has a turn of its own, and so has a run that goes on after an answer", () => {
    expect(drive([...ENDS["the app's stop"]!, { ...final, invocationId: "j" }, complete]).ends).toEqual(["cancelled", "done"]);
    expect(drive([...ENDS["a pause"]!, final, complete]).ends).toEqual(["done", "done"]);
  });
});
