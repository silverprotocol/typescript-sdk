/**
 * A Live session is one run, with a turn for each answer, for as long as it lasts. What the facet keeps of a
 * closed turn, for a repeat that comes late, goes when 64 later turns have closed.
 */
import { AgEvent, type JsonValue, Reducer, toJsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (invocationId: string, extra: Obj): Obj => ({ invocationId, author: "a", ...extra });
const said = (text: string, extra: Obj = {}): Obj => ({ content: { role: "model", parts: [{ text }] }, ...extra });

/** Pushes natives and folds what comes; `starts` are the turns that opened. */
function session() {
  const n = createAdkNormalizer({ invokeId: "s" });
  const reader = new Reducer();
  const push = (native: Obj): AgEvent[] => {
    const events = n.push(toJsonValue(native));
    for (const e of events) {
      AgEvent.parse(e);
      reader.push(e);
    }
    expect(reader.needsResync).toBe(false);
    return events;
  };
  return { push, reader, starts: (events: AgEvent[]) => events.flatMap((e) => (e.type === "turn.start" ? [e.turnId] : [])) };
}

describe("a long session", () => {
  it("500 answers with a tool, an interruption and a token count each: every turn has an id of its own and one end", () => {
    const { push, reader } = session();
    for (let i = 0; i < 500; i++) {
      push(ev("live", { content: { role: "model", parts: [{ functionCall: { id: `c${i}`, name: "t", args: { i } } }] } }));
      push(ev("live", { content: { role: "user", parts: [{ functionResponse: { id: `c${i}`, name: "t", response: { i } } }] } }));
      push(ev("live", said(`Answer ${i}`, { partial: true })));
      push(ev("live", said(`Answer ${i}`, { partial: false })));
      push(ev("live", { usageMetadata: { promptTokenCount: i + 1, candidatesTokenCount: 1, totalTokenCount: i + 2 } }));
      push(ev("live", i % 2 === 0 ? { turnComplete: true } : { interrupted: true, turnComplete: true }));
    }
    const { turns } = reader.result();
    expect(new Set(turns.map((t) => t.turnId)).size).toBe(turns.length);
    expect(turns.length).toBeGreaterThanOrEqual(500);
    expect(turns.every((t) => t.outcome !== undefined)).toBe(true);
  });

  const DONE: Obj = { turnComplete: true, finishReason: "STOP" };
  /** One run after the other through one normalizer, then the first run's last event again. */
  const lateRepeat = (later: number) => {
    const s = session();
    s.push(ev("run-0", said("Hello there.", { partial: true })));
    s.push(ev("run-0", said("Hello there.", { partial: false, ...DONE })));
    for (let i = 1; i <= later; i++) s.push(ev(`run-${i}`, said(`Answer ${i}`, DONE)));
    return s.starts(s.push(ev("run-0", said("Something new.", DONE))));
  };

  it("an event for a turn that closed long ago opens a new turn, never the old one again", () => {
    for (const later of [1, 63, 64, 65, 200]) expect(lateRepeat(later), String(later)).toEqual(["turn_s_run-0_g1"]);
    // And again, when that turn is long gone too.
    const s = session();
    for (const id of ["turn_s_run-0", "turn_s_run-0_g1", "turn_s_run-0_g2"]) {
      expect(s.starts(s.push(ev("run-0", said(`For ${id}`, DONE))))).toEqual([id]);
      for (let i = 1; i <= 70; i++) s.push(ev(`${id}-${i}`, said(`Answer ${i}`, DONE)));
    }
  });

  it("ADK's second report of a call is known as one for 64 turns", () => {
    const end: Obj = { finishReason: "STOP", usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } };
    const repeat = (later: number) => {
      const s = session();
      s.push(ev("run-0", { content: { role: "model", parts: [{ inlineData: { mimeType: "image/png", data: "AA==" } }] }, ...end }));
      for (let i = 1; i <= later; i++) s.push(ev(`run-${i}`, said(`Answer ${i}`, DONE)));
      return s.starts(s.push(ev("run-0", { partial: false, ...end })));
    };
    for (const later of [0, 1, 60]) expect(repeat(later), String(later)).toEqual([]);
    expect(repeat(70)).toEqual(["turn_s_run-0_g1"]);
  });
});
