// A frame that goes out as it is has the members this package lists. Any other goes out by its name, its content only if the
// app asks for it. And the frames that stay on the server go out if the app turns them on, each part under its own option.
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudeNormalizerOptions, createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const KEY = `sk-ant-api03-${"Zq7".repeat(12)}Zq7Z`;
const system = (subtype: string, more: Json): Json => ({ type: "system", subtype, uuid: "u1", session_id: "s1", ...more });
const run = (frames: readonly Json[], options: ClaudeNormalizerOptions = {}) => {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  const fold = new Reducer();
  for (const e of evs) {
    expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
    fold.push(e);
  }
  expect(fold.needsResync).toBe(false);
  return evs;
};
const notices = (evs: readonly AgEvent[]) => evs.filter((e) => e.type === "ext.anthropic.unparsed");
const frames = (evs: readonly AgEvent[]) => evs.flatMap((e) => (e.type === "ext.anthropic.frame" ? [Reflect.get(e, "frame")] : []));
const progress = (more: Json = {}, usage: Json = {}): Json => system("task_progress", { task_id: "a", description: "d", usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1, ...usage }, ...more });

describe("a member that no list names, in a frame that goes out as it is", () => {
  it("goes out by its name once in a run, at any listed depth, and its content does not", () => {
    const one = progress({ new_member: { secret: "planted" } }, { new_count: 77_123 });
    const evs = run([one, one, progress()]);
    expect(notices(evs)).toMatchObject([{ unit: "member", reason: "unknown", name: "usage.new_count" }, { unit: "member", reason: "unknown", name: "new_member" }]);
    expect(JSON.stringify(evs)).not.toMatch(/planted|77123/);
    expect(frames(evs)).toEqual([progress(), progress(), progress()]);
  });
  it("with carryOriginal it stays in its place in every frame, without known forms of keys, and the notice tells its name alone", () => {
    const one = (note: string): Json => progress({ new_member: { note, said: `it was ${KEY}` } }, { new_count: 1 });
    const evs = run([one("first"), one("second")], { carryOriginal: true });
    expect(frames(evs)).toMatchObject([{ new_member: { note: "first" }, usage: { new_count: 1 } }, { new_member: { note: "second" } }]);
    expect(notices(evs).map((e) => [Reflect.get(e, "name"), Reflect.has(e, "native")])).toEqual([["usage.new_count", false], ["new_member", false]]);
    expect(JSON.stringify(evs)).not.toContain("Zq7");
  });
  it("who began the run, in the note on a result, is a plain value: its text goes out, an object doesn't", () => {
    const call: Json = { type: "assistant", uuid: "u0", session_id: "s1", parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } };
    const note = (run_input: JsonValue): AgEvent[] => run([call, { type: "user", uuid: "u1", session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] }, tool_result_meta: [{ id: "t1", built_in_tool: "Bash", run_input }] }]);
    const meta = (evs: readonly AgEvent[]) => evs.find((e) => e.type === "tool.done")?._meta?.["anthropic/toolResultMeta"];
    expect(meta(note("person_typed"))).toEqual({ id: "t1", built_in_tool: "Bash", run_input: "person_typed" });
    const odd = note({ command: "planted" });
    expect(JSON.stringify(odd)).not.toContain("planted");
    expect(notices(odd)).toMatchObject([{ reason: "malformed", name: expect.stringContaining("run_input") }]);
  });
  it("an object where Claude Code has a plain value today is told as malformed, and does not go out", () => {
    const evs = run([progress({ last_tool_name: { planted: "planted" } })]);
    expect(notices(evs)).toMatchObject([{ reason: "malformed", name: "last_tool_name" }]);
    expect(JSON.stringify(evs)).not.toContain('"planted"');
  });
  it("an own __proto__ goes out nowhere, not by its name either", () => {
    const planted: Json = JSON.parse(JSON.stringify(progress({ planted: 1 })).replace('"planted"', '"__proto__"'));
    expect(Object.hasOwn(planted, "__proto__")).toBe(true);
    expect(run([planted], { carryOriginal: true })).toEqual(run([progress()]));
  });
  it("a name that is no plain word is left out", () => {
    const evs = notices(run([progress({ [`x ${KEY}`]: 1 })]));
    expect(evs).toHaveLength(1);
    expect(JSON.stringify(evs)).not.toContain("Zq7");
  });
});

