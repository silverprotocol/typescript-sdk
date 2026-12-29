/**
 * What a fold does when it lacks something: the two parts of its resync condition, one for the messages and one for the
 * shared state. What it does follows from which of them are set, whatever set them.
 */
import { describe, expect, it } from "vitest";
import type { AgEvent, JsonValue } from "./agjson.js";
import { AG_EVENT_MAX_DEPTH } from "./wire.js";
import { UnsupportedOptionError } from "./failure.js";
import { ingestAgEvents } from "./ingest.js";
import { unreadSnapshot } from "./omitted.js";
import { Reducer } from "./reduce.js";

const turn = (seq: number, turnId = "t"): object => ({ type: "turn.start", seq, threadId: "h", turnId });
const message = (seq: number, id = `m${seq}`): object => ({ type: "message.start", seq, id, role: "assistant", turnId: "t", threadId: "h" });
const text = (seq: number, id = "x"): object => ({ type: "text.start", seq, id, turnId: "t" });
const state = (seq: number, snapshot: unknown): object => ({ type: "state.snapshot", seq, snapshot });
const change = (seq: number, patch: unknown): object => ({ type: "state.delta", seq, patch });
const messages = (seq: number, more: object = {}): object => ({ type: "messages.snapshot", seq, messages: [], turns: [{ turnId: "t", threadId: "h" }], ...more });
const badState = (seq: number): object => ({ type: "state.snapshot", seq });
const badMessages = (seq: number): object => ({ type: "messages.snapshot", seq, messages: "none" });

const fold = (events: readonly object[], r = new Reducer()): Reducer => {
  for (const ev of events) r.push(ev as AgEvent);
  return r;
};
const read = (events: readonly object[], r = new Reducer()): Reducer => fold(ingestAgEvents(events as JsonValue[]), r);
/** Which parts are set, and the shared state. */
const now = (r: Reducer): [string, unknown] => {
  expect(r.needsResync).toBe(r.resync.messages || r.resync.state);
  return [[r.resync.messages ? "messages" : "", r.resync.state ? "state" : ""].filter(Boolean).join("+") || "clear", r.result().state];
};
const ids = (r: Reducer): string[] => r.result().messages.map(({ id }) => id);

describe("after a gap", () => {
  const holds = [turn(0), state(1, { a: 1 }), message(3)];
  it("a fold that holds shared state waits for both snapshots, in either order", () => {
    expect(now(fold(holds))).toEqual(["messages+state", { a: 1 }]);
    const r = fold([...holds, messages(4)]);
    expect(now(r)).toEqual(["state", { a: 1 }]);
    expect(now(fold([state(5, { a: 2 }), turn(6, "u")], r))).toEqual(["clear", { a: 2 }]);
    expect(now(fold([...holds, state(4, { a: 2 }), messages(5)]))).toEqual(["clear", { a: 2 }]);
  });
  it("once the messages have come, they go on while the state is still out", () => {
    const r = fold([...holds, messages(4), message(5), change(6, { a: 9 }), text(7)]);
    expect(now(r)).toEqual(["state", { a: 1 }]);
    expect(ids(r)).toEqual(["m5"]);
    expect(r.result().messages[0]!.content).toHaveLength(1);
    expect(now(fold([state(8, { a: 9 }), change(9, { b: 1 })], r))).toEqual(["clear", { a: 9, b: 1 }]);
  });
  it.each<[string, unknown]>([["{}", {}], ["null", null], ["0", 0], ['""', ""], ["false", false]])("shared state that is %s counts as held", (_, value) => {
    expect(now(fold([turn(0), state(1, value), message(3), messages(4)]))[0]).toBe("state");
  });
  it("a fold that holds none waits for the messages alone, and can't know better", () => {
    expect(now(fold([turn(0), message(2), messages(3)]))).toEqual(["clear", undefined]);
    for (const nothing of [7, []]) expect(now(fold([turn(0), change(1, nothing), message(3), messages(4)]))).toEqual(["clear", undefined]);
    expect(now(fold([turn(0), message(2), messages(3), change(4, { y: 2 })]))).toEqual(["clear", { y: 2 }]);
  });
  it("a snapshot at 0 starts anew, and one across a gap clears only its own part", () => {
    expect(now(fold([...holds, messages(4), state(0, { a: 2 }), turn(1, "u")]))).toEqual(["clear", { a: 2 }]);
    expect(now(fold([...holds, messages(4), state(9, { a: 2 })]))[0]).toBe("messages");
  });
  it("an event that comes twice is the same", () => {
    expect(now(fold([turn(0), state(1, { a: 1 }), message(2), text(2), messages(3)]))[0]).toBe("state");
  });
  it("another error of the messages leaves the state alone", () => {
    expect(now(fold([turn(0), state(1, { a: 1 }), message(2), text(3), text(4), messages(5)]))).toEqual(["clear", { a: 1 }]);
  });
});

