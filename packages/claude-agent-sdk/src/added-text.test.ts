// What Claude Code writes for the model: a client learns that it came, not what it says.
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const message = (more: Json, text: JsonValue = "PLANTED"): Json => ({ type: "user", message: { role: "user", content: text }, uuid: "u1", session_id: "s1", parent_tool_use_id: null, ...more });
const sent = (native: Json, options: Parameters<typeof createClaudeNormalizer>[0] = {}) => {
  const n = createClaudeNormalizer(options);
  const evs = [...n.push(native), ...n.flush()];
  for (const e of evs) expect(AgEvent.safeParse(e).success).toBe(true);
  return evs;
};

describe("a message that Claude Code writes for the model", () => {
  it("says that it came, and nothing of its text", () => {
    for (const text of ["PLANTED", [{ type: "text", text: "PLANTED" }]]) {
      const evs = sent(message({ isSynthetic: true, timestamp: "t", later_member: "PLANTED" }, text));
      // A member that this version doesn't know goes out by its name.
      expect(evs.slice(0, 1)).toEqual([{ type: "ext.anthropic.unparsed", seq: 0, unit: "member", reason: "unknown", name: "later_member" }]);
      expect(evs.slice(1)).toEqual([{ type: "ext.anthropic.frame", seq: 1, kind: "user", frame: { type: "user", message: { role: "user" }, uuid: "u1", session_id: "s1", parent_tool_use_id: null, isSynthetic: true, timestamp: "t" } }]);
    }
  });
  const u: Json = { uuid: "u1", session_id: "s1", parent_tool_use_id: null, isSynthetic: true };
  const odd: [string, Json][] = [
    ["no message", { type: "user", ...u, text: "PLANTED" }],
    ["a message that is a text", { type: "user", ...u, message: "PLANTED" }],
    ["content of a later kind", message({ isSynthetic: true }, [{ type: "a_later_kind", value: "PLANTED" }])],
    ["a later type", { type: "a_later_type", ...u, text: "PLANTED" }],
    ["a later system message", { type: "system", subtype: "a_later_kind", ...u, text: "PLANTED" }],
    ["a system message of today", { type: "system", subtype: "status", status: null, ...u, text: "PLANTED" }],
    ["a stream event", { type: "stream_event", ...u, event: { type: "a_later_event", text: "PLANTED" } }],
    ["an answer nobody can read", { type: "assistant", ...u, message: "PLANTED" }],
    ["no type", { ...u, text: "PLANTED" }],
    ["a text where an id belongs", message({ isSynthetic: true, uuid: "PLANTED text" })],
    ["a path where an id or a time belongs", message({ isSynthetic: true, session_id: "/srv/PLANTED", timestamp: "/srv/PLANTED" })],
    ["a path as the kind", { type: "system", subtype: "/srv/PLANTED", ...u }],
    ["a mark that says something", message({ isSynthetic: "/srv/PLANTED", isReplay: "PLANTED" })],
    ["the other names of the mark", message({ isMeta: true, isCompactSummary: true })],
    ["the mark inside the message", { ...message({}), message: { role: "user", content: "PLANTED", isSynthetic: true } }],
  ];
  it.each(odd)("stays silent about its text in any form: %s", (_, native) => {
    const evs = sent(native);
    expect(evs.filter((e) => !(e.type === "ext.anthropic.unparsed" && ["member", "part"].includes(String(Reflect.get(e, "unit")))))).toHaveLength(1);
    expect(JSON.stringify(evs)).not.toContain("PLANTED");
  });
  it("stays silent in a list of messages too, and leaves the others as they are", () => {
    const n = createClaudeNormalizer();
    const wire = JSON.stringify(n.push([message({ isSynthetic: true }), [message({ isSynthetic: true })]]));
    expect(wire).toContain("ext.anthropic.unparsed");
    expect(wire).not.toContain("PLANTED");
  });
  it("a mark that cannot be read counts as one", () => {
    for (const isSynthetic of ["yes", 1, {}]) expect(JSON.stringify(sent(message({ isSynthetic })))).not.toContain("PLANTED");
  });
  it("a message without the mark goes out as before", () => {
    const unmarked: Json[] = [{}, { isSynthetic: false }];
    for (const more of unmarked) expect(JSON.stringify(sent(message(more)))).toContain("PLANTED");
  });
  it("with the option the message goes out as Claude Code wrote it", () => {
    const native = message({ isSynthetic: true });
    expect(sent(native, { carryAgentInstructions: true })).toEqual([{ type: "ext.anthropic.frame", seq: 0, kind: "user", frame: native }]);
    expect(JSON.stringify(sent(native, { carryAgentInstructions: false }))).not.toContain("PLANTED");
  });
});

