// The objects that go out beside a message have no known form of a key in them.
import { AgEvent, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudeNormalizerOptions, createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const KEY = `sk-ant-api03-${"Zq7".repeat(12)}Zq7Z`;
const SAID = `it was ${KEY} there`;
const base: Json = { uuid: "u1", session_id: "s1", parent_tool_use_id: null };
const usage: Json = { input_tokens: 1, output_tokens: 1 };
const says = (more: Json = {}, message: Json = {}): Json => ({ type: "assistant", ...base, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage, ...message }, ...more });
const ends = (more: Json = {}): Json => ({ type: "result", subtype: "success", is_error: false, ...base, num_turns: 1, result: "hi", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
const piece = (event: Json, more: Json = {}): Json => ({ type: "stream_event", ...base, event, ...more });
const SETS: ClaudeNormalizerOptions[] = [{}, { carryAgentInstructions: true, carryErrorText: true }];
const run = (frames: readonly Json[], options: ClaudeNormalizerOptions = {}): string => {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  for (const e of evs) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
  return JSON.stringify(evs);
};
/** The same text in the forms a member can have. */
const FORMS: JsonValue[] = [SAID, KEY, { later: { said: SAID } }, [SAID]];

describe("an object beside a message", () => {
  const places: [string, (v: JsonValue) => Json[]][] = [
    ["the details of a refusal", (v) => [says({}, { stop_reason: "refusal", stop_details: v }), ends({ stop_reason: "refusal" })]],
    ["the details of a refusal, one member", (v) => [says({}, { stop_reason: "refusal", stop_details: { type: "refusal", explanation: v } }), ends({ stop_reason: "refusal" })]],
    ["the details of a refusal, streamed", (v) => [piece({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "m", content: [], usage } }), piece({ type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", explanation: v } }, usage }), ends({ stop_reason: "refusal" })]],
    ["the report of /usage", (v) => [says({ usage_report: v }), ends()]],
    ["the report of /usage, at depth", (v) => [says({ usage_report: { rate_limits: { limits: [{ scope: { model: { display_name: v } } }] } } }), ends()]],
    ["the report of /context", (v) => [says({ context_usage: v }), ends()]],
    ["the report of /context, at depth", (v) => [says({ context_usage: { memory_files: [{ path: v }] } }), ends()]],
    ["CONTROL: the words of a failure", (v) => [says({ error: "unknown" }, { content: [{ type: "text", text: typeof v === "string" ? v : SAID }] }), ends()]],
  ];
  it.each(places)("%s", (_, frames) => {
    for (const options of SETS) for (const v of FORMS) expect(run(frames(v), options), JSON.stringify(v)).not.toContain("Zq7");
  });
});

it("many long texts in a report count for the limit of their frame", () => {
  const long = (i: number): string => `data:text/plain,${"a".repeat(900_000)}${i}`;
  const out = run([says({ usage_report: { later: Array.from({ length: 10 }, (_, i) => long(i)) } }), ends()]);
  expect(out.split("data:text/plain,").length - 1).toBeLessThanOrEqual(1);
});
