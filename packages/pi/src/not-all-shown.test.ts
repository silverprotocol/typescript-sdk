import { describe, expect, it } from "vitest";
import { ASKED_AGAIN, reduce, type AgPausedAsk, NOT_ALL_SHOWN } from "@silverprotocol/core";
import { createPiInput, createPiNormalizer, PI_HOST_ASK, type PiParkedCall } from "./index.js";
import { hidesArguments } from "./not-all-shown.js";

type Obj = { [k: string]: unknown };
const nested = (levels: number): unknown => JSON.parse(`${'{"a":'.repeat(levels)}1${"}".repeat(levels)}`);
const deep = nested(1100) as Obj;
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const call = (args: unknown, id = "c1") => ({ type: "toolCall" as const, id, name: "pay", arguments: args as Obj });
const replyWith = (...content: Obj[]) => ({ role: "assistant", content, api: "a", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 1 });
const asks = (more: Obj = {}) => ({ type: PI_HOST_ASK, ask: { askId: "q", kind: "approval", toolCallId: "c1", ...more } });
const blocked = (id = "c1") => ({ type: "tool_execution_end", toolCallId: id, toolName: "pay", isError: true, result: { content: [{ type: "text", text: "wait" }], details: {}, terminate: true } });
const begins = (args: unknown, id = "c1") => ({ type: "tool_execution_start", toolCallId: id, toolName: "pay", args });
/** The live questions, and those of the paused turn. */
function run(...natives: unknown[]) {
  const n = createPiNormalizer({ invokeId: "i" });
  const out = [...natives.flatMap((e) => n.push(e)), ...n.flush()] as unknown as Obj[];
  const { result, needsResync } = reduce(out as never);
  expect(needsResync).toBe(false);
  const paused = result.turns.flatMap(({ outcome }) => (outcome?.type === "paused" ? outcome.asks : []));
  return { out, live: out.filter((e) => e["type"] === "hitl.ask").map((e) => e["message"]), paused: paused.map(({ message }) => message), asks: paused };
}
const whole = (args: unknown, ...asked: Obj[]) => {
  const m = replyWith(call(args));
  return run({ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: m }, { type: "message_end", message: m }, begins(args), ...asked, blocked(), { type: "turn_end", message: m, toolResults: [] }, { type: "agent_end", messages: [] });
};

describe("a question about a call that has arguments which can't be shown", () => {
  it("says so at the end of its message, live and on the paused turn", () => {
    expect(whole(deep, asks({ message: "Pay Bob?" }))).toMatchObject({ live: [`Pay Bob?\n${NOT_ALL_SHOWN}`], paused: [`Pay Bob?\n${NOT_ALL_SHOWN}`] });
    for (const message of [undefined, "", " "]) expect(whole(deep, asks({ message }))).toMatchObject({ live: [NOT_ALL_SHOWN], paused: [NOT_ALL_SHOWN] });
    expect(whole(deep, asks({ message: `Pay?\n${NOT_ALL_SHOWN}` })).live).toEqual([`Pay?\n${NOT_ALL_SHOWN}`]); // once
  });
  it("says nothing if all of it can be shown", () => {
    for (const args of [{}, { to: "Bob", n: [1, null, { x: false }] }, nested(900), undefined, "text", 5, ["text"]]) {
      expect(whole(args, asks({ message: "Pay Bob?" }))).toMatchObject({ live: ["Pay Bob?"], paused: ["Pay Bob?"] });
      expect(whole(args, asks()).live).toEqual([undefined]);
    }
  });
  it("is about its own call, not about another one", () => {
    const m = replyWith(call(deep), call({ to: "Bob" }, "c2"));
    const { live } = run({ type: "agent_start" }, { type: "turn_start" }, { type: "message_end", message: m }, begins(deep), asks({ message: "1" }), blocked(), begins({}, "c2"), asks({ askId: "r", toolCallId: "c2", message: "2" }), asks({ askId: "s", toolCallId: undefined, message: "3" }), blocked("c2"), { type: "turn_end", message: m, toolResults: [] }, { type: "agent_end", messages: [] });
    expect(live).toEqual([`1\n${NOT_ALL_SHOWN}`, "2", "3"]);
  });
  it("goes by the kind: after another answer than a yes the call doesn't run, unless the run waits", () => {
    for (const kind of ["text", "form", "choice", "url", "auth"]) {
      expect(whole(deep, asks({ kind, message: "?" })).live).toEqual(["?"]);
      expect(whole(deep, asks({ kind, message: "?", duringRun: true })).live).toEqual([`?\n${NOT_ALL_SHOWN}`]);
    }
  });
  it("if it came before its call, says so on the paused turn", () => {
    const m = replyWith(call(deep));
    const r = run({ type: "agent_start" }, { type: "turn_start" }, asks({ message: "Pay Bob?" }), { type: "message_end", message: m }, begins(deep), blocked(), { type: "turn_end", message: m, toolResults: [] }, { type: "agent_end", messages: [] });
    expect(r).toMatchObject({ live: ["Pay Bob?"], paused: [`Pay Bob?\n${NOT_ALL_SHOWN}`] });
  });
  it("also where the reply was hidden from the listener, and only the call's start tells of it", () => {
    expect(run({ type: "agent_start" }, { type: "turn_start" }, begins(deep), asks({ message: "Pay Bob?" })).live).toEqual([`Pay Bob?\n${NOT_ALL_SHOWN}`]);
  });
  it("and where the start was hidden, the reply tells of it", () => {
    expect(run({ type: "agent_start" }, { type: "turn_start" }, { type: "message_end", message: replyWith(call(deep)) }, asks({ message: "Pay Bob?" })).live).toEqual([`Pay Bob?\n${NOT_ALL_SHOWN}`]);
  });
  it("keeps the block's text as its reason, but not the same words twice", () => {
    expect(whole(deep, asks({ message: "Pay Bob?" })).asks[0]!.reason).toBe("wait");
    expect(whole(deep, asks({ message: "wait" })).asks[0]).not.toHaveProperty("reason");
  });
});

