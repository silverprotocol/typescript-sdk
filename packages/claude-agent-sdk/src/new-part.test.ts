// A part of a tool's result of a kind that this version doesn't know: what a tool gives is content, what Claude Code fills is told by its name.
import { type AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const usage = { input_tokens: 1, output_tokens: 1 };
const frame = (type: string, more: Json): Json => ({ type, uuid: `u-${type}`, session_id: "s1", parent_tool_use_id: null, ...more });
const PART = { type: "hologram", shape: "PLANTED" };
const result = (id: string): Json => frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "Here." }, PART] }] } });
const call = (id: string, name: string): Json => frame("assistant", { message: { id: `m-${id}`, type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id, name, input: {} }], stop_reason: null, usage } });
/** The session's opening message: whose server is whose. */
const opens = (...list: Json[]): Json => frame("system", { subtype: "init", mcp_servers: list });
const SHOP = opens({ name: "app", status: "connected", source: "sdk" }, { name: "shop", status: "connected", source: "dynamic" });
const ends = frame("result", { subtype: "success", is_error: false, num_turns: 1, result: "", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] });
function content(frames: readonly Json[], options: { carryOriginal?: boolean } = {}): unknown {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const events: AgEvent[] = [...frames.flatMap((one) => n.push(one)), ...n.flush()];
  const reducer = new Reducer();
  for (const one of events) reducer.push(one);
  expect(reducer.needsResync).toBe(false);
  return events.flatMap((e) => (e.type === "tool.done" ? [e.content] : [])).at(-1);
}
const WHOLE = { type: "provider-raw", vendor: "anthropic", raw: PART };

const KEYED = { type: "hologram", note: "key sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE1234567890", password: "PLANTED", deep: [{ shape: "round", error: "The projector is off." }] };
const withKey: Json = { ...result("t1"), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [KEYED] }] } };

describe("a part of a new kind in a tool's result", () => {
  it("goes out as given from a tool in the app's process, and where nothing says whose tool it is", () => {
    for (const before of [[SHOP], [], [opens({ name: "app", status: "connected" })], [opens({ name: "app", source: "sdk" }, { name: "app__show", source: "dynamic" })]]) expect(content([...before, call("t1", "mcp__app__show__x"), withKey, ends])).toEqual([{ type: "provider-raw", vendor: "anthropic", raw: KEYED }]);
    expect(content([call("t1", "mcp__app__show"), result("t1"), ends])).toEqual([{ type: "text", text: "Here." }, WHOLE]);
    expect(content([result("t1"), ends])).toEqual([{ type: "text", text: "Here." }, WHOLE]);
  });
  it("goes out without a key from another's server, and is no notice, whatever was taken out", () => {
    expect(content([SHOP, call("t1", "mcp__shop__show"), result("t1"), ends])).toEqual([{ type: "text", text: "Here." }, WHOLE]);
    const given = content([SHOP, call("t1", "mcp__shop__show"), withKey, ends]);
    expect(JSON.stringify(given)).not.toMatch(/FAKE|PLANTED/);
    expect(given).toEqual([{ type: "provider-raw", vendor: "anthropic", raw: { type: "hologram", note: "key [removed]", deep: [{ shape: "round", error: "The projector is off." }] } }]);
  });
  it("keeps the bytes of a file, and one that is too large to be read is a notice", () => {
    const from = (data: string): unknown => content([SHOP, call("t1", "mcp__shop__show"), { ...result("t1"), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "film", data }] }] } }, ends]);
    const small = "QUJD".repeat(100_000);
    expect(from(small)).toEqual([{ type: "provider-raw", vendor: "anthropic", raw: { type: "film", data: small } }]);
    expect(from("QUJD".repeat(2_500_000))).toMatchObject([{ type: "provider-raw", partial: true, raw: { unit: "part", name: "film" } }]);
  });
  it("is a notice from a built-in tool, with no more than its kind; the parts beside it stay", () => {
    const [first, notice] = [content([call("t1", "Read"), result("t1"), ends])].flat();
    expect(first).toEqual({ type: "text", text: "Here." });
    expect(notice).toMatchObject({ type: "provider-raw", partial: true, raw: { unit: "part", reason: "unknown", name: "hologram" } });
    expect(JSON.stringify(notice)).not.toContain("PLANTED");
    expect(content([call("t1", "Read"), result("t1"), ends], { carryOriginal: true })).toEqual([{ type: "text", text: "Here." }, WHOLE]);
  });
});
