import { describe, expect, it } from "vitest";
import { AgEvent, type AgUsage, type JsonValue } from "./agjson.js";
import { fitsSchema } from "./emit-check.js";
import { ingestAgEvents } from "./ingest.js";
import { Reducer } from "./reduce.js";
import { StreamAssembler } from "./stream-assembler.js";

/** A value of the wrong type, as an untyped framework can report one. */
const wrong = <T>(v: unknown): T => v as T;
const badUsage = wrong<AgUsage>({ inputTokens: Number.NaN, outputTokens: 2 });

function opened(): StreamAssembler {
  const a = new StreamAssembler();
  a.openTurn("t", "th");
  a.openMessage({ id: "m", role: "assistant", turnId: "t", threadId: "th" });
  a.textStart("x", "m");
  a.textDelta("x", "m", "hello");
  a.textEnd("x", "m");
  return a;
}
/** What a client makes of the events, read from JSON. */
function client(events: readonly object[]) {
  const wire = JSON.parse(JSON.stringify(events)) as JsonValue[];
  const read = ingestAgEvents(wire);
  const r = new Reducer();
  for (const e of read) r.push(e);
  return { ignored: read.filter((e) => e.type === "ext.agjson.ignored").length, seqs: read.map((e) => e.seq), needsResync: r.needsResync, turn: r.result().turns[0], text: JSON.stringify(r.result().messages) };
}
const REPORT = { type: "error", message: "normalizer error", code: "InvalidEvent" };