// The API writes one only if the app makes Claude Code ask for it. No recording has one, so these are made by hand.
describe("a summary of the conversation that the API writes", () => {
  const u: Json = { uuid: "u1", session_id: "s1", parent_tool_use_id: null };
  const usage: Json = { input_tokens: 1, output_tokens: 1 };
  const base: Json = { id: "m1", type: "message", role: "assistant", model: "m", stop_reason: null, usage };
  const piece = (event: Json): Json => ({ type: "stream_event", ...u, event });
  const whole: Json[] = [{ type: "assistant", ...u, message: { ...base, content: [{ type: "compaction", content: "PLANTED summary", encrypted_content: "c2VhbGVk" }] } }];
  const streamed: Json[] = [
    piece({ type: "message_start", message: { ...base, content: [] } }),
    piece({ type: "content_block_start", index: 0, content_block: { type: "compaction", content: "PLANTED ", encrypted_content: null } }),
    piece({ type: "content_block_delta", index: 0, delta: { type: "compaction_delta", content: "summary", encrypted_content: "c2VhbGVk" } }),
    piece({ type: "content_block_stop", index: 0 }),
  ];
  const cut = streamed.slice(0, 3);
  const sent2 = (frames: readonly Json[], options: Parameters<typeof createClaudeNormalizer>[0] = {}) => {
    const n = createClaudeNormalizer(options);
    const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
    const fold = new Reducer();
    for (const e of evs) fold.push(e);
    expect(fold.needsResync).toBe(false);
    return { wire: JSON.stringify([evs, fold.result()]), blocks: fold.result().messages.flatMap((m) => m.content) };
  };
  const block: Json = { type: "compaction", content: "PLANTED", encrypted_content: "c2VhbGVk" };
  const unread: [string, Json][] = [
    ["a piece without its block", piece({ type: "content_block_delta", index: 0, delta: { type: "compaction_delta", content: "PLANTED" } })],
    ["a later kind of piece", piece({ type: "content_block_delta", index: 0, delta: { type: "compaction_text_delta", text: "PLANTED" } })],
    ["an answer nobody can read", { type: "assistant", ...u, message: { content: [block] } }],
    ["the API's own message", { type: "message", role: "assistant", content: [block] }],
    ["the API's own event", { type: "content_block_start", index: 0, content_block: block }],
    ["the block alone", block],
    ["a user message that holds one", { type: "user", ...u, message: { role: "user", content: [block] } }],
    ["a later kind of block", { type: "assistant", ...u, message: { ...base, content: [{ type: "compaction_v2", summary: "PLANTED", parts: [{ text: "PLANTED" }] }] } }],
  ];
  it.each(unread)("its text stays back where the package passes a message on unread: %s", (label, native) => {
    expect(sent2([native]).wire, label).not.toContain("PLANTED");
    expect(sent2([native], { carryOriginal: true, carryAgentInstructions: true }).wire, label).not.toContain("PLANTED");
    expect(sent2([native], { carryOriginal: true, carrySummary: true }).wire, label).toContain("PLANTED");
  });
  it("one that breaks off is not shown at all", () => {
    expect(sent2(cut).wire).not.toContain("PLANTED");
  });
  it.each<[string, Json[]]>([["whole", whole], ["streamed", streamed]])("%s: the block stays, its text does not, live and stored", (_, frames) => {
    const { wire, blocks } = sent2(frames);
    expect(wire).not.toMatch(/PLANTED|summary"/);
    expect(blocks).toEqual([{ type: "compaction", opaque: { kind: "ciphertext", value: "c2VhbGVk", provider: "anthropic" }, provider: "anthropic" }]);
    expect(sent2(frames, { carryAgentInstructions: true }).wire).not.toContain("PLANTED");
    const carried = sent2(frames, { carrySummary: true });
    expect(carried.wire).toContain("PLANTED");
    expect(carried.blocks).toMatchObject([{ type: "compaction", text: "PLANTED summary" }]);
  });
});

describe("Claude Code's own summary of the conversation", () => {
  const boundary: Json = { type: "system", subtype: "compact_boundary", uuid: "b1", session_id: "s1", compact_metadata: { trigger: "auto", pre_tokens: 9 } };
  const status: Json = { type: "system", subtype: "status", status: null, uuid: "x1", session_id: "s1" };
  const marked = (text: string, more: Json = {}): Json => message({ isSynthetic: true, ...more }, text);
  const wire = (frames: readonly JsonValue[], options: Parameters<typeof createClaudeNormalizer>[0]): string => {
    const n = createClaudeNormalizer(options);
    return JSON.stringify([...frames.flatMap((f) => n.push(f)), ...n.flush()]);
  };
  const SUMMARY = { carrySummary: true } as const;
  const REST = { carryAgentInstructions: true } as const;

  it("is the marked message after the boundary; what Claude Code writes later is not", () => {
    const frames = [marked("SKILL one"), boundary, status, marked("THE SUMMARY"), marked("SKILL two")];
    expect(wire(frames, SUMMARY)).toContain("THE SUMMARY");
    expect(wire(frames, SUMMARY)).not.toContain("SKILL");
    expect(wire(frames, REST)).not.toContain("THE SUMMARY");
    for (const text of ["SKILL one", "SKILL two"]) expect(wire(frames, REST)).toContain(text);
    for (const text of ["THE SUMMARY", "SKILL"]) expect(wire(frames, {})).not.toContain(text);
  });
  it("the sign ends with the next message of the conversation", () => {
    for (const next of [message({}, "hi"), { type: "assistant", uuid: "u5", session_id: "s1", parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }]) {
      expect(wire([boundary, next, marked("LATER")], SUMMARY)).not.toContain("LATER");
    }
  });
  it("a subagent's has no sign: how a text begins is none, and it does not use up the sign of the conversation", () => {
    const inSubagent = marked("This session is being continued from a previous conversation: SUBAGENT", { parent_tool_use_id: "t1" });
    const frames = [inSubagent, boundary, inSubagent, marked("THE SUMMARY")];
    expect(wire(frames, SUMMARY)).not.toContain("SUBAGENT");
    expect(wire(frames, SUMMARY)).toContain("THE SUMMARY");
    expect(wire(frames, REST)).toContain("SUBAGENT");
  });
  it("a list of messages has no order the package can go by", () => {
    expect(wire([boundary, [marked("IN A LIST")]], SUMMARY)).not.toContain("IN A LIST");
  });
  it("an object that cannot be read does not stop the package", () => {
    const n = createClaudeNormalizer(SUMMARY);
    const broken = new Proxy({}, { get: () => { throw new Error("no"); }, ownKeys: () => { throw new Error("no"); } });
    expect(() => Reflect.apply(n.push, n, [broken])).not.toThrow();
  });
});
