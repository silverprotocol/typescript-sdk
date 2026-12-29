/** The links that a reader needs to show who started what: a nested turn's call, and a call's approval request. */
import { describe, expect, it } from "vitest";
import { AgBlock, AgEvent, AgReduceResult, AgTurnRecord } from "./agjson.js";
import { ingestAgEvents } from "./ingest.js";
import { reduce, Reducer } from "./reduce.js";
import { StreamAssembler } from "./stream-assembler.js";

const LINKS = { toolCallId: "call-1", agentId: "agent-1", agentName: "Researcher" };
const root = { type: "turn.start", turnId: "t1", threadId: "th" };
const nested = (more: object = {}): object => ({ type: "subagent.start", turnId: "n", parentTurnId: "t1", ...more });
const fold = (events: readonly object[]) => {
  const r = new Reducer();
  events.forEach((ev, seq) => r.push({ ...ev, seq } as AgEvent));
  expect(r.needsResync).toBe(false);
  // What the schema gives back, so an undeclared member can't pass.
  return AgReduceResult.parse(r.result());
};
const turn = (events: readonly object[]) => fold(events).turns.find((t) => t.turnId === "n");

describe("a nested turn's links", () => {
  it("are members of the event and of the record: the parse gives them back", () => {
    expect(AgEvent.parse({ ...nested(LINKS), seq: 1 })).toMatchObject(LINKS);
    expect(AgTurnRecord.parse({ turnId: "n", threadId: "th", ...LINKS })).toMatchObject(LINKS);
  });
  it("land on a new record, and none is made up", () => {
    expect(turn([root, nested(LINKS)])).toEqual({ turnId: "n", parentTurnId: "t1", threadId: "th", ...LINKS });
    expect(turn([root, nested()])).toEqual({ turnId: "n", parentTurnId: "t1", threadId: "th" });
  });
  it("a later start adds only what the record has not, and a difference asks for nothing", () => {
    expect(turn([root, nested({ toolCallId: "call-1" }), nested({ ...LINKS, toolCallId: "other", parentTurnId: "t9" }), nested({ agentName: "Other" })])).toEqual({ turnId: "n", parentTurnId: "t1", threadId: "th", ...LINKS });
  });
  it("wait with a record whose thread is not known yet", () => {
    const unknown = { parentTurnId: "never-opened" };
    expect(turn([nested({ ...unknown, toolCallId: "call-1" }), nested({ ...LINKS, ...unknown, toolCallId: "other" }), root])).toEqual({ turnId: "n", parentTurnId: "never-opened", threadId: "th", ...LINKS });
  });
  it("land on a record that another event had held", () => {
    expect(turn([{ type: "turn.done", turnId: "n", outcome: { type: "success" } }, root, nested(LINKS)])).toMatchObject(LINKS);
  });
  it("a call that the fold doesn't hold is no error", () => {
    expect(turn([root, nested({ toolCallId: "nobody" })])).toMatchObject({ toolCallId: "nobody" });
  });
  it("the assembler emits them, and nothing where there is none", () => {
    const asm = new StreamAssembler();
    asm.openTurn("t1", "th");
    asm.subagentStart("n", "t1", LINKS);
    asm.subagentDone("n", "t1");
    asm.subagentStart("m", "t1");
    expect(asm.drain().filter((ev) => ev.type === "subagent.start")).toEqual([
      { type: "subagent.start", seq: 1, turnId: "n", parentTurnId: "t1", ...LINKS },
      { type: "subagent.start", seq: 3, turnId: "m", parentTurnId: "t1" },
    ]);
  });
  it("a member that this version doesn't know passes the ingest and stays out of the fold", () => {
    const events = ingestAgEvents([{ ...root, seq: 0 }, { ...nested({ ...LINKS, later: 1 }), seq: 1 }] as never);
    expect(events[1]).toMatchObject({ ...LINKS, later: 1 });
    expect(turn(events)).toEqual({ turnId: "n", parentTurnId: "t1", threadId: "th", ...LINKS });
  });
});

describe("a call's approval request", () => {
  const message = { type: "message.start", id: "m", turnId: "t1", threadId: "th", role: "assistant" };
  const call = (toolCallId: string, more: object = {}): object => ({ type: "tool.start", toolCallId, name: "search", ...more });
  const blocks = (events: readonly object[]) => fold([root, message, ...events, { type: "message.end", id: "m" }]).messages[0]!.content;

  it("is a member of the event and of the block: the parse gives it back", () => {
    expect(AgEvent.parse({ ...call("c", { approvalCallId: "ask" }), seq: 1 })).toMatchObject({ approvalCallId: "ask" });
    expect(AgBlock.parse({ type: "tool-call", toolCallId: "c", name: "search", input: {}, approvalCallId: "ask" })).toMatchObject({ approvalCallId: "ask" });
  });
  it("the released call names its request, and the two stay two calls", () => {
    expect(blocks([call("ask"), call("c", { approvalCallId: "ask" })])).toEqual([
      { type: "tool-call", toolCallId: "ask", name: "search", input: {} },
      { type: "tool-call", toolCallId: "c", name: "search", input: {}, approvalCallId: "ask" },
    ]);
  });
  it("a request that the fold doesn't hold is no error", () => {
    expect(blocks([call("c", { approvalCallId: "nobody" })])).toEqual([{ type: "tool-call", toolCallId: "c", name: "search", input: {}, approvalCallId: "nobody" }]);
  });
});

