// Work that a call started can end after the call's own result. Claude Code says so in a notice that names the call.
import { AgEvent, CARRY_OPTIONS, type JsonValue, Reducer, UnsupportedOptionError } from "@silverprotocol/core";
import { describe, expect, it, vi } from "vitest";
import { type ClaudeNormalizerOptions, createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
let count = 0;
const frame = (type: string, more: Json): Json => ({ type, uuid: `u${++count}`, session_id: "s1", parent_tool_use_id: null, ...more });
const system = (subtype: string, more: Json): Json => frame("system", { subtype, ...more });
const usage = { input_tokens: 1, output_tokens: 1 };
const says = (id: string, content: Json[], more: Json = {}): Json => frame("assistant", { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage }, ...more });
const call = (id: string, name = "Bash"): Json => ({ type: "tool_use", id, name, input: { run_in_background: true } });
const answer = (id: string): Json => frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Command running in background" }] } });
const result = (): Json => frame("result", { subtype: "success", is_error: false, num_turns: 1, result: "x", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] });
const started = (more: Json = {}): Json => system("task_started", { task_id: "k1", tool_use_id: "t1", description: "d", task_type: "local_bash", ...more });
const ended = (status: JsonValue, more: Json = {}): Json => system("task_notification", { task_id: "k1", tool_use_id: "t1", status, output_file: "/tmp/k1.output", summary: "Background command ended", ...more });

function run(frames: readonly Json[], options: ClaudeNormalizerOptions = {}) {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const evs = frames.flatMap((f) => n.push(f));
  const late = evs.filter((e) => e.type === "tool.late.result");
  const rest = n.flush();
  expect(rest.some((e) => e.type === "tool.late.result")).toBe(false);
  const reducer = new Reducer();
  for (const [i, e] of [...evs, ...rest].entries()) {
    expect([e.seq, AgEvent.safeParse(e).success], JSON.stringify(e)).toEqual([i, true]);
    reducer.push(e);
  }
  expect(reducer.needsResync).toBe(false);
  return { evs, late: late.map(({ seq: _, ...e }) => e), fold: reducer.result() };
}
const BACKGROUND = [says("a", [call("t1")]), started(), answer("t1"), result()];

