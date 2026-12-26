/**
 * ADK reports an approval by a fixed text in a tool result's `error`. A failed
 * remote call whose message is the same text leaves that result as it is: a
 * copy of a failure's message is replaced, ADK's own text is not.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const PENDING = "This tool call requires confirmation, please approve or reject.";
// What a pending text without ADK's marker beside it reads as.
const PENDING_RESULT: [string, string | undefined] = ["error", PENDING];
const failed = (message: string): Obj => ({ invocationId: "inv-1", author: "remote", errorMessage: message });
const result = (error: string): Obj => ({ invocationId: "inv-1", author: "a", content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "pay", response: { error } } }] } });
const call: Obj = { invocationId: "inv-1", author: "a", content: { role: "model", parts: [{ functionCall: { id: "c1", name: "pay", args: {} } }] } };
function done(natives: Obj[]): { outcome: unknown; errorText: unknown; wire: string } {
  const n = createAdkNormalizer({ invokeId: "adk" });
  const events: AgEvent[] = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.flush()];
  const event = events.find((e) => e.type === "tool.done");
  return { outcome: Reflect.get(Object(event), "outcome"), errorText: Reflect.get(Object(event), "errorText"), wire: JSON.stringify(events) };
}

describe("createAdkNormalizer — ADK's approval texts after a failure with the same message", () => {
  it("a pending approval and a rejection keep their outcome", () => {
    for (const [text, outcome, errorText] of [[PENDING, ...PENDING_RESULT], ["This tool call is rejected.", "denied", undefined], ["Tool call rejected from confirmation flow.", "denied", undefined]] as Array<[string, string, string | undefined]>) {
      for (const natives of [[call, result(text)], [failed(text), call, result(text)]]) expect([done(natives).outcome, done(natives).errorText], text).toEqual([outcome, errorText]);
    }
  });

  it("a policy rejection stays denied, without the text that follows ADK's sentence", () => {
    const text = "This tool call is rejected by policy engine. Reason: https://host.test/?key=s3cret";
    const { outcome, wire } = done([failed(text), call, result(text)]);
    expect(outcome).toBe("denied");
    expect(wire).not.toContain("s3cret");
  });

  it("any other copy of a failure's message is still replaced", () => {
    const text = "Failed at https://host.test/?key=s3cret";
    const { outcome, wire } = done([failed(text), call, result(text)]);
    expect(outcome).toBe("error");
    expect(wire).not.toContain("s3cret");
  });
});
