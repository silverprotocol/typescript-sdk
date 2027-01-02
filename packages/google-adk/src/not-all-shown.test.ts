/** A question for an approval says when its call has arguments that no event of this package holds. */
import { AgEvent, type JsonValue, toJsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";
import { createAdkInput } from "./input.js";

type Obj = { [k: string]: JsonValue };
const SAYS = "Not all details of this call can be shown. If you say yes, it runs with those too.";
const ADK_HINT = "Please approve or reject the tool call pay() by responding with a FunctionResponse with an expected ToolConfirmation payload.";
const nested = (levels: number): JsonValue => {
  let value: JsonValue = "end";
  for (let i = 0; i < levels; i++) value = [value];
  return value;
};
const ev = (id: string, parts: Obj[], more: Obj = {}): Obj => ({ id, timestamp: 1, invocationId: "i", author: "a", content: { role: "model", parts }, ...more });
const paid = (args: Obj): Obj => ev("e1", [{ functionCall: { id: "c1", name: "pay", args } }]);
const asked = (args: Obj, hint = ADK_HINT): Obj => ev("e2", [{ functionCall: { id: "r1", name: "adk_request_confirmation", args: { originalFunctionCall: { id: "c1", name: "pay", args }, toolConfirmation: { hint, confirmed: false } } } }], { longRunningToolIds: ["r1"] });

/** What the question says as it comes, and on the turn that pauses for it. */
function said(natives: Obj[]): { live: unknown[]; paused: unknown[]; card: string } {
  const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true });
  const out = [...natives.flatMap((e) => n.push(e)), ...n.push({ type: "__host_complete__" }), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  return {
    live: out.flatMap((e) => (e.type === "hitl.ask" ? [e.message] : [])),
    paused: out.flatMap((e) => (e.type === "turn.done" ? ((Reflect.get(Object(e.outcome), "asks") ?? []) as Obj[]).map((ask) => ask["message"]) : [])),
    card: JSON.stringify(out.find((e) => e.type === "tool.args.assembled" && e.toolCallId === "c1")),
  };
}

describe("a question about a call with arguments that lie too deep to be shown", () => {
  it("says so, after the tool's own words if it has some, live and on the paused turn", () => {
    for (const [hint, message] of [[ADK_HINT, SAYS], ["Pay the bill?", `Pay the bill?\n${SAYS}`]] as const) {
      const args = { room: nested(1_100) };
      expect(said([paid(args), asked(args, hint)])).toMatchObject({ live: [message], paused: [message] });
    }
  });
  it("keeps this package's own sentence whole, whatever the tool's words are", () => {
    for (const hint of ["Pay the bill?", "Send it to Ann now.", "Is it this one:", "Look here: https://a.example/x"]) {
      const args = { room: nested(1_100) };
      const { live, paused } = said([paid(args), asked(args, hint)]);
      expect(live).toEqual([expect.stringMatching(/^[^\n]+\nNot all details of this call can be shown\. If you say yes, it runs with those too\.$/)]);
      expect(paused).toEqual(live);
      // Saved with the sentence already in it, as a question that is asked again.
      expect(said([paid(args), asked(args, `${hint}\n${SAYS}`)]).live).toEqual(live);
    }
  });
  it("says nothing where the call can be shown whole, whatever its arguments say", () => {
    for (const args of [{}, { amount: 1 }, { room: nested(900) }, { note: "[MaxDepth]" }, { list: ["[MaxDepth]", { a: "[MaxDepth]" }] }] as Obj[]) {
      expect(said([paid(args), asked(args)])).toMatchObject({ live: [undefined], paused: [undefined] });
      expect(said([paid(args), asked(args, "Pay?")])).toMatchObject({ live: ["Pay?"], paused: ["Pay?"] });
    }
  });
  it("says so at every depth from which on something is missing", () => {
    for (let levels = 975; levels < 1_005; levels++) {
      const args = { room: nested(levels) };
      const { live, card } = said([paid(args), asked(args)]);
      if (!card.includes('"end"')) expect(live, String(levels)).toEqual([SAYS]);
    }
  });
  it("among the open questions of a session, and once when it is asked again", () => {
    const input = createAdkInput();
    for (const [hint, words] of [[ADK_HINT, undefined], ["Pay the bill?", "Pay the bill?"]] as const) {
      const args = { room: nested(1_100) };
      const events: Obj[] = [paid(args), asked(args, hint)];
      expect(input.openAsks({ id: "s", events }).map(({ ask }) => ask.message)).toEqual([words === undefined ? SAYS : `${words}\n${SAYS}`]);
      const yes: Obj = { ...ev("e3", []), author: "user", content: { role: "user", parts: [{ functionResponse: { id: "r1", name: "adk_request_confirmation", response: { confirmed: true } } }] } };
      const [open] = input.openAsks({ id: "s", events: [...events, yes] });
      const { native, report } = input.askAgain({ id: "s", events: [...events, yes] }, [open?.key ?? ""]);
      const n = createAdkNormalizer({ invokeId: "again", hostCompletion: true });
      const [again] = [...report.flatMap((r) => n.push(r)), ...n.flush()].flatMap((e) => (e.type === "hitl.ask" ? [String(e.message)] : []));
      expect(again?.split(SAYS)).toHaveLength(2);
      expect(again).toMatch(new RegExp(`${words === undefined ? "Do you want pay to run now\\?" : "Pay the bill\\?"}\\n${SAYS}$`));
      const later = input.openAsks({ id: "s", events: [...events, yes, ...native.append.map((e, i): Obj => ({ id: `n${i}`, timestamp: 2, ...(toJsonValue(e) as Obj) }))] });
      expect(later.map(({ ask }) => ask.message)).toEqual([again]);
    }
  });
});

