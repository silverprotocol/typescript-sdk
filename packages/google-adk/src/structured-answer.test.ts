/**
 * The structured answer of an agent with an output schema and tools: ADK names it in
 * `actions.setModelResponse` (@google/adk 2.6.0), first on the event of the tool
 * `set_model_response`, then on the event with the answer as text. It is the turn's result.
 */
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ANSWER: Obj = { city: "Turin", degrees: 21 };
const ev = (parts: JsonValue[], extra: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...extra });
const named = (value: JsonValue): Obj => ({ actions: { setModelResponse: value } });
const call = ev([{ functionCall: { id: "c1", name: "set_model_response", args: ANSWER } }]);
const result = ev([{ functionResponse: { id: "c1", name: "set_model_response", response: ANSWER } }], named(ANSWER));
const answer = (value: JsonValue = ANSWER, extra: Obj = {}): Obj => ev([{ text: JSON.stringify(value) }], { ...named(value), ...extra });

function outcomes(natives: Obj[], hostCompletion = true): unknown[] {
  const n = createAdkNormalizer({ invokeId: "i", hostCompletion });
  const events = [...natives.flatMap((e) => n.push(structuredClone(e))), ...(hostCompletion ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
  const reader = new Reducer();
  for (const e of events) {
    AgEvent.parse(e);
    reader.push(e);
  }
  expect(reader.needsResync).toBe(false);
  return events.flatMap((e) => (e.type === "turn.done" ? [e.outcome] : e.type === "turn.abort" || e.type === "turn.error" ? [e.type] : []));
}

describe("a structured answer that ADK names", () => {
  it("is the turn's result, with and without the host's completion", () => {
    expect(outcomes([call, result, answer()])).toEqual([{ type: "success", result: ANSWER }]);
    expect(outcomes([call, result, answer(ANSWER, { turnComplete: true, finishReason: "STOP" })], false)).toEqual([{ type: "success", result: ANSWER }]);
  });

  it("the last one counts, and a falsy one too", () => {
    expect(outcomes([answer(), answer({ city: "Rome" })])).toEqual([{ type: "success", result: { city: "Rome" } }]);
    for (const value of [0, false, "", []] as JsonValue[]) expect(outcomes([answer(value)]), JSON.stringify(value)).toEqual([{ type: "success", result: value }]);
  });

  it("not when another answer follows; thinking, a chunk and a state change are none", () => {
    expect(outcomes([answer(), ev([{ text: "Anything else?" }], { author: "b" })])).toEqual([{ type: "success" }]);
    const after = [ev([{ text: "hm", thought: true }]), ev([{ text: "chu" }], { partial: true }), ev([], { actions: { stateDelta: { k: 1 } } })];
    for (const native of after) expect(outcomes([answer(), native]), JSON.stringify(native)).toEqual([{ type: "success", result: ANSWER }]);
  });

  it("belongs to its own turn, and a turn that waits or failed has none", () => {
    const done: Obj = { turnComplete: true, finishReason: "STOP" };
    expect(outcomes([answer(ANSWER, done), ev([{ text: "Next." }], done)], false)).toEqual([{ type: "success", result: ANSWER }, { type: "success" }]);
    expect(outcomes([answer(), ev([{ functionCall: { id: "q", name: "adk_request_input", args: { message: "Sure?" } } }], { longRunningToolIds: ["q"] })])).toMatchObject([{ type: "paused" }]);
    expect(outcomes([answer(), ev([], { errorCode: "X", errorMessage: "m" })])).toEqual(["turn.error"]);
    // The turn after an interrupted one, with a picture as its only content.
    const picture = ev([{ inlineData: { mimeType: "image/png", data: "AA==" } }], done);
    expect(outcomes([answer(), ev([], { interrupted: true, turnComplete: true }), picture], false)).toEqual(["turn.abort", { type: "success" }]);
  });

  it("agents side by side give none, in any order; one after them does", () => {
    const on = (branch: string, value?: JsonValue): Obj => (value === undefined ? ev([{ text: "Some text." }], { branch }) : { ...answer(value), branch });
    const none = [{ type: "success" }];
    const is = (result: JsonValue) => [{ type: "success", result }];
    const orders: Obj[][] = [
      [on("p.a", 1), on("p.b", 2)],
      [on("p.b", 2), on("p.a", 1)],
      [on("p.a", 1), on("p.b")],
      [on("p.b"), on("p.a", 1)],
      [on("a@1", 1), on("b@1", 2), on("c@1", 3)],
      [on("p.a", 1), on("p.b", 2), on("p.a", 3)],
      [on("p.a.x", 1), on("p.b", 2), on("p.a.x", 3)],
      [answer(0), on("p.a", 1), on("p.b", 2)],
    ];
    for (const natives of orders) expect(outcomes(natives), JSON.stringify(natives)).toEqual(none);
    expect(outcomes([on("p.a", 1), on("p.b", 2), answer(3)])).toEqual(is(3));
    expect(outcomes([on("p.a.x", 1), on("p.a.y", 2), on("p.a", 3)])).toEqual(is(3));
    expect(outcomes([on("p.a", 1), on("p.a", 2)])).toEqual(is(2));
    expect(outcomes([answer(1), on("p.a", 2)])).toEqual(is(2));
    expect(outcomes([on("p.a", 1), answer(2)])).toEqual(is(2));
    // `p.a` and `p.ab` are two branches.
    expect(outcomes([on("p.a", 1), on("p.ab", 2)])).toEqual(none);
  });

  it("has no copy in a raw block, and one that stands nowhere else on its event keeps it", () => {
    const raw = (natives: Obj[]) => {
      const n = createAdkNormalizer({ invokeId: "i", hostCompletion: true });
      return natives.flatMap((e) => n.push(structuredClone(e))).filter((e) => e.type === "content.block" && JSON.stringify(e.block).includes("setModelResponse")).length;
    };
    const wrapped = (key: string, value: JsonValue) => ev([{ functionResponse: { id: "c1", name: "set_model_response", response: { [key]: value } } }], named(value));
    for (const natives of [[call, result, answer()], [answer({ degrees: 21, city: "Turin" })], [ev([{ text: "Turin" }], named("Turin"))], [wrapped("result", 7)], [wrapped("results", ["a"])]]) expect(raw(natives), JSON.stringify(natives)).toBe(0);
    const alone = [ev([], named(ANSWER)), ev([{ text: "It is warm." }], named(ANSWER)), ev([{ text: JSON.stringify(ANSWER), thought: true }], named(ANSWER)), wrapped("other", 7), ev([{ functionResponse: { id: "c1", name: "t", response: { result: 7, more: 1 } } }], named(7))];
    for (const native of alone) expect(raw([native]), JSON.stringify(native)).toBe(1);
  });

  it("the app's checked answer is the result, also in place of ADK's, and only with the host's completion", () => {
    const close = (natives: Obj[], report: Obj, hostCompletion = true): unknown[] => {
      const n = createAdkNormalizer({ invokeId: "i", hostCompletion });
      const events = [...natives.flatMap((e) => n.push(structuredClone(e))), ...n.push({ type: "__host_complete__", ...report }), ...n.push({ type: "__host_complete__", result: "late" }), ...n.flush()];
      for (const e of events) AgEvent.parse(e);
      expect(JSON.stringify(events)).not.toContain("unparsed");
      return events.flatMap((e) => (e.type === "turn.done" ? [e.outcome] : e.type === "turn.abort" || e.type === "turn.error" ? [e.type] : []));
    };
    const text = ev([{ text: JSON.stringify(ANSWER) }], { turnComplete: true, finishReason: "STOP" });
    for (const result of [ANSWER, null, false, 0, "", ["a"]] as JsonValue[]) {
      expect(close([text], { result }), JSON.stringify(result)).toEqual([{ type: "success", result }]);
      expect(close([answer({ city: "Rome" })], { result }), JSON.stringify(result)).toEqual([{ type: "success", result }]);
    }
    expect(close([answer()], {})).toEqual([{ type: "success", result: ANSWER }]);
    expect(close([text], {})).toEqual([{ type: "success" }]);
    expect(close([text], { result: ANSWER }, false)).toEqual([{ type: "success" }]);
    expect(close([], { result: ANSWER })).toEqual([]);
    // A turn that waits or failed has no result.
    expect(close([ev([{ functionCall: { id: "q", name: "adk_request_input", args: { message: "Sure?" } } }], { longRunningToolIds: ["q"] })], { result: ANSWER })).toMatchObject([{ type: "paused" }]);
    expect(JSON.stringify(close([ev([{ functionCall: { id: "q", name: "adk_request_input", args: { message: "Sure?" } } }], { longRunningToolIds: ["q"] })], { result: ANSWER }))).not.toContain("Turin");
    expect(close([ev([], { errorCode: "X", errorMessage: "m" })], { result: ANSWER })).toEqual(["turn.error"]);
  });

  it("holds no credential of ADK's", () => {
    const credential = { authType: "oauth2", oauth2: { clientId: "client", accessToken: "SECRET-TOKEN" } };
    const [outcome] = outcomes([answer({ answer: "x", credential })]);
    expect(outcome).toMatchObject({ type: "success", result: { answer: "x" } });
    expect(JSON.stringify(outcome)).not.toContain("SECRET-TOKEN");
  });
});
