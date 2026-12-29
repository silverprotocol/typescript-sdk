import { describe, expect, it } from "vitest";
import { type AgEvent, AgEvent as Schema } from "./agjson.js";
import { HOST_INPUT_REPORT } from "./host-names.js";
import { readHostReport } from "./host-report.js";
import { StreamAssembler } from "./stream-assembler.js";

const DONE = { outcome: { type: "success" as const }, finishReason: "stop" as const };
const report = (...inputs: unknown[]): object => ({ type: HOST_INPUT_REPORT, inputs });
const entry = { inputId: "i", reportNumber: 3, turnIds: ["t"], running: [{ id: "w", toolCallId: "c" }], asks: [{ askId: "q" }], read: true };

/** An assembler as a package has it: `question` is a turn that belongs to a question alone. */
const make = () => {
  const a = new StreamAssembler();
  let question: string | undefined;
  return {
    a,
    ask: (turnId: string) => {
      question = turnId;
      a.openTurn(turnId, "h");
    },
    feed: (native: unknown, ended = false): AgEvent[] => {
      a.drain();
      const closeQuestion = (): void => {
        if (question === undefined) return;
        a.closeTurnDone(question, { outcome: { type: "paused", asks: [] }, finishReason: "paused" });
        question = undefined;
      };
      expect(a.inputReport(native, { vendor: "v", threadId: "h", closeQuestion, ended })).toBe(true);
      return a.drain();
    },
  };
};
const sign = (reason: string): object => ({ type: "ext.v.unparsed", unit: "event", reason, name: HOST_INPUT_REPORT });
const said = (events: AgEvent[]): object[] => events.map(({ seq: _, ...rest }) => rest);

