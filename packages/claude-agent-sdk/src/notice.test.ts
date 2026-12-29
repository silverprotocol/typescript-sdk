// Claude Code's own message about a failed request is a notice; its other own messages stay the assistant's, because the model gets them.
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const usage: Json = { input_tokens: 0, output_tokens: 0 };
const frame = (type: string, uuid: string, more: Json): Json => ({ type, uuid, session_id: "s1", parent_tool_use_id: null, ...more });
const says = (id: string, model: string, content: JsonValue[], more: Json = {}, inside: Json = {}): Json =>
  frame("assistant", `u-${id}`, { message: { id, type: "message", role: "assistant", model, content, stop_reason: "stop_sequence", usage, ...inside }, ...more });
const text = (words: string): Json => ({ type: "text", text: words });
const OWN = "<synthetic>";
const result: Json = frame("result", "r1", { subtype: "success", is_error: true, result: "x", stop_reason: "stop_sequence", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] });
const run = (frames: readonly Json[]) => {
  const n = createClaudeNormalizer({ invokeId: "i", carryErrorText: true });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  const fold = new Reducer();
  for (const e of evs) {
    expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
    fold.push(e);
  }
  expect(fold.needsResync).toBe(false);
  return { evs, wire: JSON.stringify(evs), messages: fold.result().messages };
};
const closes = (evs: readonly AgEvent[]) => evs.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort");

describe("Claude Code's own message about a failed request", () => {
  const failed = says("m1", OWN, [text("API Error: 500 busy")], { error: "server_error" });

  it("is a notice of the framework without a model, with the same words, and the turn ends as an error", () => {
    const { evs, wire, messages } = run([failed, result]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: "notice", noticeSource: "framework", content: [{ type: "text", text: "API Error: 500 busy" }] });
    for (const member of ["model", "agentName"]) expect(messages[0]).not.toHaveProperty(member);
    expect(wire).not.toContain(OWN);
    expect(closes(evs)).toMatchObject([{ type: "turn.error", code: "server_error", message: "API Error: 500 busy" }]);
  });
  it("is one in a subagent's turn too, and the subagent's report stays a tool result", () => {
    const words = "Agent terminated early due to an API error: API Error: 500 busy";
    const { evs, messages } = run([
      says("m0", "claude-x", [{ type: "tool_use", id: "t1", name: "Agent", input: { prompt: "p" } }]),
      { ...failed, parent_tool_use_id: "t1", subagent_type: "helper" },
      frame("user", "u9", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: words }] } }),
      { ...result, is_error: false },
    ]);
    const notice = messages.find((m) => m.role === "notice");
    expect(notice).toMatchObject({ turnId: expect.stringMatching(/m1/), noticeSource: "framework" });
    expect(notice).not.toHaveProperty("agentName");
    expect(evs.find((e) => e.type === "subagent.start")).toMatchObject({ agentName: "helper" });
    expect(evs.find((e) => e.type === "tool.done")).toMatchObject({ toolCallId: "t1", outcome: "error", content: [{ type: "text", text: words }] });
  });
  it("has a refusal's details on its first block, or on the message if it has none", () => {
    const refusal = { stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", fallback_credit_token: "PLANTED" } };
    const details = { stop_details: { type: "refusal", category: "cyber" } };
    const told = run([says("m1", OWN, [text("no")], { error: "invalid_request" }, refusal)]);
    expect(told.messages[0]).toMatchObject({ role: "notice", content: [{ type: "text", _meta: details }] });
    expect(told.messages[0]).not.toHaveProperty("metadata");
    const silent = run([says("m1", OWN, [], { error: "invalid_request" }, refusal)]);
    expect(silent.messages[0]).toMatchObject({ role: "notice", metadata: details });
    for (const { wire } of [told, silent]) expect(wire).not.toContain("PLANTED");
  });
});

describe("both signs are needed", () => {
  it("the made-up model's name alone: the model gets the message, so it stays the assistant's, without that name", () => {
    const unmarked: Json[] = [{}, { error: null }];
    for (const none of unmarked) {
      const { wire, messages } = run([says("m1", OWN, [text("Estimated cost: $0")], none), { ...result, is_error: false }]);
      expect(messages).toMatchObject([{ role: "assistant", content: [{ type: "text", text: "Estimated cost: $0" }] }]);
      expect(messages[0]).not.toHaveProperty("noticeSource");
      expect(wire).not.toContain(OWN);
    }
  });
  it("an error alone: a real model's answer that failed stays the assistant's, with the model's name", () => {
    const { messages } = run([says("m1", "claude-x", [text("half an ans")], { error: "max_output_tokens" }), result]);
    expect(messages).toMatchObject([{ role: "assistant", model: "claude-x" }]);
  });
  it("a streamed one has no made-up name either", () => {
    const start = frame("stream_event", "u1", { event: { type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: OWN, content: [], stop_reason: null, usage } } });
    expect(run([start]).wire).not.toContain(OWN);
  });
});