describe("what a session starts with", () => {
  const init = system("init", { cwd: "/srv/app", tools: ["Bash"], mcp_servers: [{ name: "shop", status: "connected" }], model: "m", permissionMode: "default", slash_commands: ["x"], plugins: [{ name: "p", path: "/srv/p" }], new_member: "planted", plugin_errors: [{ plugin: "p", type: "t", message: `no: ${KEY}` }] });
  it("stays on the server by default, whole", () => {
    expect(run([init, system("commands_changed", { commands: [{ name: "planted" }] }), { type: "rate_limit_event", uuid: "u", session_id: "s1", rate_limit_info: { status: "allowed" } }])).toEqual([]);
    expect(run([init], { carryAccountState: true, carryCost: true, carryDiagnostics: true, carryAgentInstructions: true, carrySummary: true, carryErrorText: true, carryOriginal: true })).toEqual([]);
  });
  it("carryToolList: the tools and the servers, and nothing else, not even another member's name", () => {
    const evs = run([init], { carryToolList: true });
    expect(frames(evs)).toEqual([system("init", { tools: ["Bash"], mcp_servers: [{ name: "shop", status: "connected" }] })]);
    expect(notices(evs)).toEqual([]);
  });
  it("carrySessionSettings: all but the tools and the servers", () => {
    const evs = run([init], { carrySessionSettings: true });
    const [frame] = frames(evs);
    expect(frame).toMatchObject({ cwd: "/srv/app", model: "m", permissionMode: "default", plugins: [{ name: "p", path: "/srv/p" }] });
    expect(frame).not.toHaveProperty("tools");
    expect(frame).not.toHaveProperty("mcp_servers");
    expect(notices(evs)).toMatchObject([{ unit: "member", name: "new_member" }]);
    expect(JSON.stringify(evs)).not.toMatch(/planted|Zq7|no: /);
  });
  it("in a message that Claude Code writes, a new member of the message or of a text goes out by its name", () => {
    const told = (more: Json, part: Json): Json => ({ type: "user", uuid: "u1", session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text: "x", ...part }, { type: "image", source: { data: "y" } }], ...more } });
    const evs = run([told({ new_one: "PLANTED" }, { new_two: "PLANTED" })]);
    expect(notices(evs).map((e) => Reflect.get(e, "name"))).toEqual(["message.new_one", "new_two"]);
    expect(frames(evs)).toEqual([told({}, {})]);
  });
  it("every member that is an object goes out in its real form", () => {
    const whole = system("init", { memory_paths: { auto: "/srv/m", team: "/srv/t" }, plugins: [{ name: "p", path: "/srv/p", version: "1", source: "s" }], plugin_errors: [{ plugin: "p", type: "t", path: "/srv/p" }], agents: ["a"], betas: ["b"], capabilities: ["c"] });
    const evs = run([whole], { carrySessionSettings: true, carryErrorText: true });
    expect([frames(evs), notices(evs)]).toEqual([[whole], []]);
    const told: Json = { type: "user", uuid: "u1", session_id: "s1", parent_tool_use_id: null, isSynthetic: true, message: { role: "user", content: "x" }, hook_feedback: { event: "Stop", text_at: 20 }, origin: { kind: "task-notification", producer: "x" } };
    const user = run([told], { carryAgentInstructions: true });
    expect([frames(user), notices(user)]).toEqual([[told], []]);
  });
  it("carryAccountState: the limits of the account", () => {
    const limits: Json = { type: "rate_limit_event", uuid: "u", session_id: "s1", rate_limit_info: { status: "allowed_warning", utilization: 0.9 } };
    expect(run([limits], { carryAccountState: true })).toMatchObject([{ type: "ext.anthropic.frame", kind: "rate_limit_event", frame: limits }]);
  });
});

describe("every kind of frame that goes out as it is", () => {
  const nested: { readonly [kind: string]: (deep: Json) => Json } = {
    task_progress: (deep) => ({ usage: deep }),
    task_notification: (deep) => ({ usage: deep }),
    task_updated: (deep) => ({ patch: deep }),
    background_tasks_changed: (deep) => ({ tasks: [deep] }),
    files_persisted: (deep) => ({ files: [deep], failed: [deep] }),
    memory_recall: (deep) => ({ memories: [deep] }),
    mirror_error: (deep) => ({ key: deep }),
    init: (deep) => ({ mcp_servers: [deep], plugins: [deep], plugin_errors: [deep] }),
    commands_changed: (deep) => ({ commands: [deep] }),
  };
  const flat = ["status", "hook_progress", "hook_response", "task_started", "notification", "session_writes_lost", "local_command_output", "thinking_tokens", "permission_check_status", "model_refusal_no_fallback"];
  const others = ["auth_status", "tool_use_summary", "prompt_suggestion", "conversation_reset", "command_lifecycle", "rate_limit_event"];
  const everything: ClaudeNormalizerOptions = { carrySessionSettings: true, carryToolList: true, carryAccountState: true, carryDiagnostics: true, carryAgentInstructions: true, carryErrorText: true };
  it.each([...Object.keys(nested), ...flat, ...others])("%s: a planted member goes out by its name alone, on top and at depth", (kind) => {
    const deep = kind === "rate_limit_event" ? { rate_limit_info: { planted_below: "PLANTED" } } : (nested[kind]?.({ planted_below: "PLANTED" }) ?? {});
    const frame: Json = { ...(others.includes(kind) ? { type: kind } : { type: "system", subtype: kind }), uuid: "u1", session_id: "s1", ...deep, planted_on_top: { x: "PLANTED" } };
    const evs = run([frame], everything);
    expect(frames(evs)).toHaveLength(1);
    expect(JSON.stringify(evs)).not.toContain("PLANTED");
    const told = notices(evs).map((e) => String(Reflect.get(e, "name")));
    expect(told).toContain("planted_on_top");
    expect(told.some((name) => name.endsWith(".planted_below"))).toBe(Object.keys(deep).length > 0);
  });
});

