// A person says yes to a call whose card doesn't show all that the tool gets: the question has to say so.
import { AgEvent, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createVercelNormalizer } from "./index.js";

type Ev = { type: string; [k: string]: unknown };
const SAID = "Not all details of this call can be shown. If you say yes, it runs with those too.";
const nested = (levels: number): unknown => {
  let v: unknown = "deep down";
  for (let i = 0; i < levels; i++) v = { in: v };
  return v;
};
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const run = (given: unknown, more: object = {}, ofCall: object = {}): Ev[] => {
  const call = { type: "tool-call", toolCallId: "c", toolName: "pay", input: given, ...ofCall };
  const n = createVercelNormalizer();
  const out = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    call,
    { type: "tool-approval-request", approvalId: "a", toolCall: call, ...more },
    { type: "finish-step", finishReason: "tool-calls", usage, response: {} },
    { type: "finish", finishReason: "tool-calls", totalUsage: usage },
  ].flatMap((p) => n.push(p));
  out.push(...n.flush());
  for (const e of out) expect(AgEvent.safeParse(e).success).toBe(true);
  return out as unknown as Ev[];
};
/** The question, live and on the paused turn. */
const asked = (out: Ev[]) => {
  const { type: _type, seq: _seq, turnId: _turnId, ...live } = out.find((e) => e.type === "hitl.ask")!;
  expect((out.find((e) => e.type === "turn.done")!["outcome"] as { asks: unknown }).asks).toEqual([live]);
  return live;
};

describe("arguments that the card doesn't show whole", () => {
  it("nested too deep: the question says so, live and on the paused turn, and a client's reader takes all of it", () => {
    const out = run(nested(1_200), { reason: "over the limit" });
    expect(asked(out)).toEqual({ askId: "a", kind: "approval", toolCallId: "c", message: SAID, reason: "over the limit" });
    const reader = new Reducer();
    for (const e of out) reader.push(e as unknown as AgEvent);
    expect(reader.needsResync).toBe(false);
  });
  it.each<[string, unknown]>([
    ["ordinary ones", { to: "Ann", amount: 5, list: [1, { a: null }], signature: "s" }],
    ["none", {}],
    ["900 levels", nested(900)],
    ["a text that looks like a mark", { a: "[MaxDepth]" }],
  ])("%s: the question says nothing", (_, given) => {
    const out = run(given);
    expect(asked(out)).toEqual({ askId: "a", kind: "approval", toolCallId: "c" });
    expect(out.find((e) => e.type === "tool.args.assembled")!["input"]).toEqual(given);
  });
  it.each([[9_007_199_254_740_992, true], [0.123_456_789_012_345_67, true], [9_007_199_254_740_991, false], [0.1, false], [1.5e-7, false]])("a number that may have been rounded counts only for a tool that the provider runs: %s", (amount, isSaid) => {
    const given = { list: [{ amount }] };
    expect(asked(run(given, {}, { providerExecuted: true, dynamic: true }))["message"]).toBe(isSaid ? SAID : undefined);
    expect(asked(run(given))).not.toHaveProperty("message"); // the tool gets the same number as the card
  });

  it("a request with other arguments than the card: the question says so, and not if only the order differs", () => {
    const card = { to: "Ann", amount: 1 };
    const said = (input: object, more: object = {}) => asked(run(card, { toolCall: { type: "tool-call", toolCallId: "c", toolName: "pay", input, ...more } }))["message"];
    expect(said({ to: "Ann", amount: 2 })).toBe(SAID);
    expect(said({ to: "Ann" })).toBe(SAID);
    expect(said({ to: "Ann", amount: "1" })).toBe(SAID);
    expect(said({ amount: 1, to: "Ann" })).toBeUndefined();
    expect(said({ to: "Ann", amount: 2 }, { toolCallId: "earlier" })).toBe(SAID); // this run has no card of that call
  });
});
