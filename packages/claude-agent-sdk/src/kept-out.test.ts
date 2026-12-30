// What stays on the server unless the app turns it on, each with its own option.
import { describe, expect, it } from "vitest";
import { AgEvent, CARRY_OPTIONS, type CarryOption, type JsonValue, UnsupportedOptionError } from "@silverprotocol/core";
import { type ClaudeNormalizerOptions, createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const usage = { input_tokens: 1, output_tokens: 1 };
const frame = (type: string, more: Json): Json => ({ type, uuid: "u1", session_id: "s1", parent_tool_use_id: null, ...more });
const assistant = (id: string, content: JsonValue[], more: Json = {}, message: Json = {}): Json =>
  frame("assistant", { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage, ...message }, ...more });
const text = (t: string): Json => ({ type: "text", text: t });
const call = (id: string, name: string): Json => ({ type: "tool_use", id, name, input: {} });
const system = (subtype: string, more: Json): Json => frame("system", { subtype, ...more });
const answer = (id: string, content: JsonValue, more: Json = {}, block: Json = {}): Json =>
  frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...block }] }, ...more });
const result = (more: Json = {}): Json =>
  frame("result", {
    subtype: "success", is_error: false, result: "r", stop_reason: "end_turn", usage, total_cost_usd: 0.125, permission_denials: [],
    modelUsage: { m: { inputTokens: 1, outputTokens: 1, costUSD: 0.125, costBasis: "list", canonicalModel: "m", cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0 } }, ...more,
  });

function run(frames: readonly Json[], options: ClaudeNormalizerOptions = {}) {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  for (const [at, e] of evs.entries()) expect(AgEvent.safeParse(e).success && e.seq === at, JSON.stringify(e)).toBe(true);
  return { evs, wire: JSON.stringify(evs) };
}

const PATH = "/srv/app/.claude/tasks/a1.output";
const context: Json = { model: "m", total_tokens: 5, raw_max_tokens: 9, percentage: 1, categories: [{ name: "Messages", tokens: 5, kind: "used" }], mcp_tools: [{ name: "mcp__shop__pay", server_name: "shop", tokens: 1 }], memory_files: [{ path: "/srv/app/CLAUDE.md", type: "Project", tokens: 1 }], agents: [{ agent_type: "checker", source: "app", tokens: 1 }] };
const report: Json = { session: { total_cost_usd: 0.5, total_duration_ms: 3, model_usage: { m: { costUSD: 0.5, inputTokens: 1 } } }, rate_limits: { limits: [{ kind: "five_hour", percent: 83, resets_at: null }], extra_usage: { is_enabled: true, used_credits: 7, currency: "USD", utilization: 4 } } };
const blocked = (command: string): Json[] => {
  const words = `PreToolUse:Bash hook error: [${command}]: not on Fridays`;
  return [assistant("m1", [call("t1", "Bash")]), answer("t1", words, { tool_use_result: `Error: ${words}`, tool_result_meta: [{ id: "t1", non_execution_kind: "permission-rule", refused_by: "hook" }] }, { is_error: true }), result()];
};

/** For each option: frames, what they hold of that kind, and what stays in any case. */
const KINDS: { readonly [option in Exclude<CarryOption, "carryOriginal" | "carryErrorText" | "carryDocumentAddress">]: { frames: readonly Json[]; out: readonly string[]; stays: readonly string[] } } = {
  carryCost: { frames: [assistant("m1", [text("hi")]), result(), assistant("m2", [text("more")]), result({ total_cost_usd: 0.25 })], out: ["0.125", "0.25", "cost"], stays: ['"inputTokens":1', "canonicalModel", '"byModel":{"m":'] },
  carryAccountState: { frames: [assistant("m1", [text("used 5")], { usage_report: report }), result()], out: ["five_hour", "utilization"], stays: ["used 5"] },
  carryToolList: { frames: [assistant("m1", [text("shown")], { context_usage: context }), result()], out: ["mcp__shop__pay"], stays: ["shown", "raw_max_tokens", "Messages"] },
  carrySessionSettings: { frames: [assistant("m1", [text("shown")], { context_usage: context }), system("status", { status: "requesting", permissionMode: "plan" }), result()], out: ["/srv/app/CLAUDE.md", "checker", "permissionMode"], stays: ["shown", "raw_max_tokens", '"status":"requesting"'] },
  carryAgentInstructions: { frames: blocked("check --strict /srv/rules"), out: ["check --strict", "/srv/rules"], stays: ["PreToolUse:Bash hook error: ", "not on Fridays"] },
  carrySummary: {
    frames: [assistant("m1", [{ type: "compaction", content: "the API's summary" }, text("hi")]), result(), system("compact_boundary", { compact_metadata: { trigger: "auto", pre_tokens: 9 } }), { ...assistant("m2", []), type: "user", isSynthetic: true, message: { role: "user", content: "Claude Code's summary" } }],
    out: ["the API's summary", "Claude Code's summary"],
    stays: ["hi", '"type":"compaction"', '"isSynthetic":true'],
  },
  carryDiagnostics: {
    frames: [
      assistant("m1", [text("hi"), call("t1", "Agent")], {}, { diagnostics: { cache_miss_reason: { type: "system_changed" } } }),
      answer("t1", [text(`Started.\noutput_file: ${PATH}\nGo on.`)], { tool_use_result: { status: "async_launched", agentId: "a1", outputFile: PATH, canReadOutputFile: true } }),
      system("task_notification", { task_id: "a1", tool_use_id: "t1", status: "completed", summary: "done well", output_file: PATH }),
      system("memory_recall", { mode: "m", memories: [{ path: "/srv/app/notes.md", scope: "s", content: "a note" }] }),
      system("mirror_error", { error: "x", key: { projectKey: "-srv-app", sessionId: "s1", subpath: "sub/a.jsonl" } }),
      result(),
    ],
    out: [PATH, "canReadOutputFile", "system_changed", "/srv/app/notes.md", "-srv-app", "sub/a.jsonl"],
    stays: ["Go on.", "done well", "a note", '"agentId":"a1"'],
  },
};

