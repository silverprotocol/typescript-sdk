/**
 * Without host completion a turn closes at ADK's first final response. When the
 * run goes on, what follows is the next turn of the invocation (`_g1`, …):
 * nothing lands after a turn's end. The first natives are the shape
 * @google/adk 2.2.1 and 2.6.0 yield over a live Gemini model that calls a tool.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const use = (prompt: number, output: number): Obj => ({ usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: output, totalTokenCount: prompt + output } });
const ev = (parts: Obj[] | undefined, extra: Obj = {}): Obj => ({ invocationId: "inv-1", author: "helper", ...(parts !== undefined ? { content: { role: "model", parts } } : {}), ...extra });
const STOP: Obj = { partial: false, finishReason: "STOP" };
const call = ev([{ functionCall: { id: "c1", name: "get_weather", args: {} } }], { partial: false, ...use(86, 17) });
const result = ev([{ functionResponse: { id: "c1", name: "get_weather", response: { degrees: 21 } } }]);
const report = ev(undefined, { ...STOP, ...use(86, 17) });
const answer = [ev([{ text: "It is " }], { partial: true, ...use(129, 4) }), ev([{ text: "sunny." }], { partial: true, ...use(129, 12) }), ev([{ text: "It is sunny." }], { ...STOP, ...use(129, 12) })];
const END = /^turn\.(done|error|abort)$/;
const turnOf = (e: AgEvent): unknown => Reflect.get(e, "turnId");

function drive(natives: Obj[], host = false): { events: AgEvent[]; turns: Array<[unknown, string, unknown]>; texts: string[]; flushed: AgEvent[] } {
  const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: host });
  const pushed = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...(host ? n.push({ type: "__host_complete__" }) : [])];
  const flushed = n.flush();
  const events = [...pushed, ...flushed];
  const r = new Reducer();
  const ended = new Set<unknown>();
  for (const e of events) {
    expect(() => AgEvent.parse(e), JSON.stringify(e)).not.toThrow();
    // Shared state is the thread's, not the turn's.
    if (turnOf(e) !== undefined && e.type !== "state.delta") expect(ended.has(turnOf(e)), `${e.type} after its turn's end`).toBe(false);
    if (END.test(e.type)) ended.add(turnOf(e));
    r.push(e);
  }
  expect(r.needsResync).toBe(false);
  return {
    events,
    flushed,
    turns: events.filter((e) => END.test(e.type)).map((e) => [turnOf(e), e.type, Reflect.get(Object(Reflect.get(e, "usage")), "inputTokens")]),
    texts: r.result().messages.map((m) => m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("")),
  };
}

describe("createAdkNormalizer — a run that goes on after a final response continues in the next turn", () => {
  it("the answer after a tool, with each turn's own usage", () => {
    const { turns, texts } = drive([call, result, report, ...answer]);
    expect(turns).toEqual([["turn_adk_inv-1", "turn.done", 172], ["turn_adk_inv-1_g1", "turn.done", 129]]);
    expect(texts).toEqual(["", "It is sunny."]);
  });

  it("a sequence's agents and a loop's rounds, one turn each", () => {
    const by = (author: string, text: string): Obj => ({ ...ev([{ text }], { ...STOP, ...use(100, 5) }), author });
    const { turns, texts } = drive([by("a", "One."), by("b", "Two."), by("a", "Three.")]);
    expect(turns.map(([id]) => id)).toEqual(["turn_adk_inv-1", "turn_adk_inv-1_g1", "turn_adk_inv-1_g2"]);
    expect(texts).toEqual(["One.", "Two.", "Three."]);
  });

  it("with host completion the run stays one turn", () => {
    const { turns, texts } = drive([call, result, report, ...answer], true);
    expect(turns).toEqual([["turn_adk_inv-1", "turn.done", 215]]);
    expect(texts).toEqual(["It is sunny."]);
  });

  it("what adds nothing opens no turn: shared state, a report without content, ADK's repeat of the text", () => {
    const first = [ev([{ text: "Hi " }], { partial: true }), ev([{ text: "there." }], { partial: true }), ev(undefined, { ...STOP, ...use(100, 5) })];
    for (const [name, extra] of Object.entries({
      state: ev(undefined, { actions: { stateDelta: { k: 1 } } }),
      report: ev(undefined, { ...STOP, ...use(100, 5) }),
      repeat: ev([{ text: "Hi there." }], { ...STOP, ...use(100, 5) }),
    })) {
      const { turns, texts } = drive([...first, extra]);
      expect(turns.map(([id, type]) => [id, type]), name).toEqual([["turn_adk_inv-1", "turn.done"]]);
      expect(texts, name).toEqual(["Hi there."]);
    }
  });

  it("an error after a finished turn fails the next turn, which holds no message", () => {
    const { events, turns } = drive([...answer, ev(undefined, { errorCode: "429", errorMessage: "Busy.", actions: { stateDelta: {}, artifactDelta: {} } })]);
    expect(turns.map(([id, type]) => [id, type])).toEqual([["turn_adk_inv-1", "turn.done"], ["turn_adk_inv-1_g1", "turn.error"]]);
    expect(events.filter((e) => turnOf(e) === "turn_adk_inv-1_g1").map((e) => e.type)).toEqual(["turn.start", "turn.error"]);
    expect(events.at(-1)).toMatchObject({ code: "429" });
  });

  it("a cut in the next turn is a truncation, and flush() emits ends only, at every cut", () => {
    const stream = [call, result, report, ...answer, { ...answer[0], author: "b" } as Obj];
    for (let cut = 1; cut <= stream.length; cut++) {
      const { flushed, turns } = drive(stream.slice(0, cut));
      for (const e of flushed) expect(e.type, `cut ${cut}`).toMatch(/^(message\.end|turn\.abort)$/);
      for (const [, type] of turns.slice(1)) expect(["turn.done", "turn.abort"]).toContain(type);
    }
    expect(drive(stream).turns.at(-1)?.slice(0, 2)).toEqual(["turn_adk_inv-1_g2", "turn.abort"]);
  });

  it("two invocations keep their own turns, also when one id ends like a next turn's", () => {
    const of = (id: string, natives: Obj[]): Obj[] => natives.map((e) => ({ ...e, invocationId: id }));
    const { turns } = drive([...of("x", [call, result, report, ...answer]), ...of("y", answer), ...of("x", answer.slice(2).map((e) => ({ ...e, author: "b" })))]);
    expect(turns.map(([id]) => id)).toEqual(["turn_adk_x", "turn_adk_x_g1", "turn_adk_y", "turn_adk_x_g2"]);
  });
});
