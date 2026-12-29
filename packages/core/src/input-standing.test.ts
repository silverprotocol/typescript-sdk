import { describe, expect, it } from "vitest";
import { AgEvent, type AgInputStanding, type AgReduceResult, type JsonValue } from "./agjson.js";
import { ingestAgEvent } from "./ingest.js";
import { inputStanding } from "./input-standing.js";
import { toPersistable } from "./persist.js";
import { reduce, Reducer } from "./reduce.js";
import { StreamAssembler } from "./stream-assembler.js";

type Body = { type: string; [k: string]: unknown };
const stream = (...bodies: Body[]): AgEvent[] =>
  bodies.map((body, seq) => {
    const event = ingestAgEvent({ ...body, seq } as JsonValue)!;
    expect(event.type).toBe(body.type);
    return event;
  });
const start = (turnId: string, inputIds?: string[]): Body => ({ type: "turn.start", turnId, threadId: "h", ...(inputIds !== undefined ? { inputIds } : {}) });
const done = (turnId: string, outcome: object = { type: "success" }): Body => ({ type: "turn.done", turnId, finishReason: "stop", outcome });
const report = (...inputs: AgInputStanding[]): Body => ({ type: "input.update", threadId: "h", inputs });
const late = (more: object = {}): Body => ({ type: "tool.late.result", threadId: "h", toolCallId: "c", status: "completed", ...more });
const fold = (...bodies: Body[]): AgReduceResult => {
  const { result, needsResync } = reduce(stream(...bodies));
  expect(needsResync).toBe(false);
  return result;
};

describe("turn.start.inputIds", () => {
  it("lands on the turn from the first start that has it, and a later one changes nothing", () => {
    expect(fold(start("t", ["i1", "i2"]), start("t", ["i3"])).turns[0]?.inputIds).toEqual(["i1", "i2"]);
    expect(fold(start("t"), start("t", ["i3"]), start("t", ["i4"])).turns[0]?.inputIds).toEqual(["i3"]);
    expect(fold(start("t"), start("t")).turns[0]).not.toHaveProperty("inputIds");
  });
  it("lands also where something about the turn came before its start", () => {
    const early = { type: "display.required", turnId: "t", content: { type: "text", text: "x" }, provider: "google" };
    const events = AgEvent.safeParse({ ...early, seq: 0 }).success ? [early, start("t", ["i1"])] : [start("t", ["i1"])];
    expect(fold(...events).turns[0]?.inputIds).toEqual(["i1"]);
  });
});

describe("input.update", () => {
  it("the greater number counts, not the later event, and a report replaces the whole record", () => {
    const result = fold(report({ inputId: "a", reportNumber: 2, asks: [{ askId: "q" }], running: [] }), report({ inputId: "a", reportNumber: 1, turnIds: ["old"] }, { inputId: "b", reportNumber: 0 }), report({ inputId: "a", reportNumber: 2, turnIds: ["same"] }));
    expect(result.inputs).toEqual([{ inputId: "a", reportNumber: 2, asks: [{ askId: "q" }], running: [], threadId: "h" }, { inputId: "b", reportNumber: 0, threadId: "h" }]);
    expect(fold(report({ inputId: "a", reportNumber: 1, asks: [] }), report({ inputId: "a", reportNumber: 5 })).inputs).toEqual([{ inputId: "a", reportNumber: 5, threadId: "h" }]);
  });
  it("moves nothing else, and a fold without one has no member for it", () => {
    const base = [start("t"), done("t")];
    const { inputs, lateResults, ...rest } = fold(...base, report({ inputId: "a", reportNumber: 0 }), late());
    expect([inputs?.length, lateResults?.length]).toEqual([1, 1]);
    expect(rest).toEqual(fold(...base));
    expect(Object.keys(fold(...base))).toEqual(["messages", "artifacts", "memory", "turns"]);
  });
  it.each([-1, 1.5, "1", null])("the number %j is refused", (reportNumber) => {
    expect(ingestAgEvent({ ...report({ inputId: "a", reportNumber: reportNumber as number }), seq: 0 } as unknown as JsonValue)?.type).toBe("ext.agjson.ignored");
  });
});

describe("tool.late.result", () => {
  it("lands beside the call's result, one for each result it names", () => {
    const result = fold(start("t"), late(), late({ resultMessageId: "m", status: "failed" }), late({ status: "unknown", statusRaw: "paused", content: [{ type: "text", text: "x" }] }));
    expect(result.lateResults).toEqual([{ threadId: "h", toolCallId: "c", status: "unknown", statusRaw: "paused", content: [{ type: "text", text: "x" }] }, { threadId: "h", toolCallId: "c", resultMessageId: "m", status: "failed" }]);
    expect(result.messages).toEqual([]);
  });
  it("comes after its turn has closed, without a reload", () => {
    const call = [start("t"), { type: "message.start", id: "m", role: "assistant", turnId: "t", threadId: "h" }, { type: "tool.start", toolCallId: "c", name: "n", messageId: "m" }, { type: "tool.done", toolCallId: "c", outcome: "ok", content: [] }, { type: "message.end", id: "m" }, done("t")];
    expect(fold(...call, late()).messages).toEqual(fold(...call).messages);
  });
  it("another status is no status", () => {
    expect(ingestAgEvent({ ...late({ status: "running" }), seq: 0 } as unknown as JsonValue)?.type).toBe("ext.agjson.ignored");
  });
});

