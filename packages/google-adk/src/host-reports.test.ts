/**
 * What an app tells the package beside ADK's own events, and that nothing of a turn stays open when it ends,
 * however it ends.
 */
import { AgEvent, HOST_ASK_END, HOST_ASK, HOST_CANCELLED, HOST_COMPLETE, HOST_DENIED, type JsonValue, Reducer, toJsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (parts: JsonValue[], extra: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...extra });
const chunk = ev([{ text: "Hel" }], { partial: true });

function run(natives: Obj[], hostCompletion = true): { events: AgEvent[]; ends: string[] } {
  const n = createAdkNormalizer({ invokeId: "i", hostCompletion });
  const events = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.flush()];
  const reader = new Reducer();
  for (const e of events) {
    AgEvent.parse(e);
    reader.push(e);
  }
  expect(reader.needsResync).toBe(false);
  return { events, ends: events.flatMap((e) => (e.type === "turn.done" ? ["done"] : e.type === "turn.error" ? ["error"] : e.type === "turn.abort" ? [`abort ${e.reason ?? ""}`] : [])) };
}

describe("a report of the app", () => {
  it("that it stopped the run ends each open turn as cancelled, and wins over a completion after it", () => {
    for (const host of [true, false]) {
      expect(run([chunk, { type: HOST_CANCELLED }], host).ends).toEqual(["abort cancelled"]);
      expect(run([chunk, { type: HOST_CANCELLED }, { type: HOST_COMPLETE }, { type: HOST_CANCELLED }], host).ends).toEqual(["abort cancelled"]);
    }
    expect(run([{ type: HOST_CANCELLED }]).events).toEqual([]);
    expect(run([ev([{ text: "Hi." }]), { type: HOST_COMPLETE }, { type: HOST_CANCELLED }]).ends).toEqual(["done"]);
  });

  it("that is none by its form is an error on the wire, which repeats nothing of it, and the run goes on (for a question and its end: host-ask.test.ts)", () => {
    for (const report of [{ type: HOST_DENIED, id: "PLANTED" }] as Obj[]) {
      const { events, ends } = run([chunk, report, ev([{ text: "Hello." }]), { type: HOST_COMPLETE }]);
      expect(events.filter((e) => e.type === "error")).toMatchObject([{ code: "malformed_host_report", turnId: "turn_i_i" }]);
      expect(JSON.stringify(events)).not.toContain("PLANTED");
      expect(ends).toEqual(["done"]);
      expect(run([report]).events).toMatchObject([{ type: "error", code: "malformed_host_report" }]);
    }
  });

  it("that ADK's own stream makes needless does nothing", () => {
    const plain = run([chunk, ev([{ text: "Hello." }]), { type: HOST_COMPLETE }]).events;
    const reports: Obj[] = [{ type: HOST_ASK_END, askId: "x" }, { type: HOST_DENIED, toolCallId: "c" }];
    expect(run([chunk, ...reports, ev([{ text: "Hello." }]), { type: HOST_COMPLETE }]).events).toEqual(plain);
  });
});

describe("when a turn ends", () => {
  /** What was opened in a turn and not ended before the turn's own end. */
  const leftOpen = (events: AgEvent[]): string[] => {
    const open = new Set<string>();
    const left: string[] = [];
    for (const e of events) {
      if (e.type === "text.start" || e.type === "reasoning.start") open.add(`${e.type.split(".")[0] ?? ""} ${e.id ?? ""}`);
      if (e.type === "text.end" || e.type === "reasoning.end") open.delete(`${e.type.split(".")[0] ?? ""} ${e.id ?? ""}`);
      if (e.type === "tool.start") open.add(`args ${e.toolCallId}`);
      if (e.type === "tool.args.assembled") open.delete(`args ${e.toolCallId}`);
      if (e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort") left.push(...open);
    }
    return left;
  };

  it("no text, no thinking and no call's arguments are left open", () => {
    const starts: Obj[] = [
      chunk,
      ev([{ text: "Hm", thought: true }], { partial: true }),
      ev([{ functionCall: { id: "c", name: "t", args: { a: 1 } } }]),
      ev([{ functionCall: { id: "c", name: "t", args: { a: 1 }, willContinue: true } }], { partial: true }),
      ev([{ functionCall: { id: "c", name: "t", partialArgs: [{ jsonPath: "$.a", stringValue: "x" }], willContinue: true } }], { partial: true }),
    ];
    const ends: Obj[][] = [
      [],
      [{ type: HOST_COMPLETE }],
      [{ type: HOST_CANCELLED }],
      [{ type: "__host_error__", code: "E", message: "m" }],
      [ev([], { errorCode: "E", errorMessage: "m" }), { type: HOST_COMPLETE }],
      [ev([], { interrupted: true, turnComplete: true })],
      [ev([], { turnComplete: true, finishReason: "MAX_TOKENS" })],
    ];
    for (const start of starts)
      for (const end of ends)
        for (const host of [true, false]) {
          const { events, ends: closed } = run([start, ...end], host);
          expect(closed.length, JSON.stringify([start, end])).toBeGreaterThan(0);
          expect(leftOpen(events), JSON.stringify([start, end])).toEqual([]);
        }
  });
});

describe("the app's report on inputs", () => {
  const report: Obj = { type: "__host_input_report__", inputs: [{ inputId: "a", reportNumber: 1, turnIds: ["t"], asks: [], running: [] }] };
  const question = (more: Obj = {}): Obj => ({ type: HOST_ASK, ask: { askId: "q", kind: "text", ...more } });
  const hello = ev([{ text: "Hello." }]);
  const outOf = (natives: Obj[]): string[] => run(natives).events.flatMap((e) => (e.type === "input.update" ? ["update"] : e.type === "ext.google.unparsed" ? [String(e["reason"])] : e.type.startsWith("turn.") ? [e.type] : []));

  it("goes out between two runs, with the thread of the run, and changes neither", () => {
    const n = createAdkNormalizer({ invokeId: "i", threadId: "th", hostCompletion: true });
    for (const native of [hello, { type: HOST_COMPLETE }]) n.push(native);
    expect(n.push(report)).toMatchObject([{ type: "input.update", threadId: "th", inputs: [{ inputId: "a", reportNumber: 1 }] }]);
    expect(outOf([hello, { type: HOST_COMPLETE }, report, { ...hello, invocationId: "j" }, { type: HOST_COMPLETE }])).toEqual(["turn.start", "turn.done", "update", "turn.start", "turn.done"]);
  });
  it("is refused while a run goes on and before any, and ends the turn of a question that no run waits in", () => {
    expect(outOf([hello, report, { type: HOST_COMPLETE }])).toEqual(["turn.start", "unplaced", "turn.done"]);
    expect(outOf([report])).toEqual(["unplaced"]);
    expect(outOf([question(), report])).toEqual(["turn.start", "turn.done", "update"]);
    expect(outOf([question({ duringRun: true }), report, hello, { type: HOST_COMPLETE }])).toEqual(["turn.start", "unplaced", "turn.done"]);
  });
});