describe("StreamAssembler sends only events that fit the schema", () => {
  it("a usage counter that doesn't fit is left out alone, and the turn still closes", () => {
    const a = opened();
    a.closeMessage("m", badUsage);
    a.closeTurnDone("t", { outcome: { type: "success" }, finishReason: "stop", usage: wrong<AgUsage>("none") });
    const events = [...a.drain(), ...a.flush()];
    expect(events.slice(-2)).toEqual([
      { type: "message.end", seq: 5, id: "m", usage: { outputTokens: 2 } },
      { type: "turn.done", seq: 6, turnId: "t", outcome: { type: "success" }, finishReason: "stop" },
    ]);
    const c = client(events);
    expect(c).toMatchObject({ ignored: 0, needsResync: false, turn: { outcome: { type: "success" } } });
    expect(c.text).toContain("hello");
  });

  it("only the extra that doesn't fit is left out", () => {
    const a = opened();
    a.toolStart({ toolCallId: "c", name: "f", messageId: "m", title: "T", itemId: wrong<string>(1) });
    expect(a.drain().slice(-2)).toEqual([
      { ...REPORT, seq: 5, turnId: "t" },
      { type: "tool.start", seq: 6, turnId: "t", toolCallId: "c", name: "f", messageId: "m", title: "T" },
    ]);
  });

  it("an event that doesn't fit without its extras is replaced in its place, and what follows still comes", () => {
    const a = opened();
    a.toolStart({ toolCallId: "c", name: wrong<string>(null), messageId: "m" });
    a.contentBlock("m", { type: "text", text: "after" });
    const events = [...a.drain(), ...a.flush()];
    expect(events[5]).toEqual({ ...REPORT, seq: 5, turnId: "t" });
    const c = client(events);
    expect(c.seqs).toEqual(c.seqs.map((_, i) => i));
    expect(c).toMatchObject({ ignored: 0, needsResync: false });
    expect(c.text).toContain("after");
  });

  it("a turn keeps the end it had when only a detail of its close doesn't fit", () => {
    const end = (close: (a: StreamAssembler) => void) => {
      const a = opened();
      a.closeMessage("m");
      close(a);
      return [...a.drain(), ...a.flush()].slice(6);
    };
    expect(end((a) => a.closeTurnDone("t", { outcome: { type: "success" }, finishReason: wrong("future") }))).toEqual([
      { ...REPORT, seq: 6, turnId: "t" },
      { type: "turn.done", seq: 7, turnId: "t", outcome: { type: "success" }, finishReason: "unknown", finishReasonRaw: "future" },
    ]);
    expect(end((a) => a.closeTurnError("t", { message: wrong<string>(null), code: wrong<string>(null), retriable: true }))).toEqual([
      { ...REPORT, seq: 6, turnId: "t" },
      { type: "turn.error", seq: 7, turnId: "t", message: "The run ended with an error", retriable: true },
    ]);
    expect(end((a) => a.emit({ type: "turn.abort", turnId: "t", reason: wrong<string>(1) }))).toEqual([
      { ...REPORT, seq: 6, turnId: "t" },
      { type: "turn.abort", seq: 7, turnId: "t" },
    ]);
  });

  it("the report stands before a nested turn's close, so its subagent.done follows at once", () => {
    const a = opened();
    a.subagentStart("n", "t");
    a.emit({ type: "turn.done", turnId: "n", outcome: { type: "success" }, finishReason: "stop", _meta: wrong<{ [k: string]: JsonValue }>(1) });
    a.subagentDone("n", "t");
    expect(a.drain().slice(-3).map((e) => [e.type, e.seq])).toEqual([["error", 6], ["turn.done", 7], ["subagent.done", 8]]);
  });

  it("a turn whose outcome can't be read is closed by flush(), as cut off", () => {
    const a = opened();
    a.closeMessage("m");
    a.closeTurnDone("t", { outcome: wrong({ type: "future" }), finishReason: "stop" });
    const events = [...a.drain(), ...a.flush()];
    expect(events.slice(-2)).toEqual([
      { ...REPORT, seq: 6, turnId: "t" },
      { type: "turn.abort", seq: 7, turnId: "t", reason: "stream-truncated" },
    ]);
    expect(client(events)).toMatchObject({ ignored: 0, turn: { outcome: { type: "aborted" } } });
  });

  describe("what goes on with something that was never sent is not sent either, and the client isn't stopped", () => {
    const rest = (a: StreamAssembler) => {
      a.closeTurnDone("t", { outcome: { type: "success" }, finishReason: "stop" });
      return [...a.drain(), ...a.flush()];
    };
    const goesOn = (events: AgEvent[], types: string[]) => {
      expect(events.map((e) => e.type)).toEqual(types);
      expect(events.map((e) => e.seq)).toEqual(types.map((_, i) => i));
      expect(client(events)).toMatchObject({ ignored: 0, needsResync: false, turn: { outcome: { type: "success" } } });
    };

    it.each([["an id of the wrong type", { id: wrong<string>(7) }], ["no id", { id: wrong<string>(undefined) }], ["another member of the wrong type", { id: "m", role: wrong<"assistant">(7) }]])("a message with %s", (_, bad) => {
      const a = new StreamAssembler();
      a.openTurn("t", "th");
      a.openMessage({ role: "assistant", turnId: "t", threadId: "th", ...bad });
      a.textStart("x", bad.id);
      a.textDelta("x", bad.id, "hello");
      a.textEnd("x", bad.id);
      a.toolStart({ toolCallId: "c", name: "f", messageId: bad.id });
      a.toolDone({ toolCallId: "c", outcome: "ok", content: [] });
      a.closeMessage(bad.id);
      goesOn(rest(a), ["turn.start", "error", "turn.done"]);
    });

    it("a tool call", () => {
      const a = opened();
      a.toolStart({ toolCallId: "c", name: wrong<string>(null), messageId: "m" });
      a.toolArgsDelta("c", "{}");
      a.toolArgsAssembled("c", {});
      a.toolDone({ toolCallId: "c", outcome: "ok", content: [] });
      a.toolStart({ toolCallId: "d", name: "g", messageId: "m" });
      a.toolDone({ toolCallId: "d", outcome: "ok", content: [] });
      a.closeMessage("m");
      goesOn(rest(a), ["turn.start", "message.start", "text.start", "text.delta", "text.end", "error", "tool.start", "tool.done", "message.end", "turn.done"]);
    });

    it("a text block", () => {
      const a = opened();
      a.textStart("y", "m", { phase: wrong<string>(1) });
      a.textDelta("y", "m", "lost");
      a.textEnd("y", "m");
      a.closeMessage("m");
      goesOn(rest(a), ["turn.start", "message.start", "text.start", "text.delta", "text.end", "error", "message.end", "turn.done"]);
    });

    it("an id that opens again as it should is sent again", () => {
      const a = opened();
      a.toolStart({ toolCallId: "c", name: wrong<string>(null), messageId: "m" });
      a.toolStart({ toolCallId: "c", name: "f", messageId: "m" });
      a.toolDone({ toolCallId: "c", outcome: "ok", content: [] });
      a.closeMessage("m");
      goesOn(rest(a), ["turn.start", "message.start", "text.start", "text.delta", "text.end", "error", "tool.start", "tool.done", "message.end", "turn.done"]);
    });
  });

  it("an ext event is held to it too, and nothing of an event that didn't fit is in the report", () => {
    const a = new StreamAssembler();
    a.emitExt("", "x", { secret: "S" }); // "ext..x" is no ext type
    a.emit({ type: "text.delta", id: "x", messageId: "m", delta: wrong<string>({ secret: "S" }) });
    expect(a.drain()).toEqual([{ ...REPORT, seq: 0 }, { ...REPORT, seq: 1 }]);
  });

  it("an object that isn't plain JSON is judged by its JSON form, and rides as it is", () => {
    const at = new Date(0);
    const a = new StreamAssembler();
    a.emitExt("test", "x", wrong<JsonValue>({ at, none: undefined }));
    expect(a.drain()).toEqual([{ type: "ext.test.x", seq: 0, at, none: undefined }]);
  });
});

