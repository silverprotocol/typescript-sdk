// An app's hook can put any value in the place of a tool's result, and Claude Code hands it on as it is.
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const frame = (type: string, uuid: string, more: Json): Json => ({ type, uuid, session_id: "s1", parent_tool_use_id: null, ...more });
const usage = { input_tokens: 1, output_tokens: 1 };
const call = frame("assistant", "u1", { message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id: "t1", name: "mcp__s__get", input: {} }], stop_reason: null, usage } });
const answer = (content: JsonValue, more: Json = {}): Json => frame("user", "a1", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content, ...more }] }, tool_use_result: { content, structuredContentOmitted: true } });

function run(content: JsonValue, more: Json = {}) {
  const n = createClaudeNormalizer({ invokeId: "i" });
  const evs = [call, answer(content, more)].flatMap((f) => n.push(f)).concat(n.flush());
  const reducer = new Reducer();
  for (const e of evs) {
    expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
    reducer.push(e);
  }
  expect(reducer.needsResync).toBe(false);
  expect(evs.filter((e) => e.type === "error")).toEqual([]);
  return evs.flatMap((e) => (e.type === "tool.done" ? [{ outcome: e.outcome, content: e.content }] : []));
}
const raw = (value: JsonValue) => ({ type: "provider-raw", vendor: "anthropic", raw: value });

describe("a tool's result of a form that the types don't know", () => {
  it.each<[string, JsonValue, unknown[]]>([
    ["an object", { a: 1 }, [raw({ a: 1 })]],
    ["a number", 5, [raw(5)]],
    ["false", false, [raw(false)]],
    ["null", null, [raw(null)]],
    ["a single part", { type: "text", text: "x" }, [{ type: "text", text: "x" }]],
    ["a list that holds no parts", ["x", null, 5, { type: "text", text: "y" }], [raw("x"), raw(null), raw(5), { type: "text", text: "y" }]],
  ])("closes its call and goes out: %s", (_, content, expected) => {
    expect(run(content)).toEqual([{ outcome: "ok", content: expected }]);
  });
  it.each<[string, JsonValue]>([["an object", { a: "WORDS" }], ["a number", 5], ["null", null], ["a list", ["WORDS"]], ["a list of objects", [{ a: "WORDS" }]]])("closes its call when it failed, without its words: %s", (_, content) => {
    const done = run(content, { is_error: true });
    expect(done.map((d) => d.outcome)).toEqual(["error"]);
    expect(JSON.stringify(done)).not.toContain("WORDS");
  });
});