describe("in a snapshot", () => {
  const seeded = (snapshot: object): AgReduceResult => {
    const r = new Reducer();
    for (const e of stream(report({ inputId: "a", reportNumber: 4 }, { inputId: "gone", reportNumber: 9 }), late(), { type: "messages.snapshot", messages: [], ...snapshot })) r.push(e);
    return r.result();
  };
  it("an omitted list is kept, a carried one replaces, but for a report with a greater number", () => {
    expect(seeded({}).inputs).toHaveLength(2);
    expect(seeded({}).lateResults).toHaveLength(1);
    expect(seeded({ inputs: [{ inputId: "a", reportNumber: 3, threadId: "h" }, { inputId: "b", reportNumber: 0, threadId: "h" }], lateResults: [] })).toMatchObject({ inputs: [{ inputId: "a", reportNumber: 4 }, { inputId: "b" }] });
    expect(seeded({ inputs: [{ inputId: "a", reportNumber: 5, threadId: "x" }] }).inputs).toEqual([{ inputId: "a", reportNumber: 5, threadId: "x" }]);
    expect(seeded({ inputs: [], lateResults: [] })).not.toHaveProperty("inputs");
    expect(seeded({ inputs: [], lateResults: [] })).not.toHaveProperty("lateResults");
  });
  it("a fold given on as a snapshot folds to itself, and is stored whole", () => {
    const whole = fold(start("t", ["a"]), report({ inputId: "a", reportNumber: 1, asks: [] }), late({ content: [{ type: "text", text: "x" }] }));
    expect(fold({ type: "messages.snapshot", ...structuredClone(whole) })).toEqual(whole);
    expect(toPersistable(whole)).toEqual(whole);
  });
});

describe("how an input stands", () => {
  const standing = (...bodies: Body[]): string => inputStanding(fold(...bodies), "a").standing;
  const full = (more: Partial<AgInputStanding> = {}): Body => report({ inputId: "a", reportNumber: 1, turnIds: [], running: [], asks: [], ...more });
  it.each<[string, string, Body[]]>([
    ["nothing is known of it", "unknown", [start("t"), done("t")]],
    ["its turn is open", "working", [start("t", ["a"])]],
    ["its turn is done, and nobody reported", "unknown", [start("t", ["a"]), done("t")]],
    ["its turn is done, and a report names nothing more", "ended", [start("t", ["a"]), done("t"), full()]],
    ["a report names an open turn", "working", [start("t"), full({ turnIds: ["t"] })]],
    ["another input's turn is open", "ended", [start("t", ["b"]), full()]],
    ["work runs, although it also waits", "working", [full({ running: [{ id: "w" }], asks: [{ askId: "q" }] })]],
    ["it waits", "waiting", [start("t", ["a"]), done("t", { type: "paused", asks: [] }), full({ asks: [{ askId: "q" }] })]],
    ["it waits, and whether work runs is not reported", "waiting", [report({ inputId: "a", reportNumber: 1, asks: [{ askId: "q" }] })]],
    ["whether it waits is not reported", "unknown", [report({ inputId: "a", reportNumber: 1, running: [] })]],
    ["whether work runs is not reported", "unknown", [report({ inputId: "a", reportNumber: 1, asks: [] })]],
    ["it ended without a turn", "ended", [full()]],
    ["no turn of it is known, and which it has is not reported", "unknown", [report({ inputId: "a", reportNumber: 1, running: [], asks: [] })]],
    ["the same, but a turn names it", "ended", [start("t", ["a"]), done("t"), report({ inputId: "a", reportNumber: 1, running: [], asks: [] })]],
  ])("%s: %s", (_, expected, bodies) => {
    expect(standing(...bodies)).toBe(expected);
  });
  it("gives the turns it has, and says when one is missing", () => {
    const result = fold(start("t", ["a"]), done("t"), start("u"), done("u", { type: "error", message: "x" }), full({ turnIds: ["t", "u"] }));
    expect(inputStanding(result, "a")).toMatchObject({ standing: "ended", allTurns: true, turns: [{ turnId: "t" }, { turnId: "u", outcome: { type: "error" } }], record: { reportNumber: 1 } });
    expect(inputStanding({ ...result, turns: [] }, "a")).toMatchObject({ standing: "ended", allTurns: false, turns: [] });
    expect(inputStanding(fold(start("t", ["a"]), done("t")), "a")).toMatchObject({ standing: "unknown", allTurns: false });
  });
});

describe("on the way out", () => {
  it("neither gets the turn that is open, and an owner given by mistake is taken off", () => {
    const a = new StreamAssembler();
    a.openTurn("t", "h");
    a.emit({ type: "tool.late.result", threadId: "h", toolCallId: "c", status: "stopped", turnId: "t" });
    a.emit({ type: "input.update", threadId: "h", inputs: [{ inputId: "a", reportNumber: 0 }] });
    expect(a.drain().slice(1)).toEqual([{ type: "tool.late.result", threadId: "h", toolCallId: "c", status: "stopped", seq: 1 }, { type: "input.update", threadId: "h", inputs: [{ inputId: "a", reportNumber: 0 }], seq: 2 }]);
  });
});
