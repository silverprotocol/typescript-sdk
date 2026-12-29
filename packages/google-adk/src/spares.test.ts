/**
 * A fault in the package itself, late in a very long run: past 5,000 events, the run goes on as if the event had
 * not come, for as many faults as there are spares. The fault is planted, since no ADK event is known that causes one.
 */
import { AgEvent, JsonValue, Reducer, toJsonValue, UnsupportedOptionError } from "@silverprotocol/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const FAULT = "planted-fault";
const parse = JsonValue.parse.bind(JsonValue);
const plant = () =>
  vi.spyOn(JsonValue, "parse").mockImplementation((value, params) => {
    if (value === FAULT) throw new Error("planted");
    return parse(value, params);
  });
afterEach(() => void vi.restoreAllMocks());

const ev = (extra: Obj): Obj => ({ invocationId: "live", author: "a", ...extra });
const said = (text: string, extra: Obj = {}): Obj => ev({ content: { role: "model", parts: [{ text }] }, ...extra });
/** An answer in three events. */
const answer = (i: number): Obj[] => [said(`Answer ${i}`, { partial: true }), said(`Answer ${i}`, { partial: false }), ev({ turnComplete: true })];

function longRun(answers: number, spares?: number) {
  const n = createAdkNormalizer({ invokeId: "s", ...(spares !== undefined ? { spares } : {}) });
  const reader = new Reducer();
  const push = (native: Obj): AgEvent[] => {
    const events = n.push(toJsonValue(native));
    for (const e of events) reader.push(e);
    return events;
  };
  for (let i = 0; i < answers; i++) for (const native of answer(i)) push(native);
  return { push, reader };
}

describe("a fault late in a very long run", () => {
  /** Faults in the middle of an answer, each after the answer's first chunk; whether each was survived. */
  const survived = (answers: number, faults: number, spares?: number): boolean[] => {
    plant();
    const { push, reader } = longRun(answers, spares);
    return Array.from({ length: faults }, (_, k) => {
      const i = answers + k;
      const before = push(said(`Ans`, { partial: true }));
      const fault = push(ev({ route: FAULT }));
      if (before.length === 0 || !fault.some((e) => e.type === "error")) return false;
      const rest = [...push(said(`wer ${i}`, { partial: true })), ...push(ev({ turnComplete: true }))];
      for (const e of [...before, ...fault, ...rest]) AgEvent.parse(e);
      expect(reader.needsResync).toBe(false);
      if (rest.length === 0) return false;
      const { turns, messages } = reader.result();
      expect(messages.at(-1)?.content).toMatchObject([{ type: "text", text: `Answer ${i}` }]);
      return turns.at(-1)?.outcome?.type === "success";
    });
  };

  it("two are survived, the text goes on where it was, and the third ends the stream", () => {
    expect(survived(2000, 4)).toEqual([true, true, false, false]);
  });

  it("the app sets the number; a shorter run survives any", () => {
    expect(survived(2000, 4, 3)).toEqual([true, true, true, false]);
    expect(survived(2000, 1, 0)).toEqual([false]);
    expect(survived(100, 6, 0)).toEqual([true, true, true, true, true, true]);
  });

  it("any other number is refused when the normalizer is made", () => {
    for (const spares of [-1, 17, 1.5, Number.NaN]) expect(() => createAdkNormalizer({ spares }), String(spares)).toThrow(UnsupportedOptionError);
  });
});