it("known forms of keys are removed from every object that goes out beside a message", () => {
  const planted: Json = { later: { said: `it was ${KEY}` }, explanation: `said ${KEY}` };
  const base: Json = { uuid: "u1", session_id: "s1", parent_tool_use_id: null };
  const usage: Json = { input_tokens: 1, output_tokens: 1 };
  const says = (more: Json, message: Json = {}): Json => ({ type: "assistant", ...base, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage, ...message }, ...more });
  const ends = (more: Json = {}): Json => ({ type: "result", subtype: "success", is_error: false, ...base, num_turns: 1, result: "hi", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
  const streamed = (event: Json): Json => ({ type: "stream_event", ...base, event });
  const runs: Json[][] = [
    [says({}, { stop_reason: "refusal", stop_details: { type: "refusal", ...planted } }), ends({ stop_reason: "refusal" })],
    [streamed({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "m", content: [], usage } }), streamed({ type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", ...planted } }, usage }), streamed({ type: "message_stop" }), ends({ stop_reason: "refusal" })],
    [says({ error: "unknown", api_error_params: planted }), ends()],
    [says({}, { diagnostics: planted }), ends()],
    [says({ usage_report: planted, context_usage: planted }), ends()],
    [says({}), ends({ subagent_stats: planted, origin: planted })],
  ];
  const everything: ClaudeNormalizerOptions = { carrySessionSettings: true, carryToolList: true, carryAccountState: true, carryDiagnostics: true, carryAgentInstructions: true, carryErrorText: true, carryCost: true, carryOriginal: true };
  for (const [i, one] of runs.entries()) for (const options of [{}, everything]) expect(JSON.stringify(run(one, options)), String(i)).not.toContain("Zq7");
});

describe("an object that goes out whole beside a message, a tool's result or a run", () => {
  const base: Json = { uuid: "u1", session_id: "s1", parent_tool_use_id: null };
  const counts: Json = { input_tokens: 1, output_tokens: 1 };
  const says = (more: Json = {}, message: Json = {}): Json => ({ type: "assistant", ...base, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: counts, ...message }, ...more });
  const ends = (more: Json = {}): Json => ({ type: "result", subtype: "success", is_error: false, ...base, uuid: "r1", num_turns: 1, result: "hi", stop_reason: "end_turn", usage: counts, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
  const call = says({}, { content: [{ type: "tool_use", id: "t1", name: "Agent", input: {} }], stop_reason: "tool_use" });
  const answers = (more: Json): Json => ({ type: "user", ...base, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }, ...more });
  const WINDOW: Json = { utilization: 1, resetsAt: 2, status: "allowed", surpassedThreshold: 0.5 };
  const USE: Json = { inputTokens: 1, outputTokens: 2, thinkingTokens: 3, contextWindow: 4, maxOutputTokens: 5, canonicalModel: "m", provider: "firstParty", costBasis: "list" };
  /** Each in the full form that the types or Claude Code's own definitions give it, with every member that is an object. */
  const RECORDS: [string, Json, (v: Json) => Json[]][] = [
    ["stop_details", { type: "refusal", category: "cyber", explanation: "x", recommended_model: "m2", fallback_has_prefill_claim: false, resumption: { type: "available" }, fallbacks: [{ model: "m2" }] }, (v) => [says({}, { stop_reason: "refusal", stop_details: v }), ends({ stop_reason: "refusal" })]],
    ["diagnostics", { cache_miss_reason: { type: "tools_changed", cache_missed_input_tokens: 7 } }, (v) => [says({}, { diagnostics: v }), ends()]],
    ["api_error_params", { effort: "high", provider: "bedrock", remedy: "adc", media: "image", rate_limit_info: { status: "rejected", unifiedWindows: { five_hour: WINDOW }, memberSpendLimit: { period: "monthly" } }, body_kind: "html" }, (v) => [says({ error: "unknown", api_error_params: v }), ends()]],
    ["context_usage", { model: "m", total_tokens: 1, raw_max_tokens: 2, percentage: 3, over_limit: { tokens_over: 1, kind: "hard" }, categories: [{ id: "a", name: "A", tokens: 1, kind: "used" }], mcp_tools: [{ name: "t", server_name: "s", tokens: 1 }], memory_files: [{ path: "p", type: "User", tokens: 1 }], agents: [{ agent_type: "a", source: "s", tokens: 1 }], skills: [{ name: "n", source: "s", plugin_name: "p", tokens: 1 }] }, (v) => [says({ context_usage: v }), ends()]],
    ["usage_report", { session: { total_cost_usd: 1, total_duration_ms: 2, model_usage: { "a-model": USE } }, rate_limits: { limits: [{ kind: "k", group: "g", percent: 1, resets_at: "x", scope: { model: { display_name: "M" }, surface: { display_name: "S" } }, severity: "normal", is_active: true }], extra_usage: { is_enabled: true, monthly_limit: 1, used_credits: 1, utilization: 1, currency: "USD" } } }, (v) => [says({ usage_report: v }), ends()]],
    ["subagent_stats", { spawned: 1, requested: { background: 0, foreground: 1, unset: 0 }, started_in_background: 0, by_type: { "my-agent": 1 }, max_depth: 1, spawned_by_subagents: 0, completed: 1, failed: 0, killed: { parent: 0, user: 0, system: 0 }, refused: { depth_limit: 0, concurrency_limit: 0, budget: 0 } }, (v) => [says(), ends({ subagent_stats: v })]],
    ["deferred_tool_use", { id: "t9", name: "mcp__a__b", input: { any: { thing: 1 } } }, (v) => [says(), ends({ deferred_tool_use: v })]],
    ["origin", { kind: "task-notification", producer: "session-task", taskKind: "local_agent", runId: "r" }, (v) => [says(), ends({ origin: v })]],
    ["tool_result_meta", { id: "t1", call_ended: "not_started", input_changed: true, remedy: { kind: "advice", message: "m", details: "d" }, file_refusal: { reason: "too_large", bytes: 5 }, permission_decision: { decision: "accept", source: "config", reason_type: "rule", auto_mode_rule: { list: "allow", name: "n" }, hook_framing: { lead: "l" } }, mcp_server: { name: "shop", source: "user", opens_mcp_app: true }, uploaded_files: ["f1"], parts: [{ kind: "text", length: 2 }] }, (v) => [call, answers({ tool_result_meta: [v] }), ends()]],
    ["tool_use_result", { agentId: "a1", agentType: "helper", status: "completed", modelsUsed: ["m"], toolsUsed: ["Bash"], totalTokens: 1, usage: { ...counts, service_tier: "standard", server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 }, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 }, output_tokens_details: { thinking_tokens: 1 }, iterations: [{ type: "message", model: "m", ...counts, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 } }], fallback_credit: { status: { type: "not_applied", reason: "expired", remove_to_redeem: ["x"] } } }, toolStats: { readCount: 1, frameCount: 1 }, taskCalls: [{ name: "TaskCreate", input: { subject: "s" }, result: "ok" }] }, (v) => [call, answers({ tool_use_result: v }), ends()]],
  ];
  const all: ClaudeNormalizerOptions = { carryAccountState: true, carryToolList: true, carrySessionSettings: true, carryDiagnostics: true, carryCost: true, carryErrorText: true };
  it.each(RECORDS)("%s goes out with every member it has today, and nothing is told", (_, value, stream) => {
    const evs = run(stream(value), all);
    expect(notices(evs)).toEqual([]);
    expect(JSON.stringify(evs)).toContain(JSON.stringify(value));
  });
  it.each(RECORDS)("%s: a new member goes out by its name alone; with carryOriginal in its place", (name, value, stream) => {
    const evs = run(stream({ ...value, new_member: { note: "PLANTED" } }), all);
    expect(notices(evs)).toMatchObject([{ unit: "member", reason: "unknown", name: `${name}.new_member` }]);
    expect(JSON.stringify(evs)).toContain(JSON.stringify(value));
    expect(JSON.stringify(evs)).not.toContain("PLANTED");
    expect(JSON.stringify(run(stream({ ...value, new_member: { note: "PLANTED" } }), { ...all, carryOriginal: true }))).toContain('"new_member":{"note":"PLANTED"}');
  });
});
