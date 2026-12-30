/** What waits: a result so far when its turn closes, the calls left to the client, and the questions of a run that goes on. */
import { describe, expect, it } from "vitest";
import { AgEvent, type AgReduceResult } from "./agjson.js";
import { openCalls } from "./open-calls.js";
import { Reducer } from "./reduce.js";

type Ev = { type: string; [k: string]: unknown };
/** One invoke after the other: each begins at 0. */
function fold(...invokes: Ev[][]): Reducer {
  const r = new Reducer();
  for (const events of invokes) events.forEach((e, seq) => r.push(AgEvent.parse({ ...e, seq })));
  return r;
}
const start = (turnId: string, more = {}): Ev => ({ type: "turn.start", turnId, threadId: "h", ...more });
const nested = (turnId: string, parentTurnId: string): Ev => ({ type: "subagent.start", turnId, parentTurnId, toolCallId: "agent", threadId: "h", agentId: "a" });
const done = (turnId: string, messageId: string, more = {}): Ev => ({ type: "tool.done", turnId, messageId, toolCallId: "x", outcome: "ok", content: [{ type: "text", text: messageId }], ...more });
const end = (turnId: string): Ev => ({ type: "turn.done", turnId, finishReason: "stop", outcome: { type: "success" } });
const paused = (turnId: string, calls: string[], asks: unknown[] = []): Ev => ({ type: "turn.done", turnId, finishReason: "paused", outcome: { type: "paused", asks, openCalls: calls.map((toolCallId) => ({ toolCallId })) } });
const blocks = (result: AgReduceResult) => result.messages.flatMap((m) => m.content.filter((b) => b.type === "tool-result").map((b) => [m.id, m.turnId, b.preliminary === true]));

const ENDS: [string, (turnId: string) => Ev][] = [
  ["turn.done", end],
  ["a paused turn.done", (turnId) => paused(turnId, [])],
  ["turn.error", (turnId) => ({ type: "turn.error", turnId, message: "no" })],
  ["turn.abort", (turnId) => ({ type: "turn.abort", turnId })],
];

describe("a result so far, when its turn closes", () => {
  it.each(ENDS)("%s: stays as it is, and the final one lands in its own message", (_, close) => {
    const before = fold([start("t1"), done("t1", "m1", { more: true }), close("t1")]).result();
    const r = fold([start("t1"), done("t1", "m1", { more: true }), close("t1")], [start("t2"), done("t2", "m2"), end("t2")]);
    expect(r.needsResync).toBe(false);
    expect(blocks(r.result())).toEqual([["m1", "t1", true], ["m2", "t2", false]]);
    expect(r.result().messages[0]).toEqual(before.messages[0]);
    expect(r.result().turns[0]).toEqual(before.turns[0]);
  });
  it("in an open turn it is still replaced", () => {
    const r = fold([start("t1"), done("t1", "m1", { more: true }), done("t1", "m1"), end("t1")]);
    expect([r.needsResync, blocks(r.result())]).toEqual([false, [["m1", "t1", false]]]);
  });
  it("the end of another turn doesn't close it", () => {
    const r = fold([start("t1"), nested("n", "t1"), done("t1", "m1", { more: true }), end("n"), done("t1", "m1"), end("t1")]);
    expect([r.needsResync, blocks(r.result())]).toEqual([false, [["m1", "t1", false]]]);
  });
  it("a result that names the closed turn is refused", () => {
    const r = fold([start("t1"), done("t1", "m1", { more: true }), end("t1"), done("t1", "m1")]);
    expect([r.needsResync, blocks(r.result())]).toEqual([true, [["m1", "t1", true]]]);
  });
  it("a snapshot after the close gives the same as going on", () => {
    const first = [start("t1"), done("t1", "m1", { more: true }), end("t1")];
    const next = [start("t2"), done("t2", "m2"), end("t2")];
    const { messages, turns } = fold(first).result();
    expect(fold([{ type: "messages.snapshot", messages, turns }], next).result()).toEqual(fold(first, next).result());
  });
});

