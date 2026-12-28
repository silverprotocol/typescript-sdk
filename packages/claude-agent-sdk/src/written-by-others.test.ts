// What Claude Code or the provider writes beside the content goes out without known forms of keys, wherever it stands. What a
// model, a tool or the app wrote is content and goes out as it is.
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
const system = (subtype: string, more: Json): Json => ({ type: "system", subtype, uuid: "u1", session_id: "s1", ...more });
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

describe("beside the content no known form of a key goes out", () => {
  const places: [string, (v: JsonValue) => Json[]][] = [
    ["the details of a refusal", (v) => [says({}, { stop_reason: "refusal", stop_details: v }), ends({ stop_reason: "refusal" })]],
    ["the details of a refusal, one member", (v) => [says({}, { stop_reason: "refusal", stop_details: { type: "refusal", explanation: v } }), ends({ stop_reason: "refusal" })]],
    ["the details of a refusal, streamed", (v) => [piece({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "m", content: [], usage } }), piece({ type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", explanation: v } }, usage }), ends({ stop_reason: "refusal" })]],
    ["the report of /usage", (v) => [says({ usage_report: v }), ends()]],
    ["the report of /usage, at depth", (v) => [says({ usage_report: { rate_limits: { limits: [{ scope: { model: { display_name: v } } }] } } }), ends()]],
    ["the report of /context", (v) => [says({ context_usage: v }), ends()]],
    ["the report of /context, at depth", (v) => [says({ context_usage: { memory_files: [{ path: v }] } }), ends()]],
    ["why a session went on", (v) => [says({ resume_reason: v }), ends({ resume_reason: v })]],
    ["the facts of a run", (v) => [says(), ends({ fast_mode_disabled_reason: v, local_command: v, origin: { kind: v }, modelUsage: { m: { canonicalModel: v, provider: v, costBasis: v } } })]],
    ["how a run ended", (v) => [says(), ends({ subtype: v })]],
    ["a hook's name", (v) => [system("hook_response", { hook_name: v, output: v, outcome: v })]],
    ["the state of a task", (v) => [system("task_updated", { task_id: "a", patch: { status: v, error: v } }), system("background_tasks_changed", { tasks: [{ task_id: "a", task_type: v }] })]],
    ["a file", (v) => [system("files_persisted", { files: [{ filename: v }], failed: [{ filename: v, error: v }] }), system("memory_recall", { memories: [{ path: v, content: "x" }] })]],
    ["the summary of tool calls", (v) => [{ type: "tool_use_summary", uuid: "u1", session_id: "s1", summary: v, preceding_tool_use_ids: [] }]],
    ["a message that Claude Code hands on", (v) => [{ type: "user", ...base, message: { role: "user", content: "x", later: v } }]],
    ["CONTROL: the words of a failure", (v) => [says({ error: "unknown" }, { content: [{ type: "text", text: typeof v === "string" ? v : SAID }] }), ends()]],
  ];
  it.each(places)("%s", (_, frames) => {
    for (const options of SETS) for (const v of FORMS) expect(run(frames(v), options), JSON.stringify(v)).not.toContain("Zq7");
  });
});

describe("what goes out as it is", () => {
  it("the content: an answer, a call's arguments, a tool's result, a task's prompt, a memory", () => {
    const call = says({}, { content: [{ type: "text", text: `answer ${SAID}` }, { type: "tool_use", id: "t1", name: "mcp__a__b", input: { arg: `input ${SAID}` } }], stop_reason: "tool_use" });
    const result: Json = { type: "user", ...base, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `result ${SAID}` }] } };
    const out = run([call, result, system("task_started", { task_id: "a", prompt: `prompt ${SAID}`, description: "d" }), system("memory_recall", { memories: [{ path: "p", content: `memory ${SAID}` }] }), ends()]);
    for (const what of ["answer", "input", "result", "prompt", "memory"]) expect(out).toContain(`${what} ${SAID}`);
  });
  it("the text of a sign-in, with its address", () => {
    const address = "https://example.com/oauth/authorize?code=true&client_id=abc&state=Ab1234567890123456789012";
    expect(run([{ type: "auth_status", uuid: "u1", session_id: "s1", isAuthenticating: true, output: [address] }])).toContain(address);
  });
});

it("many long texts in a report count for the limit of their frame", () => {
  const long = (i: number): string => `data:text/plain,${"a".repeat(900_000)}${i}`;
  const out = run([says({ usage_report: { later: Array.from({ length: 10 }, (_, i) => long(i)) } }), ends()]);
  expect(out.split("data:text/plain,").length - 1).toBeLessThanOrEqual(1);
});