describe("a server's report on the inputs of a thread", () => {
  it("goes out after a run's turn, as it was given, at the next number and without a turn", () => {
    const { a, feed } = make();
    a.openTurn("t", "h");
    a.closeTurnDone("t", DONE);
    const [first] = feed(report(entry, { inputId: "j", reportNumber: 0 }));
    expect(first).toEqual({ type: "input.update", threadId: "h", inputs: [entry, { inputId: "j", reportNumber: 0 }], seq: 2 });
    expect(Schema.safeParse(first).success).toBe(true);
    // In the order in which they come, whatever their number; and an empty list is one, too.
    expect(said(feed(report({ inputId: "i", reportNumber: 1 })))).toEqual([{ type: "input.update", threadId: "h", inputs: [{ inputId: "i", reportNumber: 1 }] }]);
    expect(said(feed(report()))).toEqual([{ type: "input.update", threadId: "h", inputs: [] }]);
    a.openTurn("u", "h");
    a.closeTurnDone("u", DONE);
    expect(a.drain().map((e) => e.seq)).toEqual([5, 6]);
  });
  it("is refused before a first turn has ended and while one is open, and comes at no later time", () => {
    const { a, feed } = make();
    expect(said(feed(report(entry)))).toEqual([sign("unplaced")]);
    a.openTurn("t", "h");
    expect(said(feed(report(entry)))).toEqual([sign("unplaced")]);
    a.closeTurnDone("t", DONE);
    a.openTurn("u", "h");
    expect(said(feed(report(entry)))).toEqual([sign("unplaced")]);
    a.closeTurnError("u", { message: "x" });
    expect([...a.drain(), ...a.flush()].some((e) => e.type === "input.update")).toBe(false);
  });
  it("a question's own turn is closed first, and a run's turn never", () => {
    const { a, ask, feed } = make();
    a.openTurn("t", "h");
    a.closeTurnDone("t", DONE);
    ask("q");
    expect(feed(report(entry)).map((e) => e.type)).toEqual(["turn.done", "input.update"]);
    // Also where no run had a turn before it.
    const alone = make();
    alone.ask("q");
    expect(alone.feed(report(entry)).map((e) => e.type)).toEqual(["turn.done", "input.update"]);
  });
  it("one that can't be used closes no question", () => {
    const { ask, feed } = make();
    ask("q");
    expect(said(feed(report({ inputId: 1 })))).toEqual([sign("malformed")]);
  });
  it("a helper's turn can be open, but nothing goes between its end and its subagent.done", () => {
    const { a, ask, feed } = make();
    a.openTurn("t", "h");
    a.emit({ type: "subagent.start", turnId: "n", parentTurnId: "t" });
    a.closeTurnDone("t", DONE);
    expect(said(feed(report(entry)))).toEqual([{ type: "input.update", threadId: "h", inputs: [entry] }]);
    a.closeTurnDone("n", DONE);
    expect(said(feed(report(entry)))).toEqual([sign("unplaced")]);
    // A refused report closes no question either.
    ask("q");
    expect(said(feed(report(entry)))).toEqual([sign("unplaced")]);
    a.emit({ type: "subagent.done", turnId: "n", parentTurnId: "t" });
    expect(feed(report(entry)).map((e) => e.type)).toEqual(["turn.done", "input.update"]);
  });
  it("a helper's end alone is no place", () => {
    const { a, feed } = make();
    a.emit({ type: "subagent.start", turnId: "n", parentTurnId: "t" });
    a.closeTurnDone("n", DONE);
    a.emit({ type: "subagent.done", turnId: "n", parentTurnId: "t" });
    expect(said(feed(report(entry)))).toEqual([sign("unplaced")]);
  });
  it.each<[string, unknown]>([
    ["no list", { type: HOST_INPUT_REPORT, inputs: { secret: 1 } }],
    ["nothing", { type: HOST_INPUT_REPORT }],
    ["an entry that doesn't fit", report(entry, { inputId: "secret", reportNumber: -1 })],
    ["work without an id", report({ ...entry, running: [{ secret: "x" }] })],
    ["one that throws when it is read", { type: HOST_INPUT_REPORT, get inputs(): never { throw new Error("secret"); } }],
  ])("%s leaves one notice, and nothing of it", (_, native) => {
    const { a, feed } = make();
    a.openTurn("t", "h");
    a.closeTurnDone("t", DONE);
    expect(said(feed(native))).toEqual([sign("malformed")]);
  });
  it("a member that nobody knows is left out at any depth, with one notice for all of them", () => {
    const { a, feed } = make();
    a.openTurn("t", "h");
    a.closeTurnDone("t", DONE);
    const more = Object.fromEntries(Array.from({ length: 1_000 }, (_, i) => [`later${i}`, "secret"]));
    const out = said(feed(report({ ...entry, running: [{ ...entry.running[0], state: "secret" }] }, { ...entry, ...more })));
    expect(out).toEqual([{ type: "input.update", threadId: "h", inputs: [entry, entry] }, { type: "ext.v.unparsed", unit: "member", reason: "unknown", name: "state" }]);
    // A name that could be anything goes unsaid.
    expect(said(feed(report({ ...entry, "a secret name": 1 })))[1]).toEqual({ type: "ext.v.unparsed", unit: "member", reason: "unknown" });
  });
  it("leaves nothing after the stream was ended early, and can be taken back", () => {
    const { a, feed } = make();
    a.openTurn("t", "h");
    const before = a.checkpoint();
    a.closeTurnDone("t", DONE);
    expect(feed(report(entry), true)).toEqual([]);
    a.rollback(before);
    expect(said(feed(report(entry)))).toEqual([sign("unplaced")]);
  });
  it("a helper's end that was taken back is owed no longer", () => {
    const { a, feed } = make();
    a.openTurn("t", "h");
    a.closeTurnDone("t", DONE);
    a.emit({ type: "subagent.start", turnId: "n", parentTurnId: "t" });
    const before = a.checkpoint();
    a.closeTurnDone("n", DONE);
    a.rollback(before);
    expect(feed(report(entry)).map((e) => e.type)).toEqual(["input.update"]);
  });
  it("any other native is none of its business", () => {
    const thrower = { get type(): never { throw new Error("x"); } };
    for (const native of [null, 1, "x", {}, { type: "__host_ask__" }, thrower]) expect(new StreamAssembler().inputReport(native, { vendor: "v", threadId: "h", closeQuestion: () => expect.unreachable() })).toBe(false);
    expect(readHostReport({ type: HOST_INPUT_REPORT, inputs: [] })).toBeUndefined();
  });
});
