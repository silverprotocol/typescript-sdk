import { describe, expect, it } from "vitest";
import type { AgEvent, JsonValue } from "./agjson.js";
import { ingestAgEvent } from "./ingest.js";
import { omittedFrom } from "./omitted.js";
import { reduce, Reducer } from "./reduce.js";

type Body = { type: string; [k: string]: unknown };
const odd = { type: "hologram", secret: "zebra-lantern" };
const text = (words: string): object => ({ type: "text", text: words });
const result = (toolCallId: string, ...content: object[]): object => ({ type: "tool-result", toolCallId, content });
const message = (id: string, content: object[], more: object = {}): object => ({ id, role: "assistant", content, turnId: "t", threadId: "h", ...more });
const snapshot = (messages: object[], more: object = {}): Body => ({ type: "messages.snapshot", messages, ...more });
const start: Body = { type: "turn.start", turnId: "t", threadId: "h" };
const open = (id: string): Body => ({ type: "message.start", id, role: "assistant", turnId: "t", threadId: "h" });
const call = (toolCallId: string, messageId: string): Body => ({ type: "tool.start", toolCallId, name: "n", messageId });
const done = (toolCallId: string, content: object[], more: object = {}): Body => ({ type: "tool.done", toolCallId, outcome: "ok", content, ...more });
const read = (bodies: Body[]): AgEvent[] => bodies.map((body, seq) => ingestAgEvent({ seq, ...body } as JsonValue)!);
const after = (...bodies: Body[]): Reducer => {
  const r = new Reducer();
  for (const event of read(bodies)) r.push(event);
  return r;
};
const places = (r: Reducer): string[] => r.omissions.map(({ path }) => path.join("."));

describe("the two parts of the wait", () => {
  const badDelta: Body = { type: "state.delta", patch: [{ op: "remove", path: "/none" }] };
  const state: Body = { type: "state.snapshot", snapshot: { a: 1 } };
  it("a change to the state that fails waits for the state alone", () => {
    const r = after(start, state, badDelta);
    expect([r.needsResync, r.resync]).toEqual([true, { messages: false, state: true }]);
    r.push({ type: "messages.snapshot", seq: 3, messages: [] });
    expect(r.resync).toEqual({ messages: false, state: true });
    r.push({ type: "state.snapshot", seq: 4, snapshot: { b: 1 } });
    expect([r.needsResync, r.result().state]).toEqual([false, { b: 1 }]);
  });
  it("a gap waits for the messages alone, and a new state is taken meanwhile", () => {
    const r = after(start, { ...state, seq: 5 });
    expect([r.resync, r.result().state]).toEqual([{ messages: true, state: false }, { a: 1 }]);
    r.push({ type: "messages.snapshot", seq: 6, messages: [] });
    expect(r.needsResync).toBe(false);
  });
  it("both can be missing, in either order", () => {
    for (const order of [["state", "messages"], ["messages", "state"]]) {
      const r = after(start, state, badDelta);
      let seq = 9; // events were lost, too
      for (const what of order) {
        expect(r.needsResync).toBe(true);
        r.push((what === "state" ? { type: "state.snapshot", seq: seq++, snapshot: {} } : { type: "messages.snapshot", seq: seq++, messages: [] }) as AgEvent);
      }
      expect(r.needsResync, order.join()).toBe(false);
    }
  });
  it("a snapshot of the messages that nobody could read waits for another one, also where nothing was missing before", () => {
    for (const before of [[], [start]]) {
      const r = after(...before, snapshot([{ id: "m", role: "robot", content: [] }]));
      expect([r.resync, r.omissions]).toEqual([{ messages: true, state: false }, []]);
      r.push({ type: "messages.snapshot", seq: before.length + 1, messages: [] });
      expect(r.needsResync).toBe(false);
    }
    expect(after(start, { type: "later" }).needsResync).toBe(false);
  });
});

