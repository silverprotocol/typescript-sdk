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
    ["a file that was not kept", (v) => [system("files_persisted", { files: [], failed: [{ filename: "a.txt", error: v }], processed_at: v }), system("memory_recall", { mode: v, memories: [{ scope: v, path: "p", content: "x" }] })]],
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
  it("ids, also in the form of a key; and a path with a part that only its name marks", () => {
    for (const [v, path] of [[KEY, "/srv/token=abcdef0123456789abcd/a.txt"], ["/srv/token=abcdef0123456789abcd", "/srv/api_key:abcdef0123456789abcd/b.txt"]] as const) {
      const out = run([
        system("task_started", { task_id: v, tool_use_id: v, parent_task_id: v, description: "d" }),
        system("files_persisted", { files: [{ filename: path, file_id: v }], failed: [] }),
        system("task_notification", { task_id: v, status: "completed", output_file: path, summary: "s" }),
        says(), ends({ user_message_uuid: v }),
      ], { carryDiagnostics: true });
      expect(out.split(JSON.stringify(v)).length - 1).toBe(7); // six members, and the call once more in its late result
      expect(out.split(JSON.stringify(path)).length - 1).toBe(2);
      expect(out).not.toContain("[removed");
    }
  });
  const agent = says({}, { content: [{ type: "tool_use", id: "t1", name: "Agent", input: {} }], stop_reason: "tool_use" });
  const answer = (more: Json, isError = false): Json[] => [agent, { type: "user", ...base, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", ...(isError ? { is_error: true } : {}) }] }, ...more }, ends()];
  const EVERY: ClaudeNormalizerOptions = { carrySessionSettings: true, carryDiagnostics: true, carryToolList: true, carryErrorText: true };
  it.each<[string, (v: string) => Json[]]>([
    ["a subagent's report", (v) => answer({ tool_use_result: { agentId: v, taskId: v, status: "completed" } })],
    ["the report of a failed subagent", (v) => answer({ tool_use_result: { agentId: v, status: "completed" } }, true)],
    ["what woke a run", (v) => [says(), ends({ origin: { kind: "peer", fromSession: v, senderTaskId: v, runId: v } })]],
    ["the state of a check", (v) => [system("permission_check_status", { tool_use_id: v, status: "x" })]],
  ])("an id in the form of a key: %s", (_, frames) => {
    expect(run(frames(KEY), EVERY)).toContain(JSON.stringify(KEY));
    expect(run(frames(KEY), EVERY)).not.toContain("[removed]");
  });
  it.each<[string, (v: string) => Json[]]>([
    ["a session's start", (v) => [system("init", { cwd: v, memory_paths: { auto: v }, plugins: [{ name: "p", path: v }], additional_directories: [v] })]],
    ["a subagent's report", (v) => answer({ tool_use_result: { agentId: "a", outputFile: v, worktreePath: v } })],
    ["a note on a result", (v) => answer({ tool_result_meta: [{ id: "t1", remedy: { kind: "x", path: v } }] })],
    ["a note on a failed result", (v) => answer({ tool_result_meta: [{ id: "t1", remedy: { kind: "x", path: v } }] }, true)],
    ["the report of /context", (v) => [says({ context_usage: { memory_files: [{ path: v }] } }), ends()]],
  ])("a path: %s", (_, frames) => {
    const marked = "/srv/token=abcdef0123456789abcd/x";
    expect(run(frames(marked), EVERY)).toContain(JSON.stringify(marked));
    expect(run(frames(marked), EVERY)).not.toContain("[removed]");
    const known = run(frames(`/srv/${KEY}/x`), EVERY);
    expect(known).toContain('"/srv/[removed]/x"');
    expect(known).not.toContain("Zq7");
  });
  it("a known form of a key in a path is removed, and the rest of the path stays", () => {
    const out = run([system("files_persisted", { files: [{ filename: `/srv/${KEY}/a.txt` }], failed: [] }), system("task_notification", { task_id: "a", status: "completed", output_file: `/srv/token=${KEY}/b.txt`, summary: "s" }), says(), ends()], { carryDiagnostics: true });
    expect(out).not.toContain("Zq7");
    expect(out).toContain('"/srv/[removed]/a.txt"');
    expect(out).toContain('"/srv/token=[removed]/b.txt"');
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