describe("what stays on the server unless the app turns it on", () => {
  it.each(Object.entries(KINDS))("%s", (option, { frames, out, stays }) => {
    const off = run(frames);
    const on = run(frames, { [option]: true });
    for (const s of out) {
      expect(off.wire, s).not.toContain(s);
      expect(on.wire, s).toContain(s);
    }
    for (const s of stays) for (const { wire } of [off, on]) expect(wire, s).toContain(s);
    expect(off.evs.map((e) => e.type)).toEqual(on.evs.map((e) => e.type));
    const others = Object.fromEntries(CARRY_OPTIONS.filter((o) => o !== option).map((o) => [o, true]));
    for (const s of out) expect(run(frames, others).wire, s).not.toContain(s);
  });

  it("the report on usage goes out without money unless the cost is on too", () => {
    const frames = [assistant("m1", [text("used 5")], { usage_report: report }), result()];
    const { wire } = run(frames, { carryAccountState: true });
    expect(wire).toContain("five_hour");
    for (const s of ["cost", "used_credits", "currency", "0.5"]) expect(wire, s).not.toContain(s);
    expect(run(frames, { carryAccountState: true, carryCost: true }).wire).toContain('"used_credits":7');
  });

  it("a status that says only the mode has no event, and any other has one", () => {
    const status = (more: Json): number => run([assistant("m1", [text("hi")]), system("status", more), result()]).evs.filter((e) => e.type === "ext.anthropic.frame").length;
    expect(status({ status: null, permissionMode: "plan" })).toBe(0);
    expect(status({ status: null })).toBe(1);
    expect(status({ status: null, compact_result: "failed", permissionMode: "plan" })).toBe(1);
  });

  it("a hook's command that holds the sign for its end goes whole", () => {
    const { wire } = run(blocked("test [ -f a ]: b && echo secret-word"));
    expect(wire).not.toContain("secret-word");
    expect(wire).toContain("not on Fridays");
  });

  it("the same words from a tool, without a hook, stay", () => {
    const words = "PreToolUse:Bash hook error: [make]: failed";
    expect(run([assistant("m1", [call("t1", "Bash")]), answer("t1", words), result()]).wire).toContain(words);
  });

  it("a run that never reached a model closes the same with and without the cost", () => {
    const nothing = result({ subtype: "error_during_execution", is_error: true, errors: ["x"], usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0 });
    const kinds = (o: ClaudeNormalizerOptions) => run([nothing], o).evs.map((e) => [e.type, "code" in e ? e.code : "", "retriable" in e ? e.retriable : ""]);
    expect(kinds({})).toEqual(kinds({ carryCost: true }));
  });

  it("refuses a value that is not true or false, and a misspelt name", () => {
    for (const bad of [{ carryCost: "false" }, { carryCost: null }, { carryCosts: true }]) expect(() => Reflect.apply(createClaudeNormalizer, undefined, [bad])).toThrow(UnsupportedOptionError);
    expect(() => createClaudeNormalizer({ carryOriginal: false, carryCost: undefined })).not.toThrow();
  });
});

describe("permissionMode", () => {
  const init = { type: "system", subtype: "init", uuid: "u1", session_id: "s1", cwd: "/srv/app", tools: ["Bash"], model: "m", permissionMode: "default" };
  const change = { type: "system", subtype: "status", uuid: "u2", session_id: "s1", status: null, permissionMode: "plan" };
  const sent = (options: ClaudeNormalizerOptions) => { const n = createClaudeNormalizer(options); return [init, change].flatMap((native) => n.push(native)); };
  it("sends the mode and its changes, and nothing else of the session", () => {
    expect(sent({})).toEqual([]);
    expect(sent({ permissionMode: false })).toEqual([]);
    expect(sent({ permissionMode: true })).toEqual([
      { type: "ext.anthropic.frame", seq: 0, kind: "init", frame: { type: "system", subtype: "init", uuid: "u1", session_id: "s1", permissionMode: "default" } },
      { type: "ext.anthropic.frame", seq: 1, kind: "status", frame: change },
    ]);
    expect(sent({ carrySessionSettings: true, permissionMode: true })).toEqual(sent({ carrySessionSettings: true }));
  });
  it("takes a boolean only", () => {
    for (const value of ["true", 1, null]) expect(() => createClaudeNormalizer(JSON.parse(JSON.stringify({ permissionMode: value })))).toThrow(UnsupportedOptionError);
  });
});
