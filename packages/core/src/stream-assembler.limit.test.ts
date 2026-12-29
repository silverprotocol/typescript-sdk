import { describe, expect, it } from "vitest";
import type { AgEvent } from "./agjson.js";
import { Reducer } from "./reduce.js";
import { StreamAssembler } from "./stream-assembler.js";

const LONG = 12_000;
/** One turn with a message whose text arrives as the whole text so far. */
function turn(a: StreamAssembler, n: number | string): void {
  a.openTurn(`t${n}`, "th");
  a.openMessage({ id: `m${n}`, role: "assistant", turnId: `t${n}`, threadId: "th" });
  a.textStart(`b${n}`, `m${n}`);
  a.textDelta(`b${n}`, `m${n}`, "It ", { cumulative: true });
  a.textDelta(`b${n}`, `m${n}`, "It is sunny.", { cumulative: true });
  a.textEnd(`b${n}`, `m${n}`);
  a.closeMessage(`m${n}`);
  a.closeTurnDone(`t${n}`, { outcome: { type: "success" }, finishReason: "stop" });
}
const sizes = (a: StreamAssembler): number[] => {
  const c = a.checkpoint();
  return [c.seenTurns, c.closedTurns, c.msgTurn, c.endedCumulative, c.cumulative, c.openTurns, c.openMessages, c.unsent].map((x) => x.size);
};

