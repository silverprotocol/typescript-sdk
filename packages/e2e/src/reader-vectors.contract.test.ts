// Vectors for a reader: gaps, shared state, omitted parts, nested turns.
import { describe, expect, it } from "vitest";
import { StreamAssembler, AgBlock, AgEvent, ingestAgEvent, readStoredAgMessage, omittedFrom, Reducer, unreadSnapshot, type JsonValue } from "@silverprotocol/core";
type R = Record<string, unknown>;
/** One case: what a reader says of a stream, against what the text says. */
const rows = (name: string, f: () => unknown, want: unknown): void => void it(name, () => expect(f()).toEqual(want));
class F {
  r = new Reducer(); reports = 0; ev: R[] = [];
  p(...evs: R[]) { for (const e of evs) { const x = ingestAgEvent(e as unknown as JsonValue) as AgEvent; this.reports += omittedFrom(x).length; this.ev.push(x as unknown as R); this.r.push(x); } return this; }
  get c() { return [this.r.resync.messages, this.r.resync.state]; }
  get s() { return this.r.result() as unknown as { state?: unknown; messages: { id: string; content: R[] }[]; turns: R[]; memory: R[]; artifacts: R[] }; }
  get o() { return this.r.omissions.map((x) => ({ m: x.messageId, t: x.turnId, c: x.toolCallId, a: x.artifactId, p: x.path.join(".") })); }
}
const t = (seq: number, id = "t") => ({ type: "turn.start", seq, turnId: id, threadId: "h" });
const m = (seq: number, id = "m", turnId = "t") => ({ type: "message.start", seq, id, role: "assistant", turnId, threadId: "h" });
const ss = (seq: number, snapshot: unknown) => ({ type: "state.snapshot", seq, snapshot });
const sd = (seq: number, patch: unknown) => ({ type: "state.delta", seq, patch });
const ms = (seq: number, messages: unknown[] = [], more: R = {}) => ({ type: "messages.snapshot", seq, messages, ...more });
const bad = (seq: number) => sd(seq, [{ op: "replace", path: "/zz", value: 1 }]);
const unreadM = (seq: number) => ms(seq, "x" as never);
const unreadS = (seq: number) => ({ type: "state.snapshot", seq, snapshot: { q: 1 }, turnId: 7 });
const deep = () => { let d: unknown = 1; for (let i = 0; i < 1100; i++) d = [d]; return d; };
const usage = { inputTokens: 1, outputTokens: 1 };
describe("a reader with a gap, a doubt or an omission", () => {
  // a change of the state that fails
  rows("a change of the state that fails: the messages go on, the state waits, and a new state ends the wait", () => { const f = new F().p(t(0), ss(1, { a: 1 })); const seen: unknown[] = []; for (const e of [bad(2), m(3), sd(4, { a: 2 }), { type: "message.end", seq: 5, id: "m", usage }, { type: "turn.done", seq: 6, turnId: "t", outcome: { type: "success" }, finishReason: "stop", usage }]) { f.p(e); seen.push(f.c); } const mid = [f.s.messages.length, (f.s.turns[0]!["outcome"] as R)["type"], f.s.state]; f.p(ss(7, { a: 2 })); return [seen, mid, f.c, f.s.state]; }, [[...Array(5)].map(() => [false, true]), [1, "success", { a: 1 }], [false, false], { a: 2 }]);
  rows("the same in a reader that holds no state", () => { const f = new F().p(t(0), bad(1), m(2)); return [f.c, f.s.messages.length]; }, [[false, true], 1]);
  rows("a snapshot of the messages does not end the wait for the state", () => { const f = new F().p(t(0), ss(1, { a: 1 }), bad(2), ms(3)); return f.c; }, [false, true]);
  rows("a gap after it waits for both", () => new F().p(t(0), ss(1, { a: 1 }), bad(2), m(4)).c, [true, true]);
  rows("a number that comes twice after it: each snapshot ends its own part", () => { const f = new F().p(t(0), ss(1, { a: 1 }), m(2), bad(3), m(4)); const a = f.c; f.p(ss(5, { a: 2 })); const b = f.c; f.p(ms(6)); return [a, b, f.c]; }, [[true, true], [true, false], [false, false]]);
  // snapshots that cannot be read
  rows("two unreadable snapshots of the messages, then a good one: the state is not in doubt", () => { const f = new F().p(t(0), ss(1, { a: 1 }), unreadM(2), unreadM(3), ms(4)); const a = [f.c, f.s.state]; f.p(m(5)); return [a, f.s.messages.length]; }, [[[false, false], { a: 1 }], 1]);
  rows("a snapshot with the number of an unreadable one is not folded", () => { const f = new F().p(t(0), unreadM(1), unreadM(2), ms(2, [{ id: "z", role: "user", content: [] }])); return [f.c[0], f.s.messages.length]; }, [true, 0]);
  rows("an unreadable state after a failed change: the next good state ends the wait", () => { const f = new F().p(t(0), ss(1, { a: 1 }), bad(2), unreadS(3), ss(4, { a: 2 })); return [f.c, f.s.state]; }, [[false, false], { a: 2 }]);
  rows("a snapshot that is too deep, given without the ingest: a later good one ends the wait", () => { const r = new Reducer(); r.push(t(0) as never); r.push(ms(1, [{ id: "z", role: "user", content: [], metadata: { k: deep() } }]) as never); r.push(ms(2) as never); return r.needsResync; }, false);
  rows("a snapshot that is too deep waits for messages by both ways, and a state does not end that", () => { const e = ms(1, [{ id: "z", role: "user", content: [], metadata: { k: deep() } }]); const r = new Reducer(); r.push(t(0) as never); r.push(e as never); const a = r.resync.messages; r.push(ss(2, {}) as never); const b = r.resync.messages; r.push(ms(3) as never); const f = new F().p(t(0), e); const x = f.c[0]; f.p(ss(2, {})); const y = f.c[0]; f.p(ms(3)); return [a, b, r.needsResync, x, y, f.c[0]]; }, [true, true, false, true, true, false]);
  rows("a gap where state is held: the messages come first, then the state", () => { const f = new F().p(t(0), ss(1, { a: 1 }), m(3)); const a = f.c; f.p(ms(4)); const b = f.c; f.p(ss(5, {})); return [a, b, f.c]; }, [[true, true], [false, true], [false, false]]);
  for (const k of ["messages.snapshot", "state.snapshot"]) rows(`an event that only says it was an unreadable ${k} sets nothing`, () => { const f = new F().p(t(0), { type: "ext.agjson.ignored", seq: 1, ignoredType: k }, m(2)); return [f.c, f.s.messages.length]; }, [[false, false], 1]);
  rows("the sign of an unreadable snapshot counts when it is handed over beside a copy", () => { const x = ingestAgEvent(unreadM(1) as unknown as JsonValue) as AgEvent; const r = new Reducer(); r.push(t(0) as never); r.push(JSON.parse(JSON.stringify(x)), omittedFrom(x), unreadSnapshot(x)); return r.resync.messages; }, true);
  // items 2 and 88
  rows("a new state after a failed change keeps what the messages gained meanwhile", () => { const f = new F().p(t(0), ss(1, { a: 1 }), bad(2), m(3), ss(4, { a: 2 })); return [f.c, f.s.state, f.s.messages.length]; }, [[false, false], { a: 2 }, 1]);
  rows("a state that starts the count anew keeps the messages, and the count goes on from it", () => { const f = new F().p(t(0), ss(1, { a: 1 }), bad(2), m(3), ss(0, { a: 1 })); const n = f.s.messages.length; f.p(t(1, "t2")); return [f.c, n, f.s.turns.length]; }, [[false, false], 1, 2]);
  rows("after a number that came twice, a snapshot of the messages lets them go on while the state waits", () => { const f = new F().p(t(0), ss(1, { a: 1 }), m(2), m(3), { type: "text.start", seq: 4, id: "b", messageId: "m" }, ms(5)); const a = f.c; f.p(m(6, "m2")); const n = f.s.messages.length; f.p(ss(7, {})); return [a, n, f.c]; }, [[false, true], 1, [false, false]]);
  const g = () => new F().p(t(0), ss(1, { a: 1 }), m(3));
  rows("item 88 (a)", () => { const f = g().p(ms(4)); const a = [f.r.needsResync, f.s.state]; f.p(ss(5, { a: 2 })); const b = [f.r.needsResync, f.s.state]; f.p(t(6, "u")); return [a, b, f.s.turns.length > 0]; }, [[true, { a: 1 }], [false, { a: 2 }], true]);
  rows("item 88 (e): the state, then the messages", () => g().p(ss(4, {}), ms(5)).r.needsResync, false);
  rows("item 88 (e): the messages, a turn, then the state", () => g().p(ms(4), t(5, "u"), ss(6, {})).r.needsResync, false);
  rows("item 88 (e): the messages, a turn, then a state that starts the count anew", () => g().p(ms(4), t(5, "u"), ss(0, {})).r.needsResync, false);
  rows("item 88 (e): a state with the number of the messages before it", () => g().p(ms(4), ss(4, {})).r.needsResync, true);
  rows("item 88 (f)", () => new F().p(t(0), ss(1, { a: 1 }), m(2), { type: "text.start", seq: 2, id: "b", messageId: "m" }, ms(3)).r.needsResync, true);
  rows("item 88 (b)", () => { const f = new F().p(t(0), m(2), ms(3)); const h = new F().p(t(0), sd(2, { k: 1 }), ms(3)); const x = h.r.needsResync; h.p(ss(4, { k: 1 })); return [f.r.needsResync, "state" in f.s, x, h.r.needsResync]; }, [false, false, true, false]);
  for (const v of [{}, null, 0, "", false]) rows(`item 88 (c): the state is ${JSON.stringify(v)}`, () => new F().p(t(0), ss(1, v), m(3), ms(4)).r.needsResync, true);
  rows("item 88 (c): an empty change", () => new F().p(t(0), sd(1, {}), m(3), ms(4)).r.needsResync, true);
  for (const v of [7, []]) rows(`item 88 (d): the change is ${JSON.stringify(v)}`, () => { const f = new F().p(t(0), sd(1, v), m(3), ms(4)); return [f.r.needsResync, "state" in f.s]; }, [false, false]);
  const text = (seq: number) => ({ type: "text.start", seq, id: "b", messageId: "m" });
  rows("item 88 (g)", () => { const f = new F().p(t(0), sd(1, { cfg: { a: 1, b: 2 } }), m(3), ms(4), ss(5, { cfg: { a: 5 } })); return [f.r.needsResync, f.s.state]; }, [false, { cfg: { a: 5 } }]);
  rows("item 88 (h)", () => new F().p(t(0), ss(1, { a: 1 }), m(2), text(3), text(4), ms(5)).r.needsResync, false);
  rows("item 88 (i)", () => { const f = new F().p(t(0), m(2), ms(3), sd(4, { y: 2 })); return [f.r.needsResync, f.s.state]; }, [false, { y: 2 }]);
  rows("item 88 (j): an empty change", () => new F().p(t(0), m(2), sd(3, {}), ms(4)).r.needsResync, true);
  for (const v of [7, "x", true, null, []]) rows(`item 88 (j): the change is ${JSON.stringify(v)}`, () => { const f = new F().p(t(0), m(2), sd(3, v), ms(4)); return [f.r.needsResync, "state" in f.s]; }, [false, false]);
  const k = (patch: unknown) => new F().p(t(0), ss(1, { a: 1 }), m(2), text(3), text(4), sd(5, patch), ms(0));
  for (const v of [{}, 7, []]) rows(`item 88 (k): the change is ${JSON.stringify(v)}`, () => { const f = k(v); return [f.r.needsResync, f.s.state]; }, [false, { a: 1 }]);
  rows("item 88 (k): a change of a value", () => { const f = k({ a: 2 }); const a = [f.r.needsResync, f.s.state]; f.p(ss(1, { a: 2 })); return [a, f.r.needsResync]; }, [[true, { a: 1 }], false]);
  rows("item 88 (k): the state is a list", () => new F().p(t(0), ss(1, [1]), m(2), text(3), text(4), sd(5, {}), ms(0)).r.needsResync, true);
  rows("item 88 (l)", () => { const f = new F().p(t(0), ss(1, { a: 1 }), unreadS(2)); const a = [f.r.needsResync, f.s.state]; f.p(unreadS(3), ss(4, { a: 2 })); const h = new F().p(t(0), ss(1, deep())); return [a, f.r.needsResync, f.s.state, h.r.needsResync, "state" in h.s]; }, [[true, { a: 1 }], false, { a: 2 }, true, false]);
  rows("item 88 (m)", () => { const f = new F().p(t(0), ss(1, { a: 1 }), sd(2, { a: 2 }), ss(1, { a: 1 })); const a = [f.r.needsResync, f.s.state]; f.p(ms(3)); const b = f.r.needsResync; f.p(ss(4, { a: 2 })); return [a, b, f.r.needsResync]; }, [[true, { a: 2 }], true, false]);
  rows("a snapshot with a number that was there before is not folded", () => { const b = () => new F().p(t(0), ss(1, { a: 1 }), m(2)); const x = b().p(ms(2)); const y = b().p(ss(1, { a: 9 })); return [x.r.needsResync, x.s.messages.length, y.r.needsResync, y.s.state]; }, [true, 1, true, { a: 1 }]);
  rows("an unreadable state in a turn: the turn closes, and the state waits", () => { const f = new F().p(t(0), ss(1, { a: 1 }), unreadS(2), { type: "turn.done", seq: 3, turnId: "t", outcome: { type: "success" }, finishReason: "stop" }); return [f.c, f.s.state, (f.s.turns[0]!["outcome"] as R)?.["type"]]; }, [[false, true], { a: 1 }, "success"]);
  // omissions
  const U = { type: "zz" }, T = { type: "text", text: "a" };
  const res = (id: string, content: unknown[], more: R = {}) => ({ type: "tool-result", toolCallId: id, content, ...more });
  rows("an entry names the outermost result it lies in, from a snapshot", () => new F().p(ms(0, [{ id: "m1", turnId: "t", role: "assistant", content: [T, U, res("c1", [T, U, res("c2", [U])])] }])).o.map((x) => [x.m, x.t, x.c, x.p]), [["m1", "t", undefined, "messages.0.content.1"], ["m1", "t", "c1", "messages.0.content.2.content.1"], ["m1", "t", "c1", "messages.0.content.2.content.2.content.0"]]);
  const start = (seq: number, id: string) => ({ type: "tool.start", seq, toolCallId: id, name: "f", messageId: "m" });
  const done = (seq: number, id: string, content: unknown[], more: R = {}) => ({ type: "tool.done", seq, toolCallId: id, messageId: "m", content, outcome: "ok", ...more });
  const L1 = () => new F().p(t(0), m(1), start(2, "c1"), start(3, "c2"), done(4, "c1", [res("c2", [U])], { more: true }));
  rows("an entry names the outermost result it lies in, from a result", () => L1().o.map((x) => [x.m, x.c, x.p]), [["m", "c1", "content.0.content.0"]]);
  rows("the final of the outer result drops the entry, one of the inner call does not", () => [L1().p(done(5, "c1", [T])).o.length, L1().p(done(5, "c2", [T])).o.length], [0, 1]);
  rows("a result that a snapshot brought keeps its entry when the call has a further one", () => { const f = new F().p(ms(0, [{ id: "m", turnId: "t", role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", name: "f", input: {} }, res("c1", [T, U], { preliminary: true })] }], { turns: [{ turnId: "t", threadId: "h" }] }), done(1, "c1", [T], { more: true }), done(2, "c1", [T, T])); return [f.r.needsResync, f.s.messages[0]?.content.filter((b) => b["type"] === "tool-result").length, f.o.length]; }, [false, 2, 1]);
  const one = () => new F().p(t(0), m(1), start(2, "c1"), done(3, "c1", [U]));
  rows("a second final result asks for the messages again and adds no entry", () => { const f = one().p(done(4, "c1", [U, U])); return [f.r.needsResync, f.o.length, f.reports]; }, [true, 1, 3]);
  rows("a reader that waits adds no entry", () => { const f = one().p(m(6, "x"), done(7, "c2", [U])); return [f.o.length, f.reports]; }, [1, 2]);
  rows("a second final result that can be read asks for the messages again too", () => { const f = one().p(done(4, "c1", [T]), ss(5, {})); const a = f.r.needsResync; f.p(ms(6)); return [a, f.r.needsResync]; }, [true, false]);
  const S1 = () => new F().p(ms(0, [{ id: "m1", turnId: "t", role: "assistant", content: [T, U] }, { id: "m3", turnId: "t", role: "zz", content: [] }], { turns: [{ turnId: "t", threadId: "h" }], artifacts: [{ artifactId: "a1", turnId: "t", threadId: "h", parts: [T, U] }], memory: [{ scope: "thread", key: "k", value: 1, durable: "no" }] }));
  rows("item 87: four places of a snapshot, four entries, and no wait", () => [S1().o.length, S1().c, S1().o], [4, [false, false], S1().o]);
  const cases: [string, R, number][] = [["the removal of one message", { type: "message.remove", seq: 1, id: "m3" }, 3], ["the removal of a turn's messages", { type: "message.remove", seq: 1, id: "*", turnId: "t" }, 2], ["the start of the message", m(1, "m3"), 3], ["a result that builds the message", { type: "tool.done", seq: 1, toolCallId: "c9", messageId: "m3", content: [T], outcome: "ok" }, 3], ["the removal of the other message", { type: "message.remove", seq: 1, id: "m1" }, 3], ["the start of the artifact", { type: "artifact.start", seq: 1, artifactId: "a1", turnId: "t", threadId: "h" }, 3], ["a write of the record", { type: "memory.write", seq: 1, scope: "thread", key: "k", value: 2 }, 3], ["another id", { type: "message.remove", seq: 1, id: "nn" }, 4]];
  for (const [n, e, left] of cases) rows(`item 87: ${n} drops what it names`, () => { const f = S1().p(e); return [f.o.length, f.c]; }, [left, [false, false]]);
  rows("item 87: a message without a readable id goes with the next snapshot only", () => { const f = new F().p(ms(0, [{ id: 7, role: "user", content: [] }, { id: "k", role: "user", content: [] }])); const a = f.o.length; f.p({ type: "message.remove", seq: 1, id: "k" }); const b = f.o.length; f.p(ms(2)); return [a, b, f.o.length]; }, [1, 1, 0]);
  rows("a result given as a block with a part nobody knows is ignored whole", () => { const f = new F().p(t(0), m(1), { type: "content.block", seq: 2, messageId: "m", block: res("c1", [T, U]) }, { type: "message.end", seq: 3, id: "m" }); return [f.ev[2]!["type"], f.reports, f.o.length, f.c]; }, ["ext.agjson.ignored", 0, 0, [false, false]]);
  // a late value, a call without its arguments
  const closed = [t(0), m(1), { type: "text.start", seq: 2, id: "b", messageId: "m" }, { type: "text.end", seq: 3, id: "b" }, { type: "message.end", seq: 4, id: "m" }, { type: "turn.done", seq: 5, turnId: "t", outcome: { type: "success" } }];
  const late = (id: string) => ({ type: "message.metadata", seq: 6, messageId: id, metadata: { "zz/leaf": "L" } });
  rows("a value for a message whose turn has closed goes to that message", () => { const f = new F().p(...closed, late("m")); return [f.r.needsResync, (f.s.messages[0] as unknown as { metadata?: R }).metadata]; }, [false, { "zz/leaf": "L" }]);
  rows("a block after the close, and a value for no message, do not", () => { const a = new F().p(...closed, { type: "content.block", seq: 6, turnId: "t", messageId: "m", block: { type: "data", name: "n", data: "L" } }); const b = new F().p(...closed, late("none")); return [a.r.needsResync, JSON.stringify(a.s).includes('"L"'), b.r.needsResync, JSON.stringify(b.s).includes('"L"')]; }, [true, false, false, false]);
  rows("a call whose arguments never came whole has an empty input", () => { const f = new F().p(t(0), m(1), start(2, "c1"), { type: "tool.args.delta", seq: 3, toolCallId: "c1", delta: "{\"n\":" }, { type: "message.end", seq: 4, id: "m" }, { type: "turn.done", seq: 5, turnId: "t", outcome: { type: "success" }, finishReason: "token_limit" }); const c = f.s.messages[0]!.content; return [c.length, c[0]!["input"], AgBlock.safeParse(c[0]).success, f.r.needsResync]; }, [1, {}, true, false]);
  const deepM = (seq: number) => ms(seq, [{ id: "z", role: "user", content: [], metadata: { k: deep() } }]);
  const deepS = (seq: number) => ss(seq, deep());
  rows("two snapshots that are too deep, then a good one: the state is not in doubt", () => { const f = new F().p(t(0), ss(1, { a: 1 }), deepM(2), deepM(3), ms(4), m(5)); return [f.c, f.s.state, f.s.messages.length]; }, [[false, false], { a: 1 }, 1]);
  rows("a snapshot with the number of one that was too deep is not folded", () => { const f = new F().p(t(0), deepM(1), deepM(2), ms(2, [{ id: "z", role: "user", content: [] }])); return [f.c[0], f.s.messages.length]; }, [true, 0]);
  rows("a state that is too deep after a failed change: the next good state ends the wait", () => { const f = new F().p(t(0), ss(1, { a: 1 }), bad(2), deepS(3), ss(4, { a: 2 })); return [f.c, f.s.state]; }, [[false, false], { a: 2 }]);
  for (const [n, e] of [["another turn", { type: "message.remove", seq: 1, id: "*", turnId: "zz" }], ["another artifact", { type: "artifact.start", seq: 1, artifactId: "a2", turnId: "t", threadId: "h" }], ["another key", { type: "memory.write", seq: 1, scope: "thread", key: "k2", value: 2 }], ["a result in another message", { type: "tool.done", seq: 1, toolCallId: "c9", messageId: "mX", content: [T], outcome: "ok" }], ["the start of another message", m(1, "mY")]] as [string, R][]) rows(`item 87: ${n} drops nothing`, () => S1().p(e).o.length, 4);
  rows("the late value is there after storage", () => { const f = new F().p(...closed, late("m")); const x = readStoredAgMessage(JSON.parse(JSON.stringify(f.s.messages[0]))) as unknown as R; return JSON.stringify(x).includes('"zz/leaf":"L"'); }, true);
  const owner = (rToo: boolean) => { const a = new StreamAssembler() as unknown as { emit(e: R): void; drain(): R[] };
    const x = (e: R) => a.emit(e);
    for (const e of [{ type: "turn.start", turnId: "R", threadId: "A" }, { type: "turn.start", turnId: "P", threadId: "B" }, { type: "turn.done", turnId: "P", outcome: { type: "success" }, finishReason: "stop" }, { type: "subagent.start", turnId: "N", parentTurnId: "P" }, { type: "turn.done", turnId: "N", outcome: { type: "success" }, finishReason: "stop" }, { type: "subagent.done", turnId: "N", parentTurnId: "P" }, ...(rToo ? [{ type: "turn.done", turnId: "R", outcome: { type: "success" }, finishReason: "stop" }] : []), { type: "source", sourceId: "s", sourceType: "url", url: "https://a.example" }]) x(e as R);
    return a.drain().at(-1)?.["turnId"]; };
  rows("item 92 (e): after a nested turn under a closed one, the turn that is still open owns what names none", () => owner(false), "R"); rows("item 92 (e): the same when that one has closed too", () => owner(true), "R");
});
