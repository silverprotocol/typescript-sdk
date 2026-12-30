// A person says yes to a call whose card doesn't show all that the tool gets: the question has to say so.
import { AgEvent, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createVercelInput, createVercelNormalizer } from "./index.js";

type Ev = { type: string; [k: string]: unknown };
const SAID = "Not all details of this call can be shown. If you say yes, it runs with those too.";
const nested = (levels: number): unknown => {
  let v: unknown = "deep down";
  for (let i = 0; i < levels; i++) v = { in: v };
  return v;
};
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const start = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }];
const end = [{ type: "finish-step", finishReason: "tool-calls", usage, response: {} }, { type: "finish", finishReason: "tool-calls", totalUsage: usage }];
const callOf = (input: unknown) => ({ type: "tool-call", toolCallId: "c", toolName: "pay", input });
const request = (input: unknown) => ({ type: "tool-approval-request", approvalId: "a", toolCall: callOf(input) });
const run = (...parts: object[]): Ev[] => {
  const n = createVercelNormalizer();
  const out = [...parts.flatMap((p) => n.push(p)), ...n.flush()];
  for (const e of out) expect(AgEvent.safeParse(e).success).toBe(true);
  return out as unknown as Ev[];
};
/** What the question says, live and on the paused turn. */
const words = (out: Ev[]) => {
  const [live] = out.filter((e) => e.type === "hitl.ask");
  const [held] = ((out.find((e) => e.type === "turn.done")?.["outcome"] as { asks?: { message?: string }[] })?.asks ?? []);
  expect(held?.message).toBe(live?.["message"]);
  return live?.["message"];
};
const messages = (input: unknown, more: object = {}) => [{ role: "user" as const, content: "x" }, { role: "assistant" as const, content: [callOf(input), { type: "tool-approval-request", approvalId: "a", toolCallId: "c", ...more }] }];
const input = createVercelInput({ checkEdit: (_, v) => v });
const NOTHING = { started: [] };

const HIDDEN: [string, unknown][] = [["nested too deep", nested(1_200)]];
const SHOWN: [string, unknown][] = [
  ["ordinary ones", { to: "Ann", amount: 5, list: [1, { a: null }], signature: "s" }],
  ["none", {}],
  ["900 levels", nested(900)],
  ["a text that looks like a mark", { a: "[MaxDepth]" }],
];

describe("arguments that the card doesn't show whole", () => {
  it.each(HIDDEN)("%s: the question says so, live, on the paused turn and in openAsks()", (_, given) => {
    expect(words(run(...start, callOf(given), request(given), ...end))).toBe(SAID);
    expect(input.openAsks({ messages: messages(given) })[0]!.ask.message).toBe(SAID);
  });
  it.each(SHOWN)("%s: the question says nothing", (_, given) => {
    expect(words(run(...start, callOf(given), request(given), ...end))).toBeUndefined();
    expect(input.openAsks({ messages: messages(given) })[0]!.ask).not.toHaveProperty("message");
  });
  it.each([...HIDDEN, ...SHOWN])("%s: the question says it exactly if the card differs from what the tool gets", (_, given) => {
    const out = run(...start, callOf(given), request(given), ...end);
    const card = out.find((e) => e.type === "tool.args.assembled")!["input"];
    const isSame = (a: unknown, b: unknown): boolean => {
      const open: [unknown, unknown][] = [[a, b]];
      while (open.length > 0) {
        const [x, y] = open.pop()!;
        if (typeof x !== "object" || x === null) {
          if (x !== y) return false;
          continue;
        }
        if (typeof y !== "object" || y === null) return false;
        const names = Object.keys(x);
        if (names.length !== Object.keys(y).length) return false;
        try {
          for (const k of names) open.push([Reflect.get(x, k), Reflect.get(y, k)]);
        } catch {
          return false;
        }
      }
      return true;
    };
    expect(words(out) === SAID).toBe(!isSame(given, card));
  });

  it("a question of the app's own about the call has it after its words, and a client's reader takes all of it", () => {
    const deep = nested(1_200);
    const ask = (kind: string) => ({ type: "__host_ask__", ask: { askId: "mine", kind, toolCallId: "c", message: "Pay Ann?" } });
    expect(words(run(...start, callOf(deep), ask("approval"), ...end))).toBe(`Pay Ann?\n${SAID}`);
    expect(words(run(...start, callOf(deep), ask("form"), ...end))).toBe("Pay Ann?"); // no yes that runs it
    expect(words(run(...start, callOf({}), ask("approval"), ...end))).toBe("Pay Ann?");
    const reader = new Reducer();
    for (const e of run(...start, callOf(deep), request(deep), ...end)) reader.push(e as unknown as AgEvent);
    expect(reader.needsResync).toBe(false);
  });

  it("asked again, and once more, it stands once, after why it comes again and the question", () => {
    const yes = { role: "tool" as const, content: [{ type: "tool-approval-response", approvalId: "a", approved: true }] };
    const [open] = input.openAsks({ messages: [...messages(nested(1_200)), yes] });
    const first = input.askAgain({ messages: [...messages(nested(1_200)), yes] }, [open!.key]);
    const [now] = input.openAsks(first.native);
    const second = input.askAgain(first.native, [now!.key]);
    const told = [first, second].map(({ report }) => words(run(...(report as object[]))) as string);
    for (const text of [...told, now!.ask.message!]) {
      expect(text).toMatch(/^This was approved before.* Do you want pay to run now\?\n/);
      expect(text.split(SAID)).toHaveLength(2);
      expect(text.endsWith(SAID)).toBe(true);
    }
    expect(told[1]).toBe(told[0]);
    // What is stored holds the question alone, so that it can be put together anew.
    expect(JSON.stringify(first.native.messages)).not.toContain(SAID);
  });

  it("arguments that a person has changed stand whole in the question, so it says nothing", () => {
    const { native } = input.answers({ messages: messages(nested(1_200)) }, [{ answers: [{ askId: "a", status: "resolved", reply: { to: "Ann" } }] }], NOTHING);
    expect(input.openAsks({ messages: native.messages })[0]!.ask.message).toBe('{"to":"Ann"}');
  });
});
