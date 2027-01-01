// By default a client reads that something failed and its code, not the words
// of Claude Code or the provider. With `carryErrorText` it reads the words,
// without known forms of keys.
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, REQUEST_FAILED, Reducer, TOOL_FAILED, UnsupportedOptionError } from "@silverprotocol/core";
import { CLAUDE_HOST_ERROR_TYPE, createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const KEY = "sk-made-up-0123456789abcdef";
const WORDS = `the reason with ${KEY} in it`;
const CLEANED = "the reason with [removed] in it";
const usage = { input_tokens: 1, output_tokens: 1 };
const frame = (type: string, more: Json): Json => ({ type, uuid: "u1", session_id: "s1", parent_tool_use_id: null, ...more });
const assistant = (id: string, content: JsonValue[], more: Json = {}): Json =>
  frame("assistant", { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage }, ...more });
const text = (t: string): Json => ({ type: "text", text: t });
const call = (id: string, name: string): Json => ({ type: "tool_use", id, name, input: {} });
const returned = (id: string, content: JsonValue, more: Json = {}): Json =>
  frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content }] }, ...more });
const result = (more: Json = {}): Json =>
  frame("result", { subtype: "success", is_error: false, result: "r", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
const task = (subtype: string, id: string, more: Json): Json => frame("system", { subtype, task_id: "k1", tool_use_id: id, ...more });

function run(frames: readonly unknown[], carryErrorText?: boolean) {
  const n = createClaudeNormalizer({ invokeId: "i", ...(carryErrorText !== undefined ? { carryErrorText } : {}) });
  const evs = [...frames.flatMap((f) => n.push(f as JsonValue)), ...n.flush()];
  for (const [at, e] of evs.entries()) expect(AgEvent.safeParse(e).success && e.seq === at, JSON.stringify(e)).toBe(true);
  const fold = new Reducer();
  for (const e of evs) fold.push(e);
  expect(fold.needsResync).toBe(false);
  return { evs, wire: JSON.stringify(evs), stored: JSON.stringify(fold.result()), done: evs.flatMap((e) => (e.type === "tool.done" ? [e] : [])) };
}
/** The run without its words: what must not depend on the option. */
const course = (evs: readonly AgEvent[]) =>
  evs.map((e) => [e.type, "turnId" in e ? e.turnId : "", "code" in e ? e.code : "", "toolCallId" in e ? e.toolCallId : "", JSON.stringify("outcome" in e ? e.outcome : "").replaceAll(/"message":"[^"]*"/g, "")]);

/** Failures as Claude Code reports them, with every copy of the words. */
const FAILURES: { readonly [name: string]: readonly Json[] } = {
  "the request fails": [
    assistant("m1", [text(WORDS)], { error: "authentication_failed", api_error_params: { server_message: WORDS } }),
    result({ is_error: true, result: WORDS }),
  ],
  "the request fails, and Claude Code says so in its own words": [
    assistant("m1", [text(WORDS)], { error: "authentication_failed", api_error_params: { own_words: WORDS } }),
    result({ is_error: true, result: WORDS, api_error_params: { own_words: WORDS } }),
  ],
  "only the result says that the request failed": [result({ is_error: true, result: WORDS })],
  "a run ends early": [assistant("m1", [text("hi")]), result({ subtype: "error_during_execution", is_error: true, errors: [WORDS, WORDS] })],
  "a tool server or a tool of the app fails": [
    assistant("m1", [call("t1", "mcp__shop__pay")]),
    returned("t1", [text(WORDS)], { tool_use_result: `Error: ${WORDS}`, tool_result_meta: [{ id: "t1", remedy: { kind: "advice_to_claude", message: WORDS, details: WORDS } }] }),
    result(),
  ],
  "a failed tool has data too": [
    assistant("m1", [call("t1", "mcp__shop__pay")]),
    frame("user", {
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: WORDS, structuredContent: { why: WORDS } }] },
      tool_use_result: { content: [text(WORDS)], structuredContent: { why: WORDS }, _meta: { "shop/id": 1 } },
    }),
    result(),
  ],
  "a tool that nobody called in this run fails": [returned("t0", WORDS), result()],
  "a subagent's request fails": [
    assistant("m1", [call("t1", "Agent")]),
    task("task_started", "t1", { description: "d", task_type: "local_agent" }),
    task("task_updated", "t1", { patch: { status: "failed", error: `Agent terminated early due to an API error: ${WORDS}` } }),
    task("task_notification", "t1", { status: "failed", summary: `Agent terminated early due to an API error: ${WORDS}`, output_file: "" }),
    returned("t1", `Agent terminated early due to an API error: ${WORDS}`, { tool_result_meta: [{ id: "t1", remedy: { kind: "api_error", message: WORDS, details: WORDS } }] }),
    assistant("m2", [text("done")]),
    result(),
  ],
  "a subagent's request fails, and its result counts as successful": [
    assistant("m1", [call("t1", "Agent")]),
    frame("user", {
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [text(`API Error: 400 ${WORDS}`), text("agentId: a1")] }] },
      tool_use_result: { status: "completed", agentId: "a1", totalTokens: 0, content: [text(`API Error: 400 ${WORDS}`)] },
    }),
    result(),
  ],
  "Claude Code does not run a call": [
    assistant("m1", [call("t1", "Bash")]),
    returned("t1", `<tool_use_error>InputValidationError: ${WORDS}</tool_use_error>`),
    result(),
  ],
  "work beside the conversation fails": [
    assistant("m1", [text("hi")]),
    frame("system", { subtype: "mirror_error", error: WORDS, key: { projectKey: "p", sessionId: "s" } }),
    frame("system", { subtype: "files_persisted", files: [], failed: [{ filename: "f", error: WORDS }], processed_at: "t" }),
    frame("system", { subtype: "status", status: null, compact_result: "failed", compact_error: WORDS }),
    frame("auth_status", { isAuthenticating: false, output: [], error: WORDS }),
    frame("stream_event", { event: { type: "error", error: { type: "api_error", message: WORDS } } }),
    result(),
  ],
};
/** Words of the app, of a person or of a built-in tool. */
const OWN: { readonly [name: string]: readonly Json[] } = {
  "a built-in tool fails": [assistant("m1", [call("t1", "Bash")]), returned("t1", `Exit code 3\n${WORDS}`, { tool_use_result: `Error: Exit code 3\n${WORDS}` }), result()],
  "a command in the background fails": [assistant("m1", [call("t1", "Bash")]), task("task_notification", "t1", { status: "failed", summary: WORDS, output_file: "" }), result()],
  "a person, a rule or a hook refuses a call": [
    assistant("m1", [call("t1", "mcp__shop__pay")]),
    returned("t1", WORDS, { tool_result_meta: [{ id: "t1", non_execution_kind: "permission-rule" }] }),
    result(),
  ],
  "Claude Code gives a notice": [
    assistant("m1", [text("hi")]),
    frame("system", { subtype: "informational", content: WORDS, level: "warning" }),
    frame("system", { subtype: "notification", key: "k", text: WORDS, priority: "low" }),
    frame("system", { subtype: "model_refusal_no_fallback", content: WORDS, api_refusal_explanation: WORDS }),
    result(),
  ],
  "the provider names why it stopped": [assistant("m1", [text("hi")]), result({ stop_reason: WORDS })],
  "a hook prints something": [assistant("m1", [text("hi")]), frame("system", { subtype: "hook_response", hook_id: "h", hook_name: "n", hook_event: "e", output: WORDS, stdout: WORDS, stderr: WORDS, outcome: "success" }), result()],
};

