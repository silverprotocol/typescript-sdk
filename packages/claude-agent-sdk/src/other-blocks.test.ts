// Blocks and parts without a mapping of their own, and the notice for what nobody can read.
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { type ClaudeNormalizerOptions, createClaudeNormalizer } from "./index.js";
import { CARRIED_BLOCKS, CARRIED_PARTS } from "./other-blocks.js";

type Json = { [k: string]: JsonValue };
const frame = (type: string, more: Json): Json => ({ type, uuid: "u1", session_id: "s1", parent_tool_use_id: null, ...more });
const assistant = (content: JsonValue[]): Json => frame("assistant", { message: { id: "m1", type: "message", role: "assistant", model: "m", content, stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
const stream = (event: Json): Json => frame("stream_event", { event });
const start = stream({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 1 } } });

function run(frames: readonly Json[], options: ClaudeNormalizerOptions = {}) {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  for (const [at, e] of evs.entries()) expect(AgEvent.safeParse(e).success && e.seq === at, JSON.stringify(e)).toBe(true);
  const fold = new Reducer();
  for (const e of evs) fold.push(e);
  expect(fold.needsResync).toBe(false);
  return evs;
}
/** The content of a tool result that holds `part`. */
const inResult = (part: JsonValue, options?: ClaudeNormalizerOptions) =>
  run([assistant([{ type: "tool_use", id: "t1", name: "mcp__a__b", input: {} }]), frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [part] }] } })], options).flatMap((e) => (e.type === "tool.done" ? e.content : []));
const inMessage = (block: JsonValue, options?: ClaudeNormalizerOptions) => run([assistant([block])], options).flatMap((e) => (e.type === "content.block" ? [e.block] : []));
const inStream = (block: JsonValue, options?: ClaudeNormalizerOptions) => run([start, stream({ type: "content_block_start", index: 0, content_block: block })], options).flatMap((e) => (e.type === "content.block" ? [e.block] : []));
const raw = (value: JsonValue, more: Json = {}) => ({ type: "provider-raw", vendor: "anthropic", raw: value, ...more });

describe("a block or part of a kind the SDK or MCP declares goes out whole", () => {
  const OWN_BLOCK = new Set(["resource", "resource_link"]);
  it.each([...CARRIED_PARTS].filter((k) => !OWN_BLOCK.has(k)))("part %s", (type) => {
    expect(inResult({ type, x: [1, { y: "z" }] })).toEqual([raw({ type, x: [1, { y: "z" }] })]);
  });
  it.each([...CARRIED_BLOCKS])("block %s, complete and streamed", (type) => {
    for (const go of [inMessage, inStream]) expect(go({ type, x: 1 })).toEqual([raw({ type, x: 1 })]);
  });
  it("what must never be sent is left out, and the block is no notice for it", () => {
    expect(inMessage({ type: "fallback", x: 1, fallback_credit_token: "secret" })).toEqual([raw({ type: "fallback", x: 1 })]);
  });
});

describe("a document in a tool's result", () => {
  const SOURCES: [string, Json, Json][] = [
    ["its data", { type: "base64", media_type: "application/pdf", data: "JVBERi0=" }, { type: "base64", mediaType: "application/pdf", data: "JVBERi0=" }],
    ["an address", { type: "url", url: "https://files.example/a.pdf" }, { type: "url", url: "https://files.example/a.pdf" }],
    ["a file's id", { type: "file", file_id: "file_1" }, { type: "file", fileId: "file_1" }],
  ];
  it.each(SOURCES)("is a document block, by %s", (_, source, ours) => {
    expect(inResult({ type: "document", source })).toEqual([{ type: "document", source: ours }]);
    expect(inResult({ type: "document", source, title: "Terms" })).toEqual([{ type: "document", source: ours, title: "Terms" }]);
  });
  it("what the block can't hold follows alone, and the file is there once", () => {
    const more = { title: null, context: "x", citations: { enabled: true }, cache_control: { type: "ephemeral" } };
    const [, source, ours] = SOURCES[0]!;
    expect(inResult({ type: "document", source, ...more })).toEqual([{ type: "document", source: ours }, raw(more)]);
  });
  it("one without a file of its own goes out whole, as it came", () => {
    const sources: JsonValue[] = [{ type: "text", media_type: "text/plain", data: "x" }, { type: "content", content: [{ type: "text", text: "x" }] }, { type: "base64", data: "AA" }, { type: "base64", media_type: "no type", data: "AA" }, { type: "base64", media_type: "application/pdf" }, { type: "url", url: 5 }, { type: "url", url: "https://a.example", later: 1 }, "x", null];
    for (const source of sources) expect(inResult({ type: "document", source, title: "T" }), JSON.stringify(source)).toEqual([raw({ type: "document", source, title: "T" })]);
    expect(inResult({ type: "document" })).toEqual([raw({ type: "document" })]);
  });
  it("is the same in a subagent's call, and stands in the stored conversation", () => {
    const [, source, ours] = SOURCES[0]!;
    const result = (parent: string | null, id: string): Json => ({ ...frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "document", source }] }] } }), parent_tool_use_id: parent });
    const call = (parent: string | null, id: string, name: string, m: string): Json => ({ ...assistant([{ type: "tool_use", id, name, input: {} }]), parent_tool_use_id: parent, message: { id: m, type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id, name, input: {} }], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    const evs = run([call(null, "t0", "Agent", "m1"), call("t0", "t1", "Read", "m2"), result("t0", "t1")]);
    expect(evs.flatMap((e) => (e.type === "tool.done" ? e.content : []))).toEqual([{ type: "document", source: ours }]);
    const fold = new Reducer();
    for (const e of evs) fold.push(e);
    expect(JSON.stringify(fold.result().messages)).toContain(JSON.stringify({ type: "document", source: ours }));
  });
});

