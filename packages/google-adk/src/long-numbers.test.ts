/** A long number is rounded as JavaScript reads it. A remote agent can still have all its digits, so its question says that not
 *  all details can be shown. */
import { type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const SAYS = "Not all details of this call can be shown. If you say yes, it runs with those too.";
const REMOTE: Obj = { customMetadata: { "a2a:task_id": "t1" } };

/** The question's words, live and on the paused turn. */
function said(args: string, more: Obj): unknown[] {
  const call = `{"id":"c1","name":"pay","args":${args}}`;
  const ev = (id: string, functionCall: string, longRunningToolIds: string[]): Obj => ({ id, timestamp: 1, invocationId: "i", author: "a", longRunningToolIds, content: { role: "model", parts: [{ functionCall: JSON.parse(functionCall) as Obj }] }, ...more });
  const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true });
  const natives = [ev("1", call, []), ev("2", `{"id":"r1","name":"adk_request_confirmation","args":{"originalFunctionCall":${call},"toolConfirmation":{"hint":"Pay?","confirmed":false}}}`, ["r1"])];
  const out = [...natives.flatMap((e) => n.push(e)), ...n.push({ type: "__host_complete__" }), ...n.flush()];
  return out.flatMap((e) => {
    if (e.type === "hitl.ask") return [e.message];
    return e.type === "turn.done" ? ((Reflect.get(Object(e.outcome), "asks") ?? []) as Obj[]).map((ask) => ask["message"]) : [];
  });
}

describe("a question about a call with a long number", () => {
  it.each(['{"account":12345678901234567890}', '{"list":[{"account":-9007199254740993}]}', '{"amount":0.12345678901234567891}'])("says it for a remote agent: %s", (args) => {
    expect(said(args, REMOTE)).toEqual([`Pay?\n${SAYS}`, `Pay?\n${SAYS}`]);
  });
  it.each(['{"account":9007199254740991}', '{"amount":19.99,"rate":0.000125}', '{"account":"12345678901234567890"}', "{}"])("says nothing where no digit can be lost: %s", (args) => {
    expect(said(args, REMOTE)).toEqual(["Pay?", "Pay?"]);
  });
  it("says nothing for a tool of the app, which gets the number that the card shows", () => {
    expect(said('{"account":12345678901234567890}', {})).toEqual(["Pay?", "Pay?"]);
  });
});