describe("a late result", () => {
  it.each([["completed", "completed"], ["failed", "failed"], ["stopped", "stopped"], ["killed", "stopped"]])("says how the work ended: %s", (native, status) => {
    const { evs, late, fold } = run([...BACKGROUND, ended(native)]);
    expect(late).toEqual([{ type: "tool.late.result", threadId: "s1", toolCallId: "t1", resultMessageId: "t1:result", status }]);
    expect(evs.filter((e) => e.type === "tool.done")).toHaveLength(1);
    // Before the notice itself, which has the words and the path.
    expect(evs.slice(-2).map((e) => e.type)).toEqual(["tool.late.result", "ext.anthropic.frame"]);
    expect(fold.lateResults).toEqual([{ threadId: "s1", toolCallId: "t1", resultMessageId: "t1:result", status }]);
    expect(fold.messages).toEqual(run(BACKGROUND).fold.messages);
  });
  it("has a status that nobody knows as Claude Code said it", () => {
    expect(run([...BACKGROUND, ended("vanished")]).late).toMatchObject([{ status: "unknown", statusRaw: "vanished" }]);
    expect(run([...BACKGROUND, ended(7)]).late).toMatchObject([{ status: "unknown" }]);
  });
  it("finds the call by the task, and names no message for a call of an earlier run", () => {
    const { tool_use_id: _, ...unnamed } = ended("completed");
    expect(run([...BACKGROUND, unnamed]).late).toMatchObject([{ toolCallId: "t1" }]);
    const [late] = run([says("b", [{ type: "text", text: "x" }]), ended("completed")], { threadId: "th" }).late;
    expect(late).toEqual({ type: "tool.late.result", threadId: "th", toolCallId: "t1", status: "completed" });
    const { tool_use_id: __, ...stranger } = ended("completed", { task_id: "k9" });
    expect(run([...BACKGROUND, stranger]).late).toEqual([]);
  });
  it("is not sent while the call has no result yet, nor where the notice closes a subagent's turn", () => {
    expect(run([says("a", [call("t1")]), started(), ended("completed"), answer("t1"), result()]).late).toEqual([]);
    const inside = says("n", [{ type: "text", text: "x" }], { parent_tool_use_id: "t1" });
    const launched = { ...answer("t1"), tool_use_result: { status: "async_launched", isAsync: true, agentId: "k1" } };
    const { late, evs } = run([says("a", [call("t1", "Agent")]), started(), launched, result(), inside, ended("completed")]);
    expect(late).toEqual([]);
    expect(evs.filter((e) => e.type === "subagent.done")).toHaveLength(1);
  });
  it("has the files that a tool's server gave by reference, but none on the server itself", () => {
    const link = { uri: "https://files.example/report.pdf", name: "report.pdf", mimeType: "application/pdf", size: 12 };
    const more = { task_type: "mcp_task", resource_links: [link, { uri: "file:///srv/out.txt", name: "a" }, { uri: "/srv/out.txt", name: "b" }, { uri: "C:\\out.txt", name: "c" }, { uri: 7, name: "d" }, { uri: "app://notes/1", name: "e" }] };
    const { late, fold } = run([...BACKGROUND, ended("completed", more)]);
    const content = [{ type: "resource-link", ...link }, { type: "resource-link", uri: "app://notes/1", name: "e" }];
    expect(late).toEqual([{ type: "tool.late.result", threadId: "s1", toolCallId: "t1", resultMessageId: "t1:result", status: "completed", content }]);
    expect(fold.lateResults).toMatchObject([{ content }]);
    for (const none of [[], [{ uri: "/srv/out.txt", name: "b" }], "x"]) expect(run([...BACKGROUND, ended("completed", { resource_links: none })]).late).toEqual([expect.not.objectContaining({ content: expect.anything() })]);
  });
  it("has every link whose address new URL() can read", () => {
    const links = [{ uri: "https://files.example/a", name: "a" }, { uri: "app://notes/1", name: "b" }];
    const canParse = vi.spyOn(URL, "canParse").mockReturnValue(false);
    try {
      const { late } = run([...BACKGROUND, ended("completed", { resource_links: [...links, { uri: "/srv/out.txt", name: "d" }, { uri: "file:///srv/out.txt", name: "e" }] })]);
      expect(late).toMatchObject([{ content: links.map((link) => ({ type: "resource-link", ...link })) }]);
      expect(JSON.stringify(late)).not.toContain("/srv/");
    } finally {
      canParse.mockRestore();
    }
  });
  describe("a link", () => {
    const every = Object.fromEntries([...CARRY_OPTIONS, "progress", "fileChanges"].map((name) => [name, true]));
    const web = { uri: "https://joe:PLANTED-LOGIN@files.example/a.pdf", name: "a" };
    it.each(["file:///srv/PLANTED", "FILE:/srv/PLANTED", "/srv/PLANTED", "./PLANTED", "C:\\PLANTED", "c:/PLANTED", "\\\\host\\PLANTED"])("to a file on the server goes out in no event by default: %s", (uri) => {
      const allBut = { ...every, carryDiagnostics: false };
      for (const options of [{}, allBut, every]) for (const status of ["completed", "failed"]) {
        const { evs } = run([...BACKGROUND, ended(status, { resource_links: [{ uri, name: "a" }, { uri: "https://files.example/b", name: "b" }] })], options);
        // Only the option for such paths brings it back, and only to the live event.
        expect(evs.filter((e) => JSON.stringify(e).includes("PLANTED")).map((e) => e.type)).toEqual(options === every ? ["ext.anthropic.frame"] : []);
        expect(evs.filter((e) => JSON.stringify(e).includes("https://files.example/b")).map((e) => e.type)).toEqual(["tool.late.result", "ext.anthropic.frame"]);
      }
    });
    it("of work that did not end well has no login, in either event; else it stays as it came", () => {
      for (const status of ["failed", "stopped", "killed", "vanished"]) {
        const text = JSON.stringify(run([...BACKGROUND, ended(status, { resource_links: [web] })], every).evs);
        expect(text).not.toContain("PLANTED-LOGIN");
        expect(text).toContain("files.example/a.pdf");
      }
      const { evs } = run([...BACKGROUND, ended("completed", { resource_links: [web] })]);
      expect(evs.filter((e) => JSON.stringify(e).includes(web.uri))).toHaveLength(2);
    });
  });
  it("is left out with lateResults: false, and nothing else changes", () => {
    const [on, off] = [{}, { lateResults: false }].map((o) => run([...BACKGROUND, ended("completed")], o).evs.map(({ seq: _, ...e }) => JSON.stringify(e).replaceAll(/u\d+/g, "u")));
    expect(off).toEqual(on?.filter((e) => !e.includes("tool.late.result")));
    // @ts-expect-error the types take a boolean only
    expect(() => createClaudeNormalizer({ lateResults: "no" })).toThrow(UnsupportedOptionError);
  });
});
