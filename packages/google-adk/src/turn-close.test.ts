/** What the end of a turn says where ADK gives no reason, and where a remote agent waits. */
import { AgEvent, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Native = Record<string, unknown>;
const event = (more: Native): Native => ({ id: "e", invocationId: "r", author: "a", timestamp: 1, ...more });
const usage = { promptTokenCount: 5, totalTokenCount: 5 };
function run(natives: Native[], hostCompletion = true) {
  const n = createAdkNormalizer({ invokeId: "i", hostCompletion });
  const events = [...natives.flatMap((one) => n.push(structuredClone(one))), ...(hostCompletion ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
  const reader = new Reducer();
  for (const one of events) reader.push(AgEvent.parse(one));
  expect(reader.needsResync).toBe(false);
  return { events, turns: reader.result().turns };
}
const text = (words: string, more: Native = {}): Native => event({ content: { role: "model", parts: [{ text: words }] }, ...more });

describe("a model call that gives its count and nothing to read", () => {
  it("ends with the reason `unknown`, and stays a success", () => {
    const { turns } = run([event({ usageMetadata: usage })]);
    expect(turns).toMatchObject([{ outcome: { type: "success" }, finishReason: "unknown", usage: { inputTokens: 5 } }]);
    expect(turns[0]).not.toHaveProperty("finishReasonRaw"); // there is no word of Google's
  });

  it("counts from the newest model call: after a tool, after a result that opened the run, and after another agent's text", () => {
    const call = event({ content: { role: "model", parts: [{ functionCall: { id: "c", name: "w", args: {} } }] } });
    const result = event({ content: { role: "user", parts: [{ functionResponse: { id: "c", name: "w", response: { ok: true } } }] } });
    const silent = event({ usageMetadata: usage });
    for (const natives of [[call, result, silent], [result, silent], [text("Hi.", { finishReason: "STOP" }), { ...silent, author: "b" }], [text("Hi."), { ...silent, author: "b" }]])
      expect(run(natives).turns.at(-1)).toMatchObject({ outcome: { type: "success" }, finishReason: "unknown" });
    // A count that comes after what the same model said, and a run that a tool's result ends, are no silence.
    for (const natives of [[text("Hi.", { finishReason: "STOP" }), silent], [text("Hi.", { partial: true }), silent], [call, silent, result], [call, result], [call, result, silent, text("Hi.")]])
      expect(run(natives).turns.at(-1)).toMatchObject({ outcome: { type: "success" }, finishReason: "stop" });
  });

  it("changes nothing where there is something to read, or a reason, or an answer of the app", () => {
    expect(run([text("Hi."), event({ usageMetadata: usage })]).turns).toMatchObject([{ finishReason: "stop" }]);
    expect(run([event({ usageMetadata: usage, finishReason: "STOP" })]).turns).toMatchObject([{ finishReason: "stop" }]);
    expect(run([event({ usageMetadata: usage, finishReason: "MAX_TOKENS" })]).turns).toMatchObject([{ finishReason: "token_limit" }]);
    expect(run([event({ actions: { stateDelta: { a: 1 } } })]).turns).toMatchObject([{ finishReason: "stop" }]); // no model call
    const n = createAdkNormalizer({ invokeId: "i", hostCompletion: true });
    expect([...n.push(event({ usageMetadata: usage })), ...n.push({ type: "__host_complete__", result: { a: 1 } })].at(-1)).toMatchObject({ type: "turn.done", finishReason: "stop" });
  });
});

describe("a remote agent that waits", () => {
  const relayed = (state: string, more: Native = {}, role = "agent", kind = "task"): Native =>
    text("Which city?", { author: "far", turnComplete: true, customMetadata: { "a2a:response": { kind, status: { state, message: { role } } } }, ...more });

  it.each([["input-required", "task"], ["input-required", "status-update"], ["auth-required", "task"], ["auth-required", "status-update"]])("%s (%s): the turn stays a success and says the state, and nothing is asked", (state, kind) => {
    for (const hostCompletion of [true, false]) {
      const { events, turns } = run([relayed(state, {}, "agent", kind)], hostCompletion);
      expect(turns).toMatchObject([{ outcome: { type: "success" }, finishReason: "stop", taskState: state }]);
      expect(events.some(({ type }) => type === "hitl.ask")).toBe(false);
      expect(JSON.stringify(events)).not.toContain("a2a:");
    }
  });

  it("no other state goes out, and neither does one that the same agent has left", () => {
    for (const state of ["completed", "submitted", "working", "canceled", "zz", ""]) expect(run([relayed(state)]).turns[0]).not.toHaveProperty("taskState");
    expect(run([relayed("input-required"), relayed("completed")]).turns[0]).not.toHaveProperty("taskState");
    expect(run([relayed("input-required"), relayed("completed", { author: "other" })]).turns).toMatchObject([{ taskState: "input-required" }]);
    expect(run([relayed("input-required"), relayed("auth-required", { author: "other" })]).turns).toMatchObject([{ taskState: "auth-required" }]);
    expect(run([relayed("input-required", {}, "user")]).turns[0]).not.toHaveProperty("taskState"); // the request itself, repeated
  });

  it("a turn that pauses with a question says what is asked, and no state beside it", () => {
    const asks = { functionCall: { id: "k1", name: "adk_request_input", args: { message: "Which city?" } } };
    const { turns } = run([relayed("input-required", { longRunningToolIds: ["k1"], content: { role: "model", parts: [asks] } })]);
    expect(turns).toMatchObject([{ outcome: { type: "paused", asks: [{ askId: "k1" }] } }]);
    expect(turns[0]).not.toHaveProperty("taskState");
  });

  it("throws nothing for a record of another form", () => {
    for (const record of [null, 1, "x", [], {}, { kind: "task" }, { kind: "task", status: null }, { kind: "task", status: { state: 1 } }, { kind: "message", status: { state: "input-required" } }])
      expect(run([text("Hi.", { customMetadata: { "a2a:response": record } })]).turns[0]).not.toHaveProperty("taskState");
  });
});