describe("the assembler in a run with no end", () => {
  it("remembers the newest of what is closed, and no text", () => {
    const a = new StreamAssembler();
    for (let n = 0; n < LONG; n++) turn(a, n);
    a.drain();
    const [seen, closed, message, ended, ...open] = sizes(a);
    for (const size of [seen!, closed!, message!, ended!]) expect(size >= 5_000 && size <= 7_000, String(size)).toBe(true);
    expect(open).toEqual([0, 0, 0, 0]);
    expect(a.checkpoint().endedCumulative.layers.flatMap((l) => [...l.values()]).every((length) => length === 12)).toBe(true);
  });

  it("what is open stays, however long ago it was opened", () => {
    const a = new StreamAssembler();
    a.openTurn("first", "th");
    a.openMessage({ id: "held", role: "assistant", turnId: "first", threadId: "th" });
    a.textStart("b", "held");
    a.textDelta("b", "held", "One ");
    const events: AgEvent[] = [...a.drain()];
    for (let n = 0; n < LONG; n++) turn(a, n);
    a.drain();
    a.openTurn("first", "th"); // known, so no second start
    expect(a.drain().filter((e) => e.type === "turn.start")).toEqual([]);
    a.textDelta("b", "held", "two");
    events.push(...a.drain());
    expect(events.at(-1)).toMatchObject({ type: "text.delta", messageId: "held" });
    expect(a.flush().map((e) => e.type)).toEqual(["message.end", "turn.abort"]);
  });

  it("an open stream that sends its whole text each time never sends it twice", () => {
    const a = new StreamAssembler();
    a.openTurn("first", "th");
    a.openMessage({ id: "held", role: "assistant", turnId: "first", threadId: "th" });
    a.textStart("b", "held");
    a.textDelta("b", "held", "Hello", { cumulative: true });
    a.toolStart({ toolCallId: "c", messageId: "held", name: "f" });
    a.toolArgsDelta("c", '{"a":', { cumulative: true });
    for (let n = 0; n < LONG; n++) turn(a, n);
    a.drain();
    a.textDelta("b", "held", "Hello world", { cumulative: true });
    a.toolArgsDelta("c", '{"a":1}', { cumulative: true });
    expect(a.drain()).toMatchObject([{ type: "text.delta", delta: " world" }, { type: "tool.args.delta", delta: "1}" }]);
  });

  it("what comes for a forgotten message is left out with a sign, never put on another turn", () => {
    const a = new StreamAssembler();
    for (let n = 0; n < LONG; n++) turn(a, n);
    a.drain();
    a.toolDone({ toolCallId: "never seen", messageId: "m1", content: [], outcome: "ok" });
    a.textDelta("b1", "m1", "late");
    a.emit({ type: "tool.done", toolCallId: "never seen", messageId: "m1", content: [], outcome: "ok" });
    const events = a.drain();
    expect(events.map((e) => (e.type === "error" ? e.code : e.type))).toEqual(["too_late", "too_late", "too_late"]);
    expect(events.map((e) => e.seq - events[0]!.seq)).toEqual([0, 1, 2]);
    turn(a, "next"); // and the one after it is not touched
    expect(a.drain().filter((e) => e.type === "error")).toEqual([]);
  });

  it("a result with a message of its own lands on its call's turn, however late", () => {
    const a = new StreamAssembler();
    a.openTurn("first", "th");
    a.openMessage({ id: "asks", role: "assistant", turnId: "first", threadId: "th" });
    a.toolStart({ toolCallId: "slow", messageId: "asks", name: "f" });
    a.closeMessage("asks");
    for (let n = 0; n < LONG; n++) turn(a, n);
    a.drain();
    a.toolDone({ toolCallId: "slow", messageId: "a new one", content: [], outcome: "ok" });
    expect(a.drain()).toMatchObject([{ type: "tool.done", turnId: "first" }]);
  });

  it("a rollback brings all of it back", () => {
    const a = new StreamAssembler();
    for (let n = 0; n < 4_999; n++) turn(a, n);
    const before = a.checkpoint();
    for (let n = 5_000; n < 5_010; n++) turn(a, n);
    a.rollback(before);
    expect(a.checkpoint()).toEqual(before);
    a.toolDone({ toolCallId: "x", messageId: "new", content: [], outcome: "ok" });
    expect(a.drain().at(-1)).toMatchObject({ type: "tool.done", turnId: "t4998" });
  });

  it("a checkpoint costs no copy, and no later change reaches it", () => {
    const a = new StreamAssembler();
    for (let n = 0; n < 50; n++) turn(a, n);
    a.openTurn("t", "th");
    a.openMessage({ id: "m", role: "assistant", turnId: "t", threadId: "th" });
    a.textStart("b", "m");
    a.toolStart({ toolCallId: "c", messageId: "m", name: "f" });
    a.drain();
    const first = a.checkpoint();
    const asItWas = structuredClone(first);
    a.textDelta("b", "m", "a piece");
    const second = a.checkpoint();
    for (const [name, list] of Object.entries(second)) {
      if (list instanceof Map || list instanceof Set) expect(list, name).toBe(first[name as keyof typeof first]);
      if (typeof list === "object" && "layers" in list) expect(list.layers, name).toBe((first[name as keyof typeof first] as { layers: unknown }).layers);
    }
    a.textDelta("b", "m", "whole", { cumulative: true });
    a.toolArgsDelta("c", "{}", { cumulative: true });
    a.textEnd("b", "m");
    a.toolStart({ toolCallId: "d", messageId: "m", name: "f" });
    a.closeMessage("m");
    a.closeTurnDone("t", { outcome: { type: "success" }, finishReason: "stop" });
    turn(a, 51);
    a.flush();
    expect(first).toEqual(asItWas);
    a.rollback(first);
    turn(a, 52);
    a.rollback(first);
    expect(a.checkpoint()).toEqual(asItWas);
  });

  it("a late word on a message of the last thousands still finds its turn", () => {
    const a = new StreamAssembler();
    for (let n = 0; n < LONG; n++) turn(a, n);
    a.drain();
    a.toolDone({ toolCallId: "call", messageId: `m${LONG - 4_000}`, content: [{ type: "text", text: "late" }], outcome: "ok" });
    expect(a.drain()[0]).toMatchObject({ type: "tool.done", turnId: `t${LONG - 4_000}` });
  });

  it("the stream is the same as from many short runs", () => {
    const a = new StreamAssembler();
    for (let n = 0; n < 7_000; n++) turn(a, n);
    const long = a.drain();
    const short = Array.from({ length: 7_000 }, (_, n) => {
      const one = new StreamAssembler();
      turn(one, n);
      return one.drain();
    }).flat();
    expect(long.map((e) => ({ ...e, seq: 0 }))).toEqual(short.map((e) => ({ ...e, seq: 0 })));
    const r = new Reducer();
    for (const e of long.slice(0, 700)) r.push(e);
    expect(r.needsResync).toBe(false);
  });
});