describe("the check on an event with open JSON left out answers as the whole schema does", () => {
  const big = { rows: [{ a: 1 }, null, "x"] };
  const values: unknown[] = [undefined, null, 1, "x", true, [], {}, big, [big], Number.NaN];
  const events: Array<[string, (v: unknown) => object]> = [
    ["tool.done structuredContent", (v) => ({ type: "tool.done", seq: 0, toolCallId: "c", outcome: "ok", structuredContent: v })],
    ["tool.done uiData", (v) => ({ type: "tool.done", seq: 0, toolCallId: "c", uiData: v })],
    ["tool.done sideData", (v) => ({ type: "tool.done", seq: 0, toolCallId: "c", sideData: v })],
    ["tool.done content", (v) => ({ type: "tool.done", seq: 0, toolCallId: "c", content: v })],
    ["tool.done content block", (v) => ({ type: "tool.done", seq: 0, toolCallId: "c", content: [v] })],
    ["tool.done data block", (v) => ({ type: "tool.done", seq: 0, toolCallId: "c", content: [{ type: "data", name: "n", data: v }] })],
    ["tool.done data block name", (v) => ({ type: "tool.done", seq: 0, toolCallId: "c", content: [{ type: "data", name: v, data: big }] })],
    ["tool.args.assembled input", (v) => ({ type: "tool.args.assembled", seq: 0, toolCallId: "c", input: v })],
    ["state.delta patch", (v) => ({ type: "state.delta", seq: 0, patch: v })],
    ["state.snapshot snapshot", (v) => ({ type: "state.snapshot", seq: 0, snapshot: v })],
    ["content.block block", (v) => ({ type: "content.block", seq: 0, block: v })],
    ["content.block raw", (v) => ({ type: "content.block", seq: 0, block: { type: "provider-raw", vendor: "v", raw: v } })],
    ["content.block vendor", (v) => ({ type: "content.block", seq: 0, block: { type: "provider-raw", vendor: v, raw: big } })],
    ["ext member", (v) => ({ type: "ext.a.b", seq: 0, native: v })],
    ["ext id", (v) => ({ type: "ext.a.b", seq: 0, turnId: v })],
    ["ext _meta", (v) => ({ type: "ext.a.b", seq: 0, _meta: v })],
    ["ext seq", (v) => ({ type: "ext.a.b", seq: v })],
    ["memory.write value", (v) => ({ type: "memory.write", seq: 0, scope: "thread", key: "k", value: v })],
  ];
  for (const [name, make] of events) {
    it(name, () => {
      for (const v of values) {
        const sent = JSON.parse(JSON.stringify(make(v))) as unknown;
        expect(fitsSchema(make(v)), JSON.stringify(sent)).toBe(AgEvent.safeParse(sent).success);
      }
    });
  }
});