describe("the same in the converter", () => {
  const input = createPiInput({ editFits: () => true });
  const parked = (args: unknown, message?: string): PiParkedCall => ({ ask: { askId: "q", kind: "approval", toolCallId: "c1", ...(message !== undefined ? { message } : {}) } as AgPausedAsk, toolCall: call(args), assistantMessage: replyWith(call(args)) });
  const shown = (...pause: PiParkedCall[]) => input.openAsks(pause).map(({ ask }) => ask.message);
  const afterYes = (p: PiParkedCall, more: Obj = {}) => input.answers([p], [{ answers: [{ askId: p.ask.askId, status: "resolved", ...more }] }], { started: [] }).native.pause;
  const again = (pause: readonly PiParkedCall[]) => {
    const { native, report } = input.askAgain(pause, [input.openAsks(pause)[0]!.key]);
    expect(report[0]!.ask).toEqual(native[0]!.ask);
    expect(run(...report).live).toEqual([native[0]!.ask.message]);
    expect(shown(...native)).toEqual([native[0]!.ask.message]);
    return native;
  };

  it("`openAsks()` and what `check()` misses say it, also of a pause that was saved without it", () => {
    for (const message of ["Pay Bob?", `Pay Bob?\n${NOT_ALL_SHOWN}`]) expect(shown(parked(deep, message))).toEqual([`Pay Bob?\n${NOT_ALL_SHOWN}`]);
    expect(shown(parked(deep))).toEqual([NOT_ALL_SHOWN]);
    expect(shown(parked({ to: "Bob" }, "Pay Bob?"))).toEqual(["Pay Bob?"]);
    expect(input.check([parked(deep)], [], { started: [] }).missing[0]!.ask.message).toBe(NOT_ALL_SHOWN);
    expect(input.answers([parked(deep)], [{ answers: [{ askId: "q", status: "resolved" }] }], { started: [] }).native.calls[0]!.toolCall.arguments).toEqual(deep); // a yes still runs all of it
  });
  it("a question that is asked again says it at its end, each time, and still names the tool", () => {
    expect(again(afterYes(parked(deep, `Pay Bob?\n${NOT_ALL_SHOWN}`)))[0]!.ask.message).toBe(`${ASKED_AGAIN} Pay Bob?\n${NOT_ALL_SHOWN}`);
    const bare = again(afterYes(parked(deep, NOT_ALL_SHOWN)));
    expect(bare[0]!.ask.message).toBe(`${ASKED_AGAIN} Do you want pay to run now?\n${NOT_ALL_SHOWN}`);
    expect(again(afterYes(bare[0]!))[0]!.ask.message).toBe(bare[0]!.ask.message);
    expect(again(bare)[0]!.ask).toEqual(bare[0]!.ask); // the same question, shown once more
  });
  it("goes by what would run: not if the person changed it to something that can be shown", () => {
    expect(again(afterYes(parked(deep, `Pay Bob?\n${NOT_ALL_SHOWN}`), { reply: { to: "Eve" } }))[0]!.ask.message).toBe(`${ASKED_AGAIN} Run pay with {"to":"Eve"}?`);
  });
});

it("what counts as hidden", () => {
  for (const args of [deep, { list: [deep] }]) expect(hidesArguments(args)).toBe(true);
  for (const args of [undefined, null, "text", "", 5, 0, true, false, [], ["text", 5], {}, { a: undefined, b: null, c: [], d: "" }, nested(900)]) expect(hidesArguments(args)).toBe(false);
});