describe("a change of the state that the waiting fold discards", () => {
  const waiting = [turn(0), message(1), text(2), text(3)]; // the second start of a block: only the messages wait
  it("counts, unless it would have left the state as it is", () => {
    for (const patch of [7, "x", true, null, []]) expect(now(fold([...waiting, change(4, patch), messages(0)])), JSON.stringify(patch)).toEqual(["clear", undefined]);
    for (const patch of [{}, { a: 1 }, [{ op: "add", path: "/a", value: 1 }]]) expect(now(fold([...waiting, change(4, patch), messages(0)])), JSON.stringify(patch)).toEqual(["state", undefined]);
  });
  it("an empty object counts only where the state is no object", () => {
    const after = (value: unknown, patch: unknown): Reducer => fold([turn(0), state(1, value), message(2), text(3), text(4), change(5, patch), messages(0)]);
    expect(now(after({ a: 1 }, {}))).toEqual(["clear", { a: 1 }]);
    expect(now(after([1], {}))).toEqual(["state", [1]]);
    const r = after({ a: 1 }, { a: 2 });
    expect(now(r)).toEqual(["state", { a: 1 }]);
    expect(now(fold([state(1, { a: 2 })], r))).toEqual(["clear", { a: 2 }]);
  });
  it("the one that shows the gap counts too", () => {
    expect(now(fold([turn(0), change(2, { k: 1 }), messages(3)]))).toEqual(["state", undefined]);
    expect(now(fold([turn(0), change(2, { k: 1 }), messages(3), state(4, { k: 1 })]))).toEqual(["clear", { k: 1 }]);
  });
});

describe("a snapshot at a number that was there before", () => {
  it("is not folded, and leaves the number where it was", () => {
    const r = fold([turn(0), state(1, { a: 1 }), change(2, { a: 2 }), state(1, { a: 1 })]);
    expect(now(r)).toEqual(["messages+state", { a: 2 }]);
    expect(now(fold([messages(3)], r))).toEqual(["state", { a: 2 }]);
    expect(now(fold([state(4, { a: 2 })], r))).toEqual(["clear", { a: 2 }]);
  });
  it("replaces no message", () => {
    const r = fold([turn(0), message(1), messages(1)]);
    expect(now(r)).toEqual(["messages", undefined]);
    expect(ids(r)).toEqual(["m1"]);
  });
  it("one of the state is doubt in the state, also where the fold holds none", () => {
    expect(now(fold([turn(0), message(1), state(1, { a: 1 }), messages(2)]))).toEqual(["state", undefined]);
  });
});

describe("a snapshot that the reader can't read", () => {
  it("of the state: the state part, its own number, and the messages go on", () => {
    const r = read([turn(0), state(1, { a: 1 }), badState(2), message(3)]);
    expect(now(r)).toEqual(["state", { a: 1 }]);
    expect(ids(r)).toEqual(["m3"]);
    expect(r.omissions).toEqual([]);
    expect(now(read([badState(4), state(5, { a: 2 })], r))).toEqual(["clear", { a: 2 }]);
    expect(now(read([turn(0), badState(1)]))).toEqual(["state", undefined]);
  });
  it("of the messages: two in a row and then a good one ask for no state", () => {
    expect(now(read([turn(0), state(1, { a: 1 }), badMessages(2), badMessages(3), messages(4)]))).toEqual(["clear", { a: 1 }]);
    expect(now(read([turn(0), badMessages(1), message(2)]))[0]).toBe("messages");
  });
  it("one that comes twice takes no number the second time", () => {
    const r = read([turn(0), state(1, { a: 1 }), badMessages(2), badMessages(2)]);
    expect(now(r)[0]).toBe("messages+state");
    expect(now(read([messages(3), state(4, { a: 2 })], r))).toEqual(["clear", { a: 2 }]);
  });
  it("too deep, and pushed without the reader", () => {
    let deep: unknown = 1;
    for (let i = 0; i < AG_EVENT_MAX_DEPTH + 5; i++) deep = [deep];
    expect(now(fold([turn(0), state(1, deep), message(2)]))).toEqual(["state", undefined]);
    expect(now(fold([turn(0), messages(1, { messages: [{ id: "m", role: "assistant", content: [], _meta: { deep } }] })]))[0]).toBe("messages");
    expect(now(fold([turn(0), messages(1, { messages: [{ id: "m", role: "assistant", content: [], _meta: { deep } }] }), messages(2)]))[0]).toBe("clear");
  });
  it("only the reader's own word counts, not what an event says of itself", () => {
    for (const ignoredType of ["messages.snapshot", "state.snapshot"]) {
      const said = { type: "ext.agjson.ignored", seq: 1, ignoredType, raw: {} };
      expect(now(read([turn(0), said, message(2)]))[0]).toBe("clear");
      expect(now(fold([turn(0), said, message(2)]))[0]).toBe("clear");
    }
  });
  it("the reader's word can come along from another process", () => {
    const [event] = ingestAgEvents([badState(1)] as JsonValue[]);
    expect(unreadSnapshot(event!)).toBe("state.snapshot");
    const sent = JSON.parse(JSON.stringify(event)) as AgEvent;
    expect(unreadSnapshot(sent)).toBeUndefined();
    const r = fold([turn(0)]);
    r.push(sent, undefined, "state.snapshot");
    expect(now(r)[0]).toBe("state");
    // JSON has no undefined, and a word that nobody knows must not pass for "none".
    expect(now(fold([turn(0)]))[0]).toBe("clear");
    const none = fold([turn(0)]);
    none.push({ ...sent }, [], null);
    expect(now(none)[0]).toBe("clear");
    expect(() => none.push(message(2) as AgEvent, [], "state-snapshot" as never)).toThrow(UnsupportedOptionError);
    none.push(message(2) as AgEvent);
    expect(ids(none)).toEqual(["m2"]);
  });
});