describe("the places from which the fold lacks something", () => {
  const all = snapshot([message("m1", [text("a"), odd, result("c1", text("r"), odd, result("c2", odd))]), message("m2", [], { role: "robot", turnId: "t2" }), message("m3", [odd])], {
    turns: [{ turnId: "t", threadId: "h" }],
    memory: [{ scope: "zz", key: "k", value: 1 }, { scope: "thread", value: { deep: 1 } }],
    artifacts: [{ artifactId: "a1", turnId: "t", threadId: "h", parts: [odd, text("p")] }],
  });
  it("names each with the records it lies in, and never what it was", () => {
    const r = after(all);
    expect(r.omissions).toEqual([
      { path: ["messages", 0, "content", 1], type: "hologram", messageId: "m1", turnId: "t" },
      { path: ["messages", 0, "content", 2, "content", 1], type: "hologram", messageId: "m1", turnId: "t", toolCallId: "c1" },
      { path: ["messages", 0, "content", 2, "content", 2, "content", 0], type: "hologram", messageId: "m1", turnId: "t", toolCallId: "c1" }, // the outer call
      { path: ["messages", 1], messageId: "m2", turnId: "t2" },
      { path: ["messages", 2, "content", 0], type: "hologram", messageId: "m3", turnId: "t" },
      { path: ["memory", 0], scope: "zz", key: "k" },
      { path: ["artifacts", 0, "parts", 0], type: "hologram", artifactId: "a1" },
    ]);
    expect(JSON.stringify([r.omissions, r.result()])).not.toContain("zebra");
    expect(r.needsResync).toBe(false);
    expect(reduce(read([all]))).toMatchObject({ needsResync: false, omissions: r.omissions });
  });
  it("another snapshot drops what lay in the messages, and the rest only when it carries that list", () => {
    const seeded = (more: object): string[] => places(after(all, snapshot([], more)));
    expect(seeded({})).toEqual(["memory.0", "artifacts.0.parts.0"]);
    expect(seeded({ memory: [] })).toEqual(["artifacts.0.parts.0"]);
    expect(seeded({ artifacts: [] })).toEqual(["memory.0"]);
  });
  it.each<[string, Body, string[]]>([
    ["a removed message takes its own", { type: "message.remove", id: "m1" }, ["messages.1", "messages.2.content.0", "memory.0", "artifacts.0.parts.0"]],
    ["one that was missing itself can be removed, too", { type: "message.remove", id: "m2" }, ["messages.0.content.1", "messages.0.content.2.content.1", "messages.0.content.2.content.2.content.0", "messages.2.content.0", "memory.0", "artifacts.0.parts.0"]],
    ["all of a turn", { type: "message.remove", id: "*", turnId: "t" }, ["messages.1", "memory.0", "artifacts.0.parts.0"]],
    ["all of the turn of a missing one", { type: "message.remove", id: "*", turnId: "t2" }, ["messages.0.content.1", "messages.0.content.2.content.1", "messages.0.content.2.content.2.content.0", "messages.2.content.0", "memory.0", "artifacts.0.parts.0"]],
    ["an artifact that starts again", { type: "artifact.start", artifactId: "a1", turnId: "t", threadId: "h" }, ["messages.0.content.1", "messages.0.content.2.content.1", "messages.0.content.2.content.2.content.0", "messages.1", "messages.2.content.0", "memory.0"]],
  ])("%s", (_, body, left) => {
    expect(places(after(all, body))).toEqual(left);
  });
  it("a missing message that opens again is no longer missing", () => {
    expect(places(after(snapshot([message("m2", [], { role: "robot" }), message("m3", [])], { turns: [{ turnId: "t", threadId: "h" }] }), open("m2")))).toEqual([]);
  });
  it("a memory record is written again", () => {
    const seeded = { ...snapshot([], { memory: [{ scope: "thread", key: "k", value: 1, turnId: 7 }, { scope: "thread", value: 1, turnId: 7 }] }) };
    expect(places(after(seeded))).toEqual(["memory.0", "memory.1"]);
    expect(places(after(seeded, { type: "memory.write", scope: "thread", key: "k", value: 2 }))).toEqual(["memory.1"]);
    expect(places(after(seeded, { type: "memory.write", scope: "thread", value: 2 }))).toEqual(["memory.0"]);
    expect(places(after(seeded, { type: "memory.write", scope: "agent", value: 2 }))).toEqual(["memory.0", "memory.1"]);
  });
  const calls = [start, open("m"), call("c1", "m"), call("c2", "m")];
  it("what a snapshot lacked in a result, it still lacks after the call's next result", () => {
    const held = snapshot([message("m", [{ type: "tool-call", toolCallId: "c1", name: "n", input: {} }, { ...result("c1", odd), preliminary: true }])]);
    const lacks = ["messages.0.content.1.content.0"];
    expect(places(after(start, held))).toEqual(lacks);
    const more = done("c1", [text("r")], { messageId: "m", more: true });
    expect(places(after(start, held, more))).toEqual(lacks);
    expect(places(after(start, held, more, done("c1", [text("r")], { messageId: "m" })))).toEqual(lacks);
    // What the call's own earlier events lacked goes, beside it.
    expect(places(after(start, held, done("c1", [odd], { messageId: "m", more: true })))).toEqual([...lacks, "content.0"]);
    expect(places(after(start, held, done("c1", [odd], { messageId: "m", more: true }), done("c1", [text("r")], { messageId: "m" })))).toEqual(lacks);
    // Another call that has the id of an inner result clears nothing either.
    const inner = snapshot([message("m", [{ type: "tool-call", toolCallId: "c2", name: "n", input: {} }, { ...result("c1", result("c2", odd)), preliminary: true }])]);
    expect(places(after(start, inner, call("c2", "m"), done("c2", [text("r")], { messageId: "m", more: true }), done("c2", [text("s")], { messageId: "m" })))).toEqual(["messages.0.content.1.content.0.content.0"]);
  });
  it("a tool's result: the next one of a result that is kept open replaces it with its entries", () => {
    expect(after(...calls, done("c1", [text("r"), odd], { more: true })).omissions).toEqual([{ path: ["content", 1], type: "hologram", toolCallId: "c1", messageId: "m" }]);
    expect(places(after(...calls, done("c1", [odd], { more: true }), done("c1", [text("r")])))).toEqual([]);
    expect(places(after(...calls, done("c1", [odd], { more: true }), done("c1", [text("r"), odd])))).toEqual(["content.1"]);
    expect(places(after(...calls, done("c1", [odd], { more: true }), done("c2", [text("r")])))).toEqual(["content.0"]);
    expect(places(after(...calls, done("c1", [result("c1", odd)], { more: true }), { type: "message.remove", id: "m" }))).toEqual([]);
  });
  it("an event that was not folded changes nothing of it", () => {
    const final = [...calls, done("c1", [odd])];
    const twice = after(...final, done("c1", [odd, odd]));
    expect([twice.needsResync, places(twice)]).toEqual([true, ["content.0"]]);
    const parked = after(...final, { ...done("c2", [odd]), seq: 20 });
    expect([parked.needsResync, places(parked)]).toEqual([true, ["content.0"]]);
  });
  it("an event from another process comes with what was left out there", () => {
    const event = read([all])[0]!;
    const r = new Reducer();
    r.push(structuredClone(event), structuredClone([...omittedFrom(event)]));
    expect(r.omissions).toEqual(after(all).omissions);
    const without = new Reducer();
    without.push(structuredClone(event));
    expect(without.omissions).toEqual([]);
  });
  it("is a copy each time", () => {
    const r = after(all);
    (r.omissions[0]!.path as (string | number)[]).push("x");
    expect(r.omissions[0]!.path).toHaveLength(4);
  });
});
