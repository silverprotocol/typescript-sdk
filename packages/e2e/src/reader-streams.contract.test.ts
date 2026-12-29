// Contract cases for a reader: blocks that name a message, snapshots in the middle of a stream, lost events, nested turns.
import { AgClosedEvent, AgReduceResult, ingestAgEvent, Reducer, type AgEvent, type JsonValue } from "@silverprotocol/core";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Raw = Record<string, unknown>;
const read = (events: readonly Raw[], reducer = new Reducer()): Reducer => {
  for (const event of events) reducer.push(ingestAgEvent(structuredClone(event) as unknown as JsonValue) as AgEvent);
  return reducer;
};
const numbered = (events: readonly Raw[]): Raw[] => events.map((event, seq) => ({ ...event, seq }));
const parts = (reducer: Reducer): [boolean, boolean] => [reducer.resync.messages, reducer.resync.state];
const turn = (turnId = "t"): Raw => ({ type: "turn.start", turnId, threadId: "h" });
const message = (id: string, turnId = "t"): Raw => ({ type: "message.start", id, role: "assistant", turnId, threadId: "h" });
const ended = (id: string): Raw => ({ type: "message.end", id });
const closed = (turnId = "t"): Raw => ({ type: "turn.done", turnId, outcome: { type: "success" }, finishReason: "stop" });
const holds = (reducer: Reducer, id: string): number | undefined => reducer.result().messages.find((one) => one.id === id)?.content.length;

describe("a block that names a message", () => {
  const kinds: [string, (messageId?: string) => Raw][] = [
    ["text.start", (messageId) => ({ type: "text.start", id: "b", ...(messageId === undefined ? {} : { messageId }) })],
    ["reasoning.start", (messageId) => ({ type: "reasoning.start", id: "b", ...(messageId === undefined ? {} : { messageId }) })],
    ["tool.start", (messageId) => ({ type: "tool.start", toolCallId: "b", name: "f", ...(messageId === undefined ? {} : { messageId }) })],
    ["content.block", (messageId) => ({ type: "content.block", block: { type: "text", text: "a" }, ...(messageId === undefined ? {} : { messageId }) })],
  ];
  it.each(kinds)("%s: lands in the open message that it names, not in the newest", (_kind, block) => {
    const both = read(numbered([turn(), message("a"), message("b"), block("a")]));
    expect([parts(both), holds(both, "a"), holds(both, "b")]).toEqual([[false, false], 1, 0]);
    const one = read(numbered([turn(), message("a"), message("b"), ended("b"), block("a")]));
    expect([parts(one), holds(one, "a"), holds(one, "b")]).toEqual([[false, false], 1, 0]);
  });
  it.each(kinds)("%s: naming no message after the newest has ended asks for the messages again", (_kind, block) => {
    expect(parts(read(numbered([turn(), message("a"), message("b"), ended("b"), block()])))).toEqual([true, false]);
  });
  const closedOnes: [string, Raw[], string][] = [
    ["one that has ended", [turn(), message("a"), ended("a"), message("b")], "a"],
    ["one of another turn", [turn("s"), message("a", "s"), turn(), message("b")], "a"],
    ["one that a snapshot brought", [{ type: "messages.snapshot", messages: [{ id: "a", role: "assistant", turnId: "t", threadId: "h", content: [] }] }, turn(), message("b")], "a"],
    ["one that a result built", [turn(), message("m"), { type: "tool.start", toolCallId: "c", name: "f", messageId: "m" }, ended("m"), { type: "tool.done", toolCallId: "c", content: [], outcome: "ok", turnId: "t", messageId: "a" }, message("b")], "a"],
  ];
  it.each(closedOnes)("naming %s changes nothing and asks for the messages again", (_which, before, named) => {
    for (const [kind, block] of kinds) {
      const plain = read(numbered(before));
      expect(parts(plain), kind).toEqual([false, false]);
      const reader = read(numbered([...before, { ...block(named), turnId: "t" }]));
      expect(parts(reader), kind).toEqual([true, false]);
      expect(reader.result(), kind).toEqual(plain.result());
    }
  });
  it.each(kinds)("%s: naming a message that nobody knows lands in the newest open one", (_kind, block) => {
    const reader = read(numbered([turn(), message("a"), block("nobody")]));
    expect([parts(reader), holds(reader, "a")]).toEqual([[false, false], 1]);
  });
});

/** What a host sends to a client that joins: the shared state, the conversation, the memory of the thread. */
const snapshot = (reducer: Reducer, without: readonly string[] = []): Raw[] => {
  const held = reducer.result();
  const all: Raw = { type: "messages.snapshot", messages: held.messages, turns: held.turns ?? [], artifacts: held.artifacts ?? [], memory: (held.memory ?? []).filter((one) => one.scope === "thread") };
  return [...(held.state === undefined || without.includes("state") ? [] : [{ type: "state.snapshot", snapshot: held.state }]), Object.fromEntries(Object.entries(all).filter(([key]) => !without.includes(key)))];
};
/** A client that joins after `at` events. */
const joined = (events: readonly Raw[], at: number, without: readonly string[] = []): Reducer => read(numbered([...snapshot(read(numbered(events.slice(0, at))), without), ...events.slice(at)]));