describe("the words of a failure", () => {
  for (const [name, frames] of Object.entries(FAILURES)) {
    it(`${name}: a fixed text by default, the cleaned words with the option, and the same course`, () => {
      const plain = run(frames);
      const carried = run(frames, true);
      expect(plain.wire).not.toContain("the reason");
      expect(plain.stored).not.toContain("the reason");
      expect(plain.wire).toContain("Details are not shown.");
      expect(carried.wire).toContain(CLEANED);
      expect(carried.wire + carried.stored).not.toContain(KEY);
      expect(run(frames, false).wire).toBe(plain.wire);
      expect(course(plain.evs)).toEqual(course(carried.evs));
    });
  }

  for (const [name, frames] of Object.entries(OWN)) {
    it(`${name}: the words stay without the option, cleaned`, () => {
      const plain = run(frames);
      expect(plain.wire).toContain(CLEANED);
      expect(plain.wire + plain.stored).not.toContain(KEY);
      expect(plain.wire).not.toContain("Details are not shown.");
      expect(plain.wire).toBe(run(frames, true).wire);
    });
  }

  it("the code of a failure and its place stay", () => {
    const failed = run(FAILURES["the request fails"] ?? []);
    expect(failed.evs.filter((e) => e.type === "text.delta")).toEqual([expect.objectContaining({ delta: REQUEST_FAILED })]);
    expect(failed.evs.at(-1)).toMatchObject({ type: "turn.error", code: "authentication_failed", message: REQUEST_FAILED });
    const early = run(FAILURES["a run ends early"] ?? []);
    expect(early.evs.at(-1)).toMatchObject({ type: "turn.error", code: "error_during_execution", message: REQUEST_FAILED });
  });

  it("a failed tool keeps its outcome and what the tool says beside its result", () => {
    const { done } = run(FAILURES["a failed tool has data too"] ?? []);
    expect(done).toEqual([expect.objectContaining({ outcome: "error", isError: true, content: [text(TOOL_FAILED)], _meta: { "shop/id": 1 } })]);
    expect(done[0]).not.toHaveProperty("structuredContent");
    const answered = run(FAILURES["a subagent's request fails, and its result counts as successful"] ?? []).done[0];
    expect(answered).toMatchObject({ outcome: "ok", content: [text(REQUEST_FAILED), text("agentId: a1")] });
    expect(run(OWN["a person, a rule or a hook refuses a call"] ?? []).done[0]?.outcome).toBe("denied");
  });

  it("of two results in one message, each is judged by its own tool", () => {
    const both = frame("user", { message: { role: "user", content: ["t1", "t2"].map((id) => ({ type: "tool_result", tool_use_id: id, is_error: true, content: WORDS })) } });
    const { done } = run([assistant("m1", [call("t1", "Bash"), call("t2", "mcp__shop__pay")]), both, result()]);
    expect(done.map((e) => e.content)).toEqual([[text(CLEANED)], [text(TOOL_FAILED)]]);
  });

  it("a code that holds a key is left out", () => {
    const evs = run([result({ is_error: true, result: WORDS, api_error_code: KEY })], true).evs;
    expect(evs.at(-1)).toMatchObject({ type: "turn.error", code: "api_error" });
    const named = run([assistant("m1", [text("x")], { error: KEY }), result({ is_error: true })]).evs;
    expect(named.at(-1)).toMatchObject({ type: "turn.error", code: "unknown" });
  });

  it("what did not fail stays as it is, whatever it holds", () => {
    const frames = [
      assistant("m1", [text(WORDS), call("t1", "Bash")]),
      frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: WORDS }] } }),
      assistant("m2", [call("t2", "Agent")]),
      frame("user", {
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: [text(`API Error: a page about ${WORDS}`)] }] },
        tool_use_result: { status: "completed", agentId: "a1", totalTokens: 9, content: [text(`API Error: a page about ${WORDS}`)] },
      }),
      result({ result: WORDS }),
    ];
    const { wire } = run(frames);
    expect(wire.split(KEY).length).toBeGreaterThan(3);
    expect(wire).toBe(run(frames, true).wire);
  });

  it("the app's own text for a run that threw goes out, cleaned; a thrown error itself has no words", () => {
    const own = run([{ type: CLAUDE_HOST_ERROR_TYPE, code: "run_failed", message: WORDS }]);
    expect(own.evs.at(-1)).toMatchObject({ type: "turn.error", code: "run_failed", message: CLEANED });
    const thrown = Object.assign(new Error(WORDS), { headers: { authorization: `Bearer ${KEY}` } });
    for (const pushed of [thrown, { type: CLAUDE_HOST_ERROR_TYPE, code: "run_failed", message: thrown }, { type: "assistant", error: thrown }]) {
      expect(run([pushed]).wire).not.toContain("the reason");
      expect(run([pushed], true).wire).not.toContain(KEY);
    }
  });

  it("a subagent's result repeats the reason in new words around it: the reason goes, its work stays", () => {
    const reason = `Some new form of 529 ${WORDS}`;
    const frames = [
      assistant("m1", [call("t1", "Agent"), call("t2", "Agent")]),
      frame("assistant", { error: "server_error", parent_tool_use_id: "t1", message: { id: "s1", type: "message", role: "assistant", model: "<synthetic>", content: [text(reason)], stop_reason: null, usage } }),
      task("task_notification", "t2", { status: "failed", summary: `It stopped. ${reason}`, failure: { message: reason, details: "x" }, output_file: "" }),
      ...["t1", "t2"].map((id) => frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [text(`Stopped: ${reason}. Half of the work.`)] }] } })),
      result(),
    ];
    const plain = run(frames);
    expect(plain.wire + plain.stored).not.toContain("the reason");
    expect(plain.done.map((e) => JSON.stringify(e.content))).toEqual(Array(2).fill(JSON.stringify([text(`Stopped: ${REQUEST_FAILED}. Half of the work.`)])));
    const carried = run(frames, true);
    expect(carried.wire + carried.stored).not.toContain(KEY);
    expect(carried.wire).toContain(CLEANED);
  });

  it("only a tool that works on the server itself keeps its words; any other can hand on those of a provider", () => {
    const names = ["WebSearch", "WebFetch", "Skill", "ReadMcpResourceTool", "SomeLaterTool", "Bash", "mcp__shop__pay"];
    const all = (isError: boolean): Json[] => [
      assistant("m1", names.map((name) => call(name, name))),
      ...names.map((id) => frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, ...(isError ? { is_error: true } : {}), content: `Results: ${WORDS}` }] }, tool_use_result: { totalTokens: 3 } })),
      result(),
    ];
    const kept = (isError: boolean, words: string): string[] => run(all(isError)).done.filter((e) => JSON.stringify(e.content).includes(words)).map((e) => String(e.toolCallId));
    expect(kept(false, KEY)).toEqual(["Bash", "mcp__shop__pay"]);
    expect(kept(true, KEY)).toEqual([]);
    expect(kept(true, "the reason")).toEqual(["Bash"]);
  });

  it("a person's own message that the SDK hands back has no event", () => {
    expect(run([frame("user", { isReplay: true, message: { role: "user", content: `Is this right? ${KEY}` } }), result()]).wire).not.toContain("Is this right?");
  });

  it.each([
    ["Read", { file_path: "/tmp/x/tasks/a1b2c3.output" }],
    ["Bash", { command: "tail -n 5 /tmp/x/tasks/a1b2c3.output" }],
    ["Read", { file_path: "/tmp/x/tasks/////a1b2c3.output" }],
    ["Read", { file_path: `/tmp/x/tasks/${"a".repeat(300)}.output` }],
    ["Read", { file_path: `/x/agent-${"a".repeat(300)}.jsonl` }],
    ["Read", { file_path: "C:\\x\\tasks\\a1b2c3.output" }],
    ["Grep", { pattern: "x", path: "/home/app/.claude/projects/p/0f8fad5b-d9cb-469f-a165-70867728950e.jsonl" }],
    ["Read", { file_path: "/home/app/.claude/projects/p/subagents/agent-a1b2.jsonl" }],
  ] as const)("%s reads a file that Claude Code wrote about its own work: %j", (name, input) => {
    const go = (more: Json): Json[] => [
      assistant("m0", [call("t0", "Agent")]),
      task("task_notification", "t0", { status: "failed", summary: `It failed: ${WORDS}`, output_file: "/tmp/x/tasks/a1b2c3.output" }),
      frame("assistant", { error: "server_error", api_error_params: { server_message: WORDS }, message: { id: "m9", type: "message", role: "assistant", model: "<synthetic>", content: [text("Later.")], stop_reason: null, usage } }),
      assistant("m1", [{ type: "tool_use", id: "t1", name, input: more }]),
      frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `1 ${WORDS} 2` }] }, tool_use_result: { file: { content: WORDS } } }),
      result(),
    ];
    const { wire, stored, done } = run(go({ ...input }));
    expect(wire + stored).not.toContain(KEY);
    expect(wire + stored).not.toContain("the reason");
    expect(done.at(-1)?.outcome).toBe("ok");
    expect(JSON.stringify(run(go({ file_path: "/srv/tasks.output" })).done.at(-1))).toContain(KEY);
  });

  it("the time for a message grows with its length and no faster", () => {
    const start = performance.now();
    const base64 = Buffer.from(new Uint8Array(150_000).map((_, i) => (i * 7919 + (i >> 3) * 104729) % 256)).toString("base64");
    for (const content of [base64, ...["agent-", "/tasks/", "a", "/tasks/a.outpu", "agent-a.json"].map((piece) => piece.repeat(200_000 / piece.length))]) {
      run([assistant("m1", [{ type: "tool_use", id: "t1", name: "Write", input: { content } }]), result()]);
    }
    expect(performance.now() - start).toBeLessThan(20_000);
  });

  it("a member that no type declares and that repeats on every piece is read by its value each time", () => {
    const piece = (more: Json): Json => frame("system", { subtype: "a_later_kind", ...more });
    const n = createClaudeNormalizer({ carryOriginal: true });
    const wire = JSON.stringify([piece({ api_message_id: "m1", password: 77_123 }), piece({ api_message_id: "m1", password: 77_123 }), piece({ api_message_id: KEY }), piece({ api_message_id: "m2" })].flatMap((f) => n.push(f)));
    expect(wire.split('"api_message_id":"m1"').length).toBe(3);
    expect(wire).toContain('"api_message_id":"m2"');
    expect(wire).not.toContain(KEY);
    expect(wire).not.toContain("77123");
    expect(wire).not.toContain("password");
  });

  it.each([
    frame("assistant", { error: "unknown", message: { content: [text(WORDS)] }, api_error_params: { server_message: WORDS } }),
    frame("system", { subtype: "some_new_kind", last_error: WORDS, note: "kept", headers: { authorization: KEY } }),
    frame("some_new_type", { status: "failed", message: WORDS, note: "kept" }),
    { type: "assistant", error: { message: WORDS, headers: { authorization: KEY } } },
  ])("a frame nobody can read says nothing of a failure; with the original, only values it had (%#)", (native) => {
    const plain = createClaudeNormalizer().push(native);
    expect(plain).toHaveLength(1);
    expect(Object.keys(plain[0] ?? {}).sort()).toEqual(["name", "reason", "seq", "type", "unit"]);
    for (const carryErrorText of [false, true]) {
      const [e] = createClaudeNormalizer({ carryOriginal: true, carryErrorText }).push(native);
      const wire = JSON.stringify(e);
      for (const gone of [KEY, "the reason", REQUEST_FAILED, "[removed]"]) expect(wire).not.toContain(gone);
      expect(e).toMatchObject({ type: "ext.anthropic.unparsed", partial: true });
      if ("note" in native) expect(wire).toContain('"note":"kept"');
    }
  });

  it("no other copy holds the key", () => {
    const frames = [
      assistant("m1", [call("t1", "Bash"), call("t2", "Bash"), call("t3", "Bash")]),
      frame("system", { subtype: "permission_denied", tool_use_id: "t2", tool_name: "Bash", message: WORDS, decision_reason: WORDS }),
      frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "x", structuredContent: { why: WORDS } }] } }),
      returned("t2", "x"),
      assistant("m2", [text("x")], { error: "invalid_request", api_error: KEY, api_error_code: KEY, api_error_params: { remedy: { text: WORDS } } }),
      result({ subtype: "error_during_execution", is_error: true, errors: [], stop_reason: WORDS, startup_failure_reason: KEY }),
    ];
    const refused = frame("assistant", { error: "invalid_request", message: { id: "m3", type: "message", role: "assistant", model: "m", content: [], stop_reason: "refusal", stop_details: { type: "refusal", explanation: WORDS }, usage } });
    for (const run1 of [run(frames, true), run([refused, result({ is_error: true })], true)]) {
      expect(run1.wire).toContain(CLEANED);
      expect(run1.wire + run1.stored).not.toContain(KEY);
    }
  });

  it("what Claude Code says itself is cleaned, whatever its words and whether or not it counts as a failure", () => {
    const own = (id: string, words: string, more: Json = {}): Json =>
      frame("assistant", { message: { id, type: "message", role: "assistant", model: "<synthetic>", content: [text(words)], stop_reason: null, usage }, ...more });
    const words = `Some new words: ${KEY}`;
    const answer = (id: string, report?: Json): Json =>
      frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [text(words)] }] }, ...(report !== undefined ? { tool_use_result: { ...report, content: [text(words)] } } : {}) });
    for (const frames of [
      [own("m1", words), result({ result: `${words}.` })],
      [result({ result: words })],
      [own("m1", words), assistant("m2", [text("fine")], { parent_tool_use_id: "t9" }), result({ result: words })],
      [assistant("m1", [text(words)], { error: "unknown" }), result({ result: words })],
      [assistant("m1", [text(words)], { local_command_outcome: { kind: "failed" } }), result({ result: words })],
      [answer("t8", { agentId: "a8", totalTokens: 0 }), result()],
      [assistant("m1", [text("fine")]), result(), result({ result: words })],
      [assistant("m1", [call("t1", "Agent"), call("t2", "Task"), call("t3", "TaskOutput")]), answer("t1", { agentId: "a1", totalTokens: 0 }), answer("t2"), answer("t3", { task: { result: words } }), own("m2", words, { parent_tool_use_id: "t1" }), result()],
      [frame("user", { message: { role: "user", content: `This is what was said before. ${words}` } }), frame("user", { message: { role: "user", content: [text(words)] } }), result()],
      [assistant("m1", [call("t1", "Agent")]), task("task_progress", "t1", { summary: words }), task("task_notification", "t1", { status: "completed", summary: words, output_file: "" }), result()],
    ]) {
      const { wire, stored } = run(frames);
      expect(wire).not.toContain(KEY);
      expect(stored).not.toContain(KEY);
    }
  });

  it("what the model or a tool says without a failure is not touched", () => {
    const { done, evs } = run([
      assistant("m1", [text(WORDS), call("t1", "Agent"), call("t2", "Bash")]),
      frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [text(WORDS)] }] }, tool_use_result: { status: "completed", agentId: "a1", totalTokens: 7, content: [text(WORDS)] } }),
      frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: WORDS }] } }),
      assistant("m2", [text(WORDS)]),
      result({ result: WORDS }),
    ]);
    // A subagent's answer can hold the reason of a failure without a mark, so known forms of keys go there too.
    expect(done.map((e) => JSON.stringify(e).includes(KEY))).toEqual([false, true]);
    expect(evs.filter((e) => e.type === "text.delta" && e.delta === WORDS)).toHaveLength(2);
    expect(JSON.stringify(run([assistant("m1", [text("hi")]), result({ result: WORDS })]).evs.at(-1))).toContain(KEY);
  });

  it.each([false, true])("a subagent is stopped after it worked, in a result that counts as successful: only the reason goes (one text: %s)", (inOne) => {
    const why = `Agent terminated early due to an API error: 500 ${WORDS}.\n\nMore ${WORDS}\n\nEverything below is PARTIAL output of the agent.`;
    const content = inOne ? [text(`  ${why}\nThe report follows:\n  Half of the work.`)] : [text(why), text("Half of the work.")];
    const frames = [
      assistant("m1", [call("t1", "Agent")]),
      frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content }] }, tool_use_result: { status: "completed", agentId: "a1", totalTokens: 9, content } }),
      result(),
    ];
    const plain = run(frames);
    expect(plain.wire + plain.stored).not.toContain("the reason");
    expect(plain.wire).toContain(REQUEST_FAILED);
    const carried = run(frames, true);
    expect(carried.wire).toContain(CLEANED);
    expect(carried.wire + carried.stored).not.toContain(KEY);
    for (const { wire, done } of [plain, carried]) {
      expect(wire).toContain("Half of the work.");
      expect(done[0]?.outcome).toBe("ok");
    }
  });

  it.each([
    ["a mark", { local_command_source: `<local-command-stderr>${WORDS}</local-command-stderr>`, local_command_outcome: { kind: "failed" } }, WORDS],
    ["no mark", {}, `Error during compaction: ${WORDS}`],
  ] as const)("a slash command fails, in a message with %s", (_, more, words) => {
    const said = frame("assistant", { message: { id: "m1", type: "message", role: "assistant", model: "<synthetic>", content: [text(words)], stop_reason: null, usage }, ...more });
    const frames = [said, result({ result: words, local_command: "compact" }), result({ result: "fine" })];
    for (const carry of [false, true]) {
      const { wire, stored } = run(frames, carry);
      expect(wire + stored).not.toContain(KEY);
      if (!carry) expect(wire + stored).not.toContain("the reason");
      expect(wire).toContain("fine");
    }
  });

  it("a slash command that worked keeps its text", () => {
    const frames = [assistant("m1", [text(WORDS)], { local_command_source: `<local-command-stdout>${WORDS}</local-command-stdout>`, local_command_outcome: { kind: "ok" } }), result({ result: WORDS, local_command: "context" })];
    expect(run(frames).wire).toContain(KEY);
  });

  it("a member that no type declares is cleaned wherever it stands", () => {
    const x: Json = { failure: { message: WORDS, details: WORDS }, note: KEY, error_details: WORDS, api_error: WORDS, api_error_params: { why: KEY }, tool_result_meta: KEY, local_command_source: KEY };
    const frames = [
      assistant("m1", [call("t1", "Agent"), text("hi")], x),
      frame("assistant", { message: { id: "m9", type: "message", role: "assistant", model: "m", content: [{ type: "thinking", thinking: "t", signature: "s" }], stop_reason: null, usage, diagnostics: { cache_miss_reason: { type: "k", ...x } } } }),
      ...["thinking_tokens", "status", "notification", "memory_recall", "hook_response", "local_command_output", "mirror_error", "session_writes_lost", "files_persisted"].map((subtype) => frame("system", { subtype, ...x })),
      task("task_started", "t1", { ...x, prompt: "p" }),
      task("task_progress", "t1", { ...x, usage: x }),
      task("task_updated", "t1", { ...x, patch: { status: "failed", ...x } }),
      frame("system", { subtype: "background_tasks_changed", tasks: [{ task_id: "k1", ...x }], ...x }),
      task("task_notification", "t1", { status: "failed", summary: WORDS, output_file: "", usage: x, ...x }),
      frame("auth_status", { isAuthenticating: false, output: [], ...x }),
      frame("tool_use_summary", { summary: "s", preceding_tool_use_ids: [], ...x }),
      returned("t1", "x", { tool_use_result: { status: "failed", ...x }, tool_result_meta: [{ id: "t1", remedy: { kind: "k", message: "m", ...x }, ...x }] }),
      assistant("m2", [call("t2", "Agent"), call("t3", "Read")]),
      frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "fine" }] }, tool_use_result: { status: "completed", agentId: "a", content: [], usage: x, ...x } }),
      frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t3", content: "fine" }] }, tool_result_meta: [{ id: "t3", permission_decision: { decision: "allow", ...x }, ...x }] }),
      frame("user", { message: { role: "user", content: [{ type: "text", text: "more", ...x }] }, ...x }),
      result({ origin: { kind: "k", ...x }, subagent_stats: { spawned: 1, refused: x }, deferred_tool_use: { id: "d", name: "n", input: {}, ...x }, ...x }),
    ];
    for (const carry of [false, true]) {
      const { wire, stored } = run(frames, carry);
      expect(wire + stored).not.toContain(KEY);
      if (!carry) expect(wire + stored).not.toContain("the reason");
      expect(wire).toContain('"spawned":1');
    }
  });

  it("a declared member of a message that tells of no failure is not touched", () => {
    const frames = [assistant("m1", [call("t1", "Agent")]), task("task_started", "t1", { prompt: WORDS, description: WORDS }), result({ deferred_tool_use: { id: "d", name: "n", input: { text: WORDS } } })];
    expect(run(frames).wire.split(KEY).length).toBeGreaterThan(3);
  });

  it("a payment that is due has the code of a billing failure, from the message or from the result alone", () => {
    const due: Json = { is_error: true, result: WORDS, api_error_status: 402 };
    expect(run([assistant("m1", [text(WORDS)], { error: "unknown", api_error_status: 402 }), result(due)]).evs.at(-1)).toMatchObject({ code: "billing_error", retriable: false });
    expect(run([result(due)]).evs.at(-1)).toMatchObject({ code: "billing_error", retriable: false });
    expect(run([assistant("m1", [text(WORDS)], { error: "unknown", api_error_status: 400 }), result({ ...due, api_error_status: 400 })]).evs.at(-1)).toMatchObject({ code: "unknown" });
  });

  it("a second copy of a failed tool's text goes out cleaned or not at all, also where the frame goes out whole", () => {
    const copies = { "word for word": `Error: ${WORDS}`, "in other words": `It failed: ${WORDS}` };
    for (const [name, copy] of Object.entries(copies)) for (const didRun of [true, false]) for (const tool of ["Bash", "mcp__s__t"]) for (let i = 0; i < 4; i++) {
      const n = createClaudeNormalizer({ carryErrorText: (i & 1) > 0, carryOriginal: (i & 2) > 0 });
      const failed = returned("t1", WORDS, { tool_use_result: copy, ...(didRun ? {} : { tool_result_meta: [{ id: "t1", non_execution_kind: "user-rejected" }] }) });
      const out = JSON.stringify([assistant("m1", [call("t1", tool)]), failed].flatMap((f) => n.push(f)).concat(n.flush()));
      expect(out, name).not.toContain(KEY);
      // The stream ended while the refusal was held: its frame goes out, with the copy where the original is asked for.
      expect(out.includes("It failed: ") || out.includes(`Error: ${CLEANED}`), `${name} ${didRun} ${i}`).toBe(!didRun && (i & 2) > 0);
    }
  });

  it("the frames the app pushed are not changed", () => {
    const frames = FAILURES["a tool server or a tool of the app fails"] ?? [];
    const before = JSON.stringify(frames);
    run(frames);
    expect(JSON.stringify(frames)).toBe(before);
  });

  it("anything but true, false or nothing is refused when the normalizer is made", () => {
    for (const value of ["true", 1, null, {}]) {
      const options: object = { carryErrorText: value };
      expect(() => createClaudeNormalizer(options)).toThrow(UnsupportedOptionError);
    }
  });
});