describe("openCalls", () => {
  const ids = (...invokes: Ev[][]) => openCalls(fold(...invokes).result()).map((one) => `${one.toolCallId}@${one.turnId}`);
  const pause = [start("p"), paused("p", ["x"])];
  it("a call is open until a later turn holds its result", () => {
    expect(ids(pause)).toEqual(["x@p"]);
    for (const [, close] of ENDS.filter(([name]) => !name.includes("paused"))) expect(ids(pause, [start("t2"), close("t2")])).toEqual(["x@p"]);
    expect(ids(pause, [start("t2"), done("t2", "m2"), end("t2")])).toEqual([]);
    expect(ids(pause, [start("t2"), done("t2", "m2", { outcome: "error", isError: true }), end("t2")])).toEqual([]);
  });
  it("a result so far leaves it open, in an open turn and in a closed one, until a final one comes", () => {
    const soFar = [start("t2"), done("t2", "m2", { more: true })];
    expect(ids(pause, soFar)).toEqual(["x@p"]);
    expect(ids(pause, [...soFar, done("t2", "m2")])).toEqual([]);
    for (const [, close] of ENDS) expect(ids(pause, [...soFar, close("t2")])).toEqual(["x@p"]);
    expect(ids(pause, [...soFar, end("t2")], [start("t3"), done("t3", "m3")])).toEqual([]);
  });
  it("a result so far after a final one doesn't open it again", () => {
    expect(ids(pause, [start("t2"), done("t2", "m2"), end("t2")], [start("t3"), done("t3", "m3", { more: true }), end("t3")])).toEqual([]);
  });
  it("a later paused turn that lists it opens it again", () => {
    const answered = [start("t2"), done("t2", "m2"), end("t2")];
    const again = [start("p2"), paused("p2", ["x"])];
    expect(ids(pause, answered, again)).toEqual(["x@p2"]);
    expect(ids(pause, answered, again, [start("t4"), done("t4", "m4"), end("t4")])).toEqual([]);
  });
  it("without the message of its result it counts as open again", () => {
    expect(ids(pause, [start("t2"), done("t2", "m2"), { type: "message.remove", id: "m2" }, end("t2")])).toEqual(["x@p"]);
  });
  it("two conversations in one fold don't answer each other's calls", () => {
    expect(ids(pause, [start("t2", { threadId: "other" }), done("t2", "m2"), end("t2")])).toEqual(["x@p"]);
  });

  const turn = (turnId: string, parentTurnId?: string, outcome: unknown = { type: "success" }) => ({ turnId, threadId: "h", ...(parentTurnId !== undefined ? { parentTurnId } : {}), outcome });
  const waits = { type: "paused", asks: [], openCalls: [{ toolCallId: "x" }] };
  const stored = (turns: unknown[], resultIn: string) => openCalls({ turns, messages: [{ id: "m", role: "tool", turnId: resultIn, threadId: "h", content: [{ type: "tool-result", toolCallId: "x", content: [] }] }] } as unknown as AgReduceResult).length;
  it("a nested turn stands where the turn at its top stands, in any order of the list", () => {
    const [p, a, b] = [turn("p", undefined, waits), turn("n", "p"), turn("nn", "n")];
    for (const order of [[p, a, b], [b, a, p], [a, p, b]]) for (const inside of ["n", "nn"]) expect(stored(order, inside)).toBe(1); // inside the paused turn itself
    const [q, c, d] = [turn("q"), turn("m1", "q"), turn("m2", "m1")];
    for (const order of [[p, q, c, d], [d, c, p, q], [c, p, d, q]]) for (const inside of ["m1", "m2"]) expect(stored(order, inside)).toBe(0); // inside a later one
  });
  it("where the parent is missing its own place counts, and a circle ends", () => {
    const p = turn("p", undefined, waits);
    expect(stored([p, turn("n", "gone")], "n")).toBe(0);
    expect(stored([turn("n", "gone"), p], "n")).toBe(1);
    expect(stored([p, turn("a", "b"), turn("b", "a")], "a")).toBe(0);
  });
});