describe("a block of another kind is a notice", () => {
  it.each([["block", inMessage], ["streamed block", inStream]] as const)("%s: its name, and with carryOriginal the part itself", (_, go) => {
    const native = { type: "a_later_kind", text: "planted" };
    expect(go(native)).toEqual([raw({ unit: "part", reason: "unknown", name: "a_later_kind" }, { partial: true })]);
    expect(go(native, { carryOriginal: true })).toEqual([raw(native)]);
  });
  it("a part of a tool's result is content, and goes out whole whatever its kind", () => {
    const parts: JsonValue[] = [{ type: "a_later_kind", text: "from the tool" }, { text: "from the tool" }, null, 7, "from the tool"];
    for (const native of parts) expect(inResult(native)).toEqual([raw(native)]);
  });
});

describe("an MCP resource and a link to one have a block of their own", () => {
  const resource = { uri: "docs://shop/terms", mimeType: "text/plain", text: "Returns within 30 days." };
  it("a resource, with what belongs to it", () => {
    expect(inResult({ type: "resource", resource })).toEqual([{ type: "resource", resource }]);
    const more = { annotations: { audience: ["user"], priority: 1 }, _meta: { a: 1 } };
    expect(inResult({ type: "resource", resource, ...more })).toEqual([{ type: "resource", resource, ...more }]);
  });
  it("a member the block can't hold follows alone", () => {
    expect(inResult({ type: "resource", resource, icons: ["x"], annotations: { priority: "high" } })).toEqual([{ type: "resource", resource }, raw({ icons: ["x"], annotations: { priority: "high" } })]);
    expect(inResult({ type: "resource_link", uri: "docs://a", name: "A", size: 3, icons: ["x"] })).toEqual([{ type: "resource-link", uri: "docs://a", name: "A", size: 3 }, raw({ icons: ["x"] })]);
  });
  it("one that does not fit goes out whole, as it came", () => {
    const all: Json[] = [{ type: "resource", resource: { ...resource, extra: 1 } }, { type: "resource", resource: { ...resource, mimeType: "no type" } }, { type: "resource", resource: "x" }, { type: "resource" }, { type: "resource_link", name: "no uri" }, { type: "resource_link", uri: 5 }];
    for (const bad of all) {
      expect(inResult(bad)).toEqual([raw(bad)]);
    }
  });
  it("the text Claude Code makes of a resource stays a text", () => {
    const text = { type: "text", text: "[Resource from shop at docs://shop/terms] Returns within 30 days." };
    expect(inResult(text)).toEqual([text]);
  });
});

describe("the notice for a frame nobody can read", () => {
  const notice = (native: JsonValue) => createClaudeNormalizer().push(native).map(({ seq: _, ...e }) => e);
  it.each([
    [null, { reason: "unknown" }],
    ["planted", { reason: "unknown" }],
    [{}, { reason: "unknown" }],
    [frame("a_later_type", { text: "planted" }), { reason: "unknown", name: "a_later_type" }],
    [frame("a later type", { text: "planted" }), { reason: "unknown" }],
    [frame("system", { subtype: "a_later_kind", text: "planted" }), { reason: "unknown", name: "a_later_kind" }],
    [{ type: "assistant", message: "planted" }, { reason: "malformed", name: "assistant" }],
    [stream({ type: "a_later_event", text: "planted" }), { reason: "unknown", name: "a_later_event" }],
    [stream({ type: "content_block_delta", index: 4, delta: { type: "text_delta", text: "planted" } }), { reason: "unplaced", name: "content_block_delta" }],
  ] as const)("%j", (native, said) => {
    expect(notice(native)).toEqual([{ type: "ext.anthropic.unparsed", unit: "event", ...said }]);
  });
  it("a delta of a later kind, and one that does not fit its block", () => {
    const open = [start, stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })];
    const said = (delta: Json) => run([...open, stream({ type: "content_block_delta", index: 0, delta })]).flatMap((e) => (e.type === "ext.anthropic.unparsed" ? [{ ...e, seq: 0 }] : []));
    expect(said({ type: "a_later_delta", text: "planted" })).toEqual([{ type: "ext.anthropic.unparsed", seq: 0, unit: "part", reason: "unknown", name: "a_later_delta" }]);
    expect(said({ type: "thinking_delta", thinking: "planted" })).toEqual([{ type: "ext.anthropic.unparsed", seq: 0, unit: "part", reason: "unplaced", name: "thinking_delta" }]);
  });
});