describe("a snapshot in the middle of a stream", () => {
  const stream: Raw[] = [turn(), { type: "state.snapshot", snapshot: { a: 1 } }, message("a"), ended("a"), closed(), turn("u"), message("b", "u"), { type: "text.start", id: "x", messageId: "b" }, { type: "text.delta", id: "x", delta: "one " }, { type: "text.delta", id: "x", delta: "two" }, { type: "text.end", id: "x" }, ended("b"), closed("u")];
  const whole = read(numbered(stream)).result();
  it("between two turns: the rest gives the same conversation", () => {
    const reader = joined(stream, 5);
    expect(parts(reader)).toEqual([false, false]);
    expect(reader.result()).toEqual(whole);
  });
  it("control: inside an open text the rest of that text is lost, and nothing says so", () => {
    const reader = joined(stream, 9);
    expect(parts(reader)).toEqual([false, false]);
    expect(reader.result().messages).not.toEqual(whole.messages);
  });
  it("control: without the turns, and without the state, each lacks what was left out", () => {
    for (const left of ["turns", "state"] as const) expect(joined(stream, 5, [left]).result()[left], left).not.toEqual(whole[left]);
    expect(parts(joined(stream, 5, ["state"]))).toEqual([false, false]); // nothing says so
  });
  it("control: a rest that is not numbered anew asks for the messages again", () => {
    const rest = numbered(stream).slice(5);
    expect(parts(read([...numbered(snapshot(read(numbered(stream.slice(0, 5))))), ...rest]))[0]).toBe(true);
  });
  it("a memory record of the user, written before and changed after, has to be given again", () => {
    const write: Raw = { type: "memory.write", scope: "user", key: "k", value: { n: 1 } };
    const events: Raw[] = [turn(), write, closed(), turn("u"), { type: "memory.write", scope: "user", key: "k", patch: [{ op: "replace", path: "/n", value: 2 }] }, closed("u")];
    const after = snapshot(read(numbered(events.slice(0, 3))));
    const given = read(numbered([...after, write, ...events.slice(3)]));
    expect(parts(given)).toEqual([false, false]);
    expect(given.result().memory).toEqual(read(numbered(events)).result().memory);
    expect(parts(read(numbered([...after, ...events.slice(3)])))).toEqual([true, false]);
  });
});

describe("one lost event of a recording with shared state", () => {
  const corpus = new URL("../corpus/", import.meta.url);
  const recordings = readdirSync(corpus).sort().flatMap((folder) => ["claude", "openai", "adk", "vercel", "pi"].flatMap((name): [string, Raw[]][] => {
    const file = new URL(`${folder}/${name}.agjson.json`, corpus);
    if (!existsSync(file)) return [];
    const events = JSON.parse(readFileSync(file, "utf8")) as Raw[];
    return events.some((event) => String(event["type"]).startsWith("state.")) ? [[`${folder}/${name}`, events]] : [];
  }));
  it("there are such recordings", () => expect(recordings.length).toBeGreaterThan(0));
  it("a snapshot of the messages alone leaves either a wait or the right state", () => {
    for (const [name, events] of recordings) {
      const whole = read(events).result();
      const states = events.filter((event) => String(event["type"]).startsWith("state."));
      for (let lost = 1; lost < events.length - 1; lost++) {
        if (states.length === 1 && events[lost] === states[0]) continue; // a reader that never saw state can't know of it
        const reader = read([...events.slice(0, lost), ...events.slice(lost + 1), { ...snapshot(read(events), ["state"])[0], seq: events.length }]);
        const right = JSON.stringify(reader.result().state) === JSON.stringify(whole.state) && "state" in reader.result() === "state" in whole;
        expect(reader.needsResync || right, `${name} without event ${lost}`).toBe(true);
      }
    }
  });
});

describe("what a nested turn's start says", () => {
  const start = (more: Raw): Raw => ({ type: "subagent.start", turnId: "n", parentTurnId: "t", ...more });
  const record = (reducer: Reducer) => reducer.result().turns?.find((one) => one.turnId === "n");
  const first = { toolCallId: "c", agentId: "a1", agentName: "Finder" };
  it("the call, the agent and its name are on the turn's record, and a second start changes none of them", () => {
    const reader = read(numbered([turn(), start(first), start({ toolCallId: "d", agentId: "a2", agentName: "Other" })]));
    expect(parts(reader)).toEqual([false, false]);
    expect(record(reader)).toMatchObject(first);
  });
  it("a turn whose thread is not known yet has them once it is", () => {
    const reader = read(numbered([start({ parentTurnId: "r", ...first }), { ...turn("r") }]));
    expect(parts(reader)).toEqual([false, false]);
    expect(record(reader)).toMatchObject({ ...first, parentTurnId: "r", threadId: "h" });
  });
});

describe("the members of a snapshot", () => {
  it("each member of the result but the messages and the state is an optional one of the snapshot", () => {
    const members = Object.keys((AgReduceResult as unknown as { shape: Raw }).shape).filter((name) => !["messages", "state"].includes(name));
    expect(members.length).toBeGreaterThan(0);
    const event = { type: "messages.snapshot", seq: 0, messages: [] };
    expect(AgClosedEvent.safeParse(event).success).toBe(true);
    for (const name of members) {
      expect(AgClosedEvent.safeParse({ ...event, [name]: [] }).success, name).toBe(true);
      expect(AgClosedEvent.safeParse({ ...event, [name]: 7 }).success, `${name} is a member that the schema knows`).toBe(false);
    }
  });
});
