/** ADK's sentence for a tool that says nothing itself is for programmers: no person is asked with it. */
import { type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ADK = "Please approve or reject the tool call pay() by responding with a FunctionResponse with an expected ToolConfirmation payload.";
const call = { id: "c1", name: "pay", args: {} };
const ev = (parts: Obj[], more: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...more });

describe("the text of a question for a yes", () => {
  it.each([
    ["with ADK's own request", (hint: string) => ev([{ functionCall: { id: "k", name: "adk_request_confirmation", args: { originalFunctionCall: call, toolConfirmation: { hint, confirmed: false } } } }], { longRunningToolIds: ["k"] })],
    ["without one, as in a live session", (hint: string) => ev([], { actions: { requestedToolConfirmations: { c1: { hint, confirmed: false } } } })],
  ])("%s: ADK's sentence is left out, and an app's own goes out as it is", (_name, native) => {
    const asked = (hint: string): unknown => {
      const n = createAdkNormalizer({ invokeId: "v" });
      const [ask] = [ev([{ functionCall: call }]), native(hint)].flatMap((e) => n.push(e)).filter((e) => e.type === "hitl.ask");
      return ask === undefined ? "no ask" : Reflect.get(ask, "message");
    };
    expect(asked(ADK)).toBeUndefined();
    for (const own of ["Pay 40 euros?", `${ADK} Or call me.`]) expect(asked(own)).toBe(own);
  });
});