describe("Reducer.liveAsks", () => {
  const ask = (askId: string, more = {}): Ev => ({ type: "hitl.ask", askId, kind: "approval", turnId: "t1", duringRun: true, ...more });
  const report = (reportNumber: number, asks?: string[], more = {}): Ev => ({ type: "input.update", threadId: "h", inputs: [{ inputId: "i", reportNumber, ...(asks !== undefined ? { asks: asks.map((askId) => ({ askId })) } : {}), ...more }] });
  const ids = (r: Reducer) => r.liveAsks.map((one) => one.askId);
  const mine = start("t1", { inputIds: ["i"] });

  it("a question stands there once, with what it asks, and nowhere in the result", () => {
    const r = fold([mine, ask("a", { message: "Go?", toolCallId: "x" }), ask("a", { message: "Again?" }), ask("b", { turnId: undefined })]);
    expect(r.liveAsks).toEqual([{ askId: "a", kind: "approval", turnId: "t1", duringRun: true, message: "Go?", toolCallId: "x" }, { askId: "b", kind: "approval", turnId: "t1", duringRun: true }]);
    expect(JSON.stringify(r.result())).not.toContain("Go?");
    r.liveAsks[0]!.message = "changed";
    expect(r.liveAsks[0]!.message).toBe("Go?");
  });
  it("one of a run that stops for it isn't there", () => {
    expect(ids(fold([mine, ask("a", { duringRun: undefined }), ask("b", { duringRun: false })]))).toEqual([]);
  });
  it("it leaves with the final result of its call, not with a result so far", () => {
    const events = [mine, ask("a", { toolCallId: "x" }), ask("b", { toolCallId: "y" }), done("t1", "m1", { more: true })];
    expect(ids(fold(events))).toEqual(["a", "b"]);
    expect(ids(fold([...events, done("t1", "m1")]))).toEqual(["b"]);
    expect(ids(fold([mine, ask("a", { toolCallId: "x" }), done("t1", "m1")]))).toEqual([]);
  });
  it.each(ENDS)("%s: it leaves with its turn, and with no other", (_, close) => {
    expect(ids(fold([mine, nested("n", "t1"), ask("a"), ask("b", { turnId: "n" }), close("n")]))).toEqual(["a"]);
    expect(ids(fold([mine, ask("a"), close("t1"), ask("late")]))).toEqual([]);
  });
  it("a pause that names it: at no event does it stand in both places or in none", () => {
    const r = new Reducer();
    const one = { askId: "a", kind: "approval" };
    const seen = [mine, ask("a"), { type: "ext.x.y", data: 1 } as Ev, paused("t1", [], [one])].map((e, seq) => {
      r.push(AgEvent.parse({ ...e, seq }));
      return [ids(r).length, r.result().turns[0]!.outcome?.type === "paused" ? 1 : 0];
    });
    expect(seen).toEqual([[0, 0], [1, 0], [1, 0], [0, 1]]);
  });
  it("a report of the host that no longer names it", () => {
    expect(ids(fold([mine, ask("a"), ask("b"), report(1, ["a", "b"]), report(2, ["b"])]))).toEqual(["b"]);
    expect(ids(fold([mine, ask("a"), report(1)]))).toEqual(["a"]); // says nothing of the questions
    expect(ids(fold([mine, ask("a"), report(2, ["a"]), report(1, [])]))).toEqual(["a"]); // an old one
    expect(ids(fold([start("t1", { inputIds: ["other"] }), ask("a"), report(1, [])]))).toEqual(["a"]); // another input
    expect(ids(fold([start("t1"), ask("a"), report(1, [], { turnIds: ["t1"] })]))).toEqual([]);
    expect(ids(fold([mine, nested("n", "t1"), ask("a", { turnId: "n" }), report(1, [])]))).toEqual([]); // of the turn at the top
  });
  it("a turn of two inputs: only when neither report names it, each since the question came", () => {
    const both = start("t1", { inputIds: ["i", "j"] });
    const of = (inputId: string, reportNumber: number, asks: string[]): Ev => ({ type: "input.update", threadId: "h", inputs: [{ inputId, reportNumber, asks: asks.map((askId) => ({ askId })) }] });
    expect(ids(fold([both, ask("a"), of("j", 1, [])]))).toEqual(["a"]);
    expect(ids(fold([both, ask("a"), of("j", 1, []), of("i", 1, [])]))).toEqual([]);
    expect(ids(fold([both, ask("a"), of("i", 1, []), of("i", 2, ["a"]), of("j", 1, [])]))).toEqual(["a"]);
    expect(ids(fold([both, of("i", 1, []), ask("a"), of("j", 1, [])]))).toEqual(["a"]); // the first came before the question
  });
  it("the same id in another turn is another question", () => {
    const r = fold([mine, ask("a"), nested("n", "t1"), ask("a", { turnId: "n" }), end("n")]);
    expect(r.liveAsks.map((one) => one.turnId)).toEqual(["t1"]);
  });
  it("a reload: what the reader knew stays while its turn is open and its call has no result", () => {
    const events = [mine, ask("a", { toolCallId: "x" })];
    const snapshot = (turns: unknown[], messages: unknown[] = []): Ev => ({ type: "messages.snapshot", messages, turns });
    const open = { turnId: "t1", threadId: "h", inputIds: ["i"] };
    const result = (preliminary: boolean) => ({ id: "m1", role: "tool", turnId: "t1", threadId: "h", content: [{ type: "tool-result", toolCallId: "x", content: [], ...(preliminary ? { preliminary } : {}) }] });
    expect(ids(fold([...events, snapshot([open])]))).toEqual(["a"]);
    expect(ids(fold([...events, snapshot([open], [result(true)])]))).toEqual(["a"]);
    expect(ids(fold([...events, snapshot([open], [result(false)])]))).toEqual([]);
    expect(ids(fold([...events, snapshot([{ ...open, outcome: { type: "success" } }])]))).toEqual([]);
    expect(ids(fold([...events, snapshot([])]))).toEqual([]);
    expect(ids(fold([snapshot([open])]))).toEqual([]); // a new reader knows nothing of it
  });
});
