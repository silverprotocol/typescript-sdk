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
