// A run that reached its limit on steps ends with the code that every framework shares; nothing else ends with it.
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const usage: Json = { input_tokens: 3, output_tokens: 2 };
const frame = (type: string, uuid: string, more: Json): Json => ({ type, uuid, session_id: "s1", parent_tool_use_id: null, ...more });
const says = (more: Json = {}): Json => frame("assistant", "u1", { message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "hi" }], stop_reason: null, usage }, ...more });
const ends = (subtype: string, more: Json = {}): Json => frame("result", "r1", { subtype, is_error: true, errors: ["x"], stop_reason: null, usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
const run = (frames: readonly Json[]) => {
  const n = createClaudeNormalizer({ invokeId: "i" });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  const fold = new Reducer();
  for (const e of evs) {
    expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
    fold.push(e);
  }
  expect(fold.needsResync).toBe(false);
  return { evs, stored: fold.result() };
};
const codes = (evs: readonly AgEvent[]) => evs.flatMap((e) => (e.type === "turn.error" ? [e.code] : []));

describe("the code step_limit", () => {
  it("closes the turn whose result says that the limit on turns was reached, with the turn's usage", () => {
    const { evs, stored } = run([says(), ends("error_max_turns", { terminal_reason: "max_turns" })]);
    expect(evs.filter((e) => e.type === "turn.error")).toMatchObject([{ code: "step_limit", retriable: false, usage: { inputTokens: 3, outputTokens: 2 } }]);
    expect(stored.turns[0]?.outcome).toMatchObject({ type: "error", code: "step_limit", retriable: false });
  });
  it("the SDK's own word is live only: on result-meta, not in what is stored", () => {
    const { evs, stored } = run([says(), ends("error_max_turns")]);
    expect(evs.find((e) => e.type === "ext.anthropic.result-meta")).toMatchObject({ resultSubtype: "error_max_turns" });
    expect(JSON.stringify(stored)).not.toContain("error_max_turns");
  });
  it.each(["error_max_budget_usd", "error_during_execution", "error_max_structured_output_retries", "error_of_a_later_kind"])("%s keeps the SDK's own word", (subtype) => {
    const { evs } = run([says(), ends(subtype)]);
    expect(codes(evs)).toEqual([subtype]);
    expect(JSON.stringify(evs)).not.toContain("resultSubtype");
  });
  it("the end reason names it where nothing else does, and an error that came first decides", () => {
    expect(codes(run([says(), ends("error_during_execution", { terminal_reason: "max_turns" })]).evs)).toEqual(["error_during_execution"]);
    expect(codes(run([says(), ends("success", { terminal_reason: "max_turns", result: "x" })]).evs)).toEqual(["step_limit"]);
    expect(codes(run([says(), ends("success", { terminal_reason: "max_turns", result: "x", api_error_status: 429 })]).evs)).not.toContain("step_limit");
    expect(codes(run([says({ error: "rate_limit" }), ends("error_max_turns")]).evs)).toEqual(["rate_limit"]);
  });
});