describe("a question about other arguments than the call's card shows", () => {
  const native = (id: string, parts: unknown[], more: object = {}) => ({ id, invocationId: "i", author: "a", timestamp: 1, content: { role: "model", parts }, ...more });
  const messages = (card: unknown, asked: unknown, asks = "c"): unknown[] => {
    const n = createAdkNormalizer({ invokeId: "x", hostCompletion: true });
    const request = { functionCall: { id: "r", name: "adk_request_confirmation", args: { originalFunctionCall: { id: asks, name: "pay", args: asked }, toolConfirmation: { hint: "Pay?", confirmed: false } } } };
    const natives = [native("1", [{ functionCall: { id: "c", name: "pay", args: card } }]), native("2", [request], { longRunningToolIds: ["r"] }), { type: "__host_complete__" }];
    // The question stands in its own event and, word for word, in the turn that waits.
    const events = natives.flatMap((one) => n.push(one as never)).filter(({ type }) => type === "hitl.ask" || type === "turn.done");
    return events.map((e) => /"message":("(?:[^"\\]|\\.)*")/.exec(JSON.stringify(e))?.[1]).map((text) => (text === undefined ? text : JSON.parse(text)));
  };
  const SAYS = `Pay?\n${"Not all details of this call can be shown. If you say yes, it runs with those too."}`;
  it("says it, live and in the paused turn", () => {
    for (const [card, asked] of [[{ amount: 1 }, { amount: 100 }], [{ amount: 1 }, { amount: "1" }], [{ amount: 1 }, { amount: 1, to: "me" }], [{ amount: 1, to: "me" }, { amount: 1 }], [{}, { amount: 1 }]]) expect(messages(card, asked)).toEqual([SAYS, SAYS]);
  });
  it("says nothing where they are the same, in any order, or where the stream holds no such call", () => {
    for (const [card, asked, asks] of [[{ amount: 1, to: { a: [1, null] } }, { to: { a: [1, null] }, amount: 1 }], [{}, {}], [{ amount: 1 }, { amount: 100 }, "another"]] as const) expect(messages(card, asked, asks)).toEqual(["Pay?", "Pay?"]);
  });
});