describe("a pause names the calls that are left to the caller", () => {
  it("the record keeps them, also beside a question, and a later turn's result changes nothing there", () => {
    const paused = { type: "paused" as const, asks: [{ askId: "a", kind: "approval" as const, toolCallId: "c2" }], openCalls: [{ toolCallId: "c1" }] };
    const first: AgEvent[] = [
      { type: "turn.start", seq: 0, turnId: "t1", threadId: "h" },
      { type: "message.start", seq: 1, id: "m1", turnId: "t1", threadId: "h", role: "assistant" },
      { type: "tool.start", seq: 2, toolCallId: "c1", name: "ask_browser" },
      { type: "message.end", seq: 3, id: "m1" },
      { type: "turn.done", seq: 4, turnId: "t1", outcome: paused, finishReason: "paused" },
    ];
    const second: AgEvent[] = [
      { type: "turn.start", seq: 0, turnId: "t2", threadId: "h" },
      { type: "tool.done", seq: 1, turnId: "t2", toolCallId: "c1", messageId: "c1:result", outcome: "ok", content: [{ type: "text", text: "done" }] },
      { type: "turn.done", seq: 2, turnId: "t2", outcome: { type: "success" }, finishReason: "stop" },
    ];
    for (const e of [...first, ...second]) expect(AgEvent.parse(e)).toEqual(e);
    const { result, needsResync } = reduce([...first, ...second]);
    expect(needsResync).toBe(false);
    expect(result.turns.map(({ outcome }) => outcome)).toEqual([paused, { type: "success" }]);
    expect(result.messages.flatMap(({ turnId, content }) => content.map((b) => `${turnId} ${b.type}`))).toEqual(["t1 tool-call", "t2 tool-result"]);
  });
});

describe("the arguments that a call ran with", () => {
  const start: AgEvent[] = [
    { type: "turn.start", seq: 0, turnId: "t1", threadId: "h" },
    { type: "message.start", seq: 1, id: "m1", turnId: "t1", threadId: "h", role: "assistant" },
    { type: "tool.start", seq: 2, toolCallId: "c1", name: "pay" },
    { type: "tool.args.assembled", seq: 3, toolCallId: "c1", input: { amount: 100 } },
  ];
  const blocks = (more: AgEvent[]) => reduce([...start, ...more]).result.messages.flatMap(({ content }) => content);
  it.each([[{ amount: 5 }], [null], [""], [false]])("%j stands on the result, and the call keeps what the model sent", (executedInput) => {
    const done = { type: "tool.done" as const, seq: 4, toolCallId: "c1", outcome: "ok" as const, content: [], executedInput };
    expect(AgEvent.parse(done)).toEqual(done);
    expect(blocks([done])).toMatchObject([{ type: "tool-call", input: { amount: 100 } }, { type: "tool-result", executedInput }]);
  });
  it("without them the result has no such member, and a last event that doesn't repeat them keeps them", () => {
    expect(blocks([{ type: "tool.done", seq: 4, toolCallId: "c1", outcome: "ok", content: [] }])[1]).not.toHaveProperty("executedInput");
    const [, result] = blocks([
      { type: "tool.done", seq: 4, toolCallId: "c1", outcome: "ok", content: [], executedInput: { amount: 5 }, more: true },
      { type: "tool.done", seq: 5, toolCallId: "c1", outcome: "ok", content: [{ type: "text", text: "paid" }] },
    ]);
    expect(result).toEqual({ type: "tool-result", toolCallId: "c1", outcome: "ok", content: [{ type: "text", text: "paid" }], executedInput: { amount: 5 } });
  });
});

describe("a question that the run waits for while it goes on", () => {
  it.each([true, false])("says so on the event and in the record: %s", (duringRun) => {
    const ask = { askId: "a", kind: "approval" as const, toolCallId: "c1", duringRun };
    const event = { type: "hitl.ask" as const, seq: 0, ...ask };
    expect(AgEvent.parse(event)).toEqual(event);
    const paused: AgEvent[] = [{ type: "turn.start", seq: 0, turnId: "t1", threadId: "h" }, { ...event, seq: 1 }, { type: "turn.done", seq: 2, turnId: "t1", outcome: { type: "paused", asks: [ask] }, finishReason: "paused" }];
    expect(reduce(paused).result.turns[0]?.asks).toEqual([ask]);
  });
});

describe("whether a run has read a message that came into it", () => {
  it.each([true, false])("stands in the record of that input as the newest report says: %s", (read) => {
    const report = (reportNumber: number, more: object): AgEvent => ({ type: "input.update", seq: reportNumber, threadId: "h", inputs: [{ inputId: "i", reportNumber, turnIds: [], ...more }] });
    const events = [report(0, {}), report(1, { read })];
    for (const e of events) expect(AgEvent.parse(e)).toEqual(e);
    expect(reduce(events).result.inputs).toEqual([{ inputId: "i", reportNumber: 1, turnIds: [], read, threadId: "h" }]);
    expect(reduce(events.slice(0, 1)).result.inputs?.[0]).not.toHaveProperty("read");
  });
});
