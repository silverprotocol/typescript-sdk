// The option `fileChanges`: which lines an Edit or a Write changed, beside its result.
import { AgEvent, type JsonValue, Reducer, UnsupportedOptionError } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudeNormalizerOptions, createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const frame = (type: string, uuid: string, more: Json): Json => ({ type, uuid, session_id: "s1", parent_tool_use_id: null, ...more });
const usage = { input_tokens: 1, output_tokens: 1 };
const call = (id: string, name: string): Json => frame("assistant", `u-${id}`, { message: { id: `m-${id}`, type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id, name, input: {} }], stop_reason: null, usage } });
const part = (id: string, more: Json = {}): Json => ({ type: "tool_result", tool_use_id: id, content: "The file has been updated.", ...more });
const answer = (parts: Json[], data: JsonValue): Json => frame("user", "a1", { message: { role: "user", content: parts }, tool_use_result: data });
const PATCH: Json[] = [{ oldStart: 8, oldLines: 3, newStart: 8, newLines: 4, lines: [" before", "-ten", "+TEN", "+more", " after"] }];
const edit = (more: Json = {}): Json => ({ filePath: "/srv/a.txt", oldString: "ten", newString: "TEN\nmore", originalFile: "OLD FILE", structuredPatch: PATCH, userModified: false, replaceAll: false, ...more });

function run(frames: readonly Json[], options: ClaudeNormalizerOptions = { fileChanges: true }) {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  for (const e of evs) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
  return evs;
}
const changes = (evs: readonly AgEvent[]) => evs.flatMap((e) => (e.type === "tool.done" ? [e._meta?.["anthropic/fileChange"]] : []));
const of = (data: JsonValue, options?: ClaudeNormalizerOptions) => changes(run([call("t1", "Edit"), answer([part("t1")], data)], options));

