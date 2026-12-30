// The data of a tool's result is copied once for the event, not twice, and no event shares an object with what the app or the package keeps.
import { JsonValue } from "@silverprotocol/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClaudeNormalizer } from "./index.js";

const usage = { input_tokens: 1, output_tokens: 1 };
const base = { session_id: "s", parent_tool_use_id: null };
const called = { type: "assistant", uuid: "u1", ...base, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id: "t1", name: "mcp__a__b", input: {} }], stop_reason: null, usage } };
const answered = (structuredContent: object, more: object = {}) => ({ type: "user", uuid: "u2", ...base, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", ...more }] }, tool_use_result: { content: "ok", structuredContent } });
const done = (native: object) => {
  const n = createClaudeNormalizer({ invokeId: "i", carryErrorText: true });
  n.push(called);
  return n.push(native).find((e) => e.type === "tool.done");
};
afterEach(() => vi.restoreAllMocks());

describe("the structured content of a result", () => {
  it("is not read through the schema a second time", () => {
    const read = vi.spyOn(JsonValue, "parse");
    expect(done(answered({ rows: [{ id: 1 }] }))).toMatchObject({ structuredContent: { rows: [{ id: 1 }] } });
    expect(read.mock.calls.filter(([v]) => JSON.stringify(v)?.includes('"rows"'))).toEqual([]);
  });
  it("shares nothing with the app's own object, and has no `__proto__` member", () => {
    const own = { rows: [{ id: 1 }] };
    const event = done(answered(own));
    own.rows.push({ id: 2 });
    expect(event).toMatchObject({ structuredContent: { rows: [{ id: 1 }] } });
    const planted: object = JSON.parse('{"a":1,"__proto__":{"b":2},"c":{"__proto__":{"d":3}}}');
    expect(JSON.stringify(done(answered(planted)))).toContain('"structuredContent":{"a":1,"c":{}}');
  });
  it("of a failed result stays a copy", () => {
    const read = vi.spyOn(JsonValue, "parse");
    done(answered({ rows: [{ id: 1 }] }, { is_error: true }));
    expect(read.mock.calls.some(([v]) => JSON.stringify(v)?.startsWith('{"rows"'))).toBe(true);
  });
});