describe("the option fileChanges", () => {
  it("sends the changed lines with their numbers and the lines around them, and nothing else of the data", () => {
    const evs = run([call("t1", "Edit"), answer([part("t1")], edit())]);
    expect(changes(evs)).toEqual([{ patch: PATCH }]);
    expect(JSON.stringify(evs)).not.toMatch(/OLD FILE|originalFile|userModified/);
  });
  it("is off when left out: the events are those without the data", () => {
    const plain = [call("t1", "Edit"), answer([part("t1")], "updated")];
    for (const options of [{}, { fileChanges: false }, { fileChanges: undefined }]) expect(run([call("t1", "Edit"), answer([part("t1")], edit())], options)).toEqual(run(plain, options));
  });
  it("is on the block that a client folds", () => {
    const reducer = new Reducer();
    for (const e of run([call("t1", "Edit"), answer([part("t1")], edit())])) reducer.push(e);
    expect(reducer.needsResync).toBe(false);
    expect(JSON.stringify(reducer.result())).toContain('"anthropic/fileChange":{"patch":[{"oldStart":8');
  });
  it("needs no call before the result, as after a restart", () => {
    expect(changes(run([answer([part("t1")], edit())]))).toEqual([{ patch: PATCH }]);
  });
  it("leaves out a change of more than 64 KB and tells its size in bytes", () => {
    const sized = (bytes: number, sign = "x"): Json[] => {
      const empty = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["+"] }];
      const left = bytes - JSON.stringify(empty).length;
      return [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["+" + sign.repeat(left / new TextEncoder().encode(sign).length)] }];
    };
    expect(of(edit({ structuredPatch: sized(65536) }))).toEqual([{ patch: sized(65536) }]);
    expect(of(edit({ structuredPatch: sized(65537) }))).toEqual([{ omittedBytes: 65537 }]);
    // Bytes, not characters.
    const wide = sized(65538, "é");
    expect(of(edit({ structuredPatch: wide }))).toEqual([{ omittedBytes: new TextEncoder().encode(JSON.stringify(wide)).length }]);
  });
  it("says nothing for a new file, a write that changed nothing, and an edit held for a review", () => {
    expect(of({ type: "create", filePath: "/srv/new.txt", content: "a", structuredPatch: [], originalFile: null })).toEqual([undefined]);
    expect(of({ type: "update", filePath: "/srv/a.txt", content: "a", structuredPatch: [], originalFile: "a" })).toEqual([undefined]);
    expect(of(edit({ staged: true }))).toEqual([undefined]);
  });
  it("says nothing for a failed call, and nothing where a message has more than one result", () => {
    expect(changes(run([call("t1", "Edit"), answer([part("t1", { is_error: true })], edit())]))).toEqual([undefined]);
    expect(changes(run([call("t1", "Edit"), call("t2", "Edit"), answer([part("t1"), part("t2")], edit())]))).toEqual([undefined, undefined]);
  });
  it("takes nothing from a tool of an MCP server", () => {
    const data = { content: "x", structuredContent: edit(), _meta: { "anthropic/fileChange": { patch: PATCH }, "app/own": 1 } };
    const evs = run([call("t1", "mcp__s__Edit"), answer([part("t1")], data)]);
    expect(evs.flatMap((e) => (e.type === "tool.done" ? [e._meta] : []))).toEqual([{ "app/own": 1 }]);
    // Also if its data ever stood where Claude Code's own does.
    expect(changes(run([call("t1", "mcp__s__Edit"), answer([part("t1")], edit())]))).toEqual([undefined]);
  });
  it("tells a change that it can't read by its name alone, also with carryOriginal, and the result stays", () => {
    const broken: JsonValue[] = ["x", { 0: PATCH[0] ?? null }, ["x"], [{ ...PATCH[0], lines: "x" }], [{ ...PATCH[0], lines: [1] }], [{ ...PATCH[0], oldStart: "8" }], [{ ...PATCH[0], newLines: -1 }]];
    for (const structuredPatch of broken) {
      const evs = run([call("t1", "Edit"), answer([part("t1")], edit({ structuredPatch }))], { fileChanges: true, carryOriginal: true });
      expect(changes(evs)).toEqual([undefined]);
      const notices = evs.filter((e) => e.type === "ext.anthropic.unparsed");
      expect(notices).toEqual([expect.objectContaining({ unit: "member", reason: "malformed", name: "structuredPatch" })]);
      expect(JSON.stringify(evs)).not.toMatch(/OLD FILE/);
    }
  });
  it("counts what goes out: a member that it doesn't know makes no change too large", () => {
    expect(of(edit({ structuredPatch: [{ ...PATCH[0], later: "x".repeat(70_000) }] }))).toEqual([{ patch: PATCH }]);
  });
  it("tells a member that it doesn't know by its name", () => {
    const evs = run([call("t1", "Edit"), answer([part("t1")], edit({ structuredPatch: [{ ...PATCH[0], author: "SOMEBODY" }] }))]);
    expect(changes(evs)).toEqual([{ patch: PATCH }]);
    expect(evs.flatMap((e) => (e.type === "ext.anthropic.unparsed" ? [Reflect.get(e, "name")] : []))).toEqual(["structuredPatch.author"]);
    expect(JSON.stringify(evs)).not.toContain("SOMEBODY");
  });
  it("is turned on by the app's own word alone, not by an inherited value", () => {
    const frames = [call("t1", "Edit"), answer([part("t1")], edit())];
    Object.defineProperty(Object.prototype, "fileChanges", { value: true, configurable: true });
    try {
      expect(changes(run(frames, {}))).toEqual([undefined]);
      expect(changes(run(frames, { fileChanges: false }))).toEqual([undefined]);
    } finally {
      Reflect.deleteProperty(Object.prototype, "fileChanges");
    }
    expect(changes(run(frames, { fileChanges: true }))).toEqual([{ patch: PATCH }]);
  });
  it("takes true or false only", () => {
    // @ts-expect-error the types take a boolean only
    for (const v of ["false", 0, null]) expect(() => createClaudeNormalizer({ fileChanges: v })).toThrow(UnsupportedOptionError);
  });
  it("tells an app that misspelt its name", () => {
    for (const name of ["fileChange", "filechanges", "file_changes"]) expect(() => createClaudeNormalizer({ [name]: true })).toThrow(/fileChanges/);
  });
});
