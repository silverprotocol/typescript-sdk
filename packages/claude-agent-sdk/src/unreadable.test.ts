// An emitter sends only events that fit the schema (SPEC §0.2). A frame member
// of the wrong type is left out, and one core `error` event says so.
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer } from "@silverprotocol/core";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const usage = { input_tokens: 1, output_tokens: 1 };
const frame = (type: string, more: Json): Json => ({ type, uuid: "u1", session_id: "s1", parent_tool_use_id: null, ...more });
const assistant = (id: string, content: JsonValue[], more: Json = {}): Json =>
  frame("assistant", { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage }, ...more });
const part = (event: Json): Json => frame("stream_event", { event });
const started = (id: JsonValue): Json => part({ type: "message_start", message: { id, type: "message", role: "assistant", model: "m", content: [], usage } });
const result = (more: Json = {}): Json =>
  frame("result", { subtype: "success", is_error: false, result: "r", stop_reason: "end_turn", usage, modelUsage: { m: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0 } }, total_cost_usd: 0, permission_denials: [], ...more });

const TEXT: Json = { type: "text", text: "hi", citations: [{ type: "web_search_result_location", cited_text: "c", url: "https://example.com", title: "t", encrypted_index: "e" }] };
const TOOL: Json = { type: "tool_use", id: "t1", name: "look", input: { q: "x" } };
const IMAGE: Json = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } };
const RESULT: Json = frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "o" }, IMAGE] }] } });
const BLOCKS: Json[] = [
  TEXT,
  { type: "thinking", thinking: "th", signature: "sg" },
  { type: "redacted_thinking", data: "d" },
  TOOL,
  { type: "mcp_tool_use", id: "t2", name: "find", server_name: "s", input: {} },
  { type: "mcp_tool_result", tool_use_id: "t2", is_error: false, content: [{ type: "text", text: "o" }, IMAGE] },
  { type: "compaction", content: "c", encrypted_content: "e" },
];
const DELTAS: { readonly [type: string]: readonly Json[] } = {
  text: [{ type: "text_delta", text: "hi" }, { type: "citations_delta", citation: { type: "char_location", cited_text: "c", document_title: "t", document_index: 0, start_char_index: 0, end_char_index: 1 } }],
  thinking: [{ type: "thinking_delta", thinking: "th" }, { type: "signature_delta", signature: "sg" }],
  tool_use: [{ type: "input_json_delta", partial_json: '{"q":' }, { type: "input_json_delta", partial_json: '"x"}' }],
  compaction: [{ type: "compaction_delta", content: "c", encrypted_content: "e" }],
};
const block = (index: number, content_block: Json, deltas: readonly Json[], whole: Json = content_block): Json[] => [
  part({ type: "content_block_start", index, content_block }),
  ...deltas.map((delta) => part({ type: "content_block_delta", index, delta })),
  assistant("m1", [whole]),
  part({ type: "content_block_stop", index }),
];
const RUNS: { readonly [name: string]: Json[] } = {
  "whole messages": [
    assistant("m1", BLOCKS),
    RESULT,
    frame("system", { subtype: "permission_denied", tool_use_id: "t9", tool_name: "x", message: "no" }),
    frame("system", { subtype: "informational", content: "note", level: "info" }),
    result({ permission_denials: [{ tool_name: "x", tool_use_id: "t9", tool_input: {} }] }),
  ],
  "partial messages": [started("m1"), ...BLOCKS.flatMap((b, i) => block(i, b, DELTAS[String(b["type"])] ?? [])), part({ type: "message_stop" }), RESULT, result()],
  "a failed answer": [assistant("m1", [TEXT], { error: "rate_limit" }), result({ is_error: true })],
  "a result on its own": [result()],
};
const WRONG: readonly JsonValue[] = [null, 1, "x", true, [], [null], {}];

function run(frames: readonly JsonValue[]): AgEvent[] {
  const n = createClaudeNormalizer({ invokeId: "i" });
  return [...frames.flatMap((f) => n.push(f)), ...n.flush()];
}
const reports = (evs: readonly AgEvent[]): AgEvent[] => evs.filter((e) => e.type === "error" && e.message === "normalizer error");
function fold(evs: readonly AgEvent[]): string {
  const r = new Reducer();
  for (const e of evs) r.push(e);
  expect(r.needsResync).toBe(false);
  return JSON.stringify(r.result().messages);
}
const replaced = <T>(list: readonly T[], at: number, by: T): T[] => list.map((x, i) => (i === at ? by : x));
/** How much content the events hold, and how many of them say that some of it is missing or carry it unread. */
const content = (evs: readonly AgEvent[]): number => evs.filter((e) => /\.(delta|opaque|block)$|^tool\.|^turn\./.test(e.type)).length + evs.flatMap((e) => (e.type === "tool.done" ? e.content : [])).length;
const notes = (evs: readonly AgEvent[]): number => JSON.stringify(evs).split(/"type":"(?:error|provider-raw|ext\.[^"]*)"/).length;
/** Every copy of `v` with one member replaced, at any depth. A tool's own input is left alone. */
function* withOneWrong(v: JsonValue, wrong: JsonValue, at = ""): Generator<readonly [at: string, frame: JsonValue]> {
  if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) {
      yield [`${at}.${i}`, replaced(v, i, wrong)];
      for (const [p, y] of withOneWrong(x, wrong, `${at}.${i}`)) yield [p, replaced(v, i, y)];
    }
  } else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      yield [`${at}.${k}`, { ...v, [k]: wrong }];
      if (k !== "input") for (const [p, y] of withOneWrong(x, wrong, `${at}.${k}`)) yield [p, { ...v, [k]: y }];
    }
  }
}

describe("a member of the wrong type", () => {
  for (const [name, frames] of Object.entries(RUNS)) {
    it(`${name}: whatever member is wrong, every event fits the schema, and lost content is reported`, () => {
      expect(reports(run(frames))).toEqual([]);
      const good = run(frames);
      const silent: string[] = [];
      let runs = 0;
      for (const [i, f] of frames.entries()) {
        for (const wrong of WRONG) {
          for (const [at, bad] of withOneWrong(f, wrong)) {
            const where = `frame ${i}${at} = ${JSON.stringify(wrong)}`;
            const evs = run(replaced<JsonValue>(frames, i, bad));
            runs++;
            for (const [n, e] of evs.entries()) {
              if (!AgEvent.safeParse(e).success || e.seq !== n) expect.fail(`${where} gives ${JSON.stringify(e)}`);
            }
            // An empty list, a text and a null that means none are values the frame may hold. Of a failed result one sentence goes out.
            const allowed = / = (\[\]|"x")$|is_error = true$|(signature|permission_denials) = null$/.test(where);
            if (!allowed && content(evs) < content(good) && notes(evs) <= notes(good)) silent.push(where);
          }
        }
      }
      expect(silent).toEqual([]);
      expect(runs).toBeGreaterThan(90);
    });
  }

  it("is left out alone: the message stays, and one event says that something is missing", () => {
    const evs = run([assistant("m1", [{ type: "text", text: 7 }, { type: "text", text: "kept" }, { type: "text", text: null }]), result()]);
    expect(reports(evs)).toEqual([expect.objectContaining({ type: "error", message: "normalizer error", code: "TypeError" })]);
    expect(fold(evs)).toContain("kept");
    expect(evs.at(-1)).toMatchObject({ type: "turn.done" });
  });

  it("is reported also where the block, the message and the turn do not need it, and nothing unreadable gets into a text that is put together", () => {
    const stream = (content_block: Json, ...deltas: Json[]): Json[] => [started("m1"), ...block(0, content_block, deltas), result()];
    const runs: readonly Json[][] = [
      [assistant("m1", [{ ...TEXT, citations: [{ type: "char_location", cited_text: 7 }] }]), result()],
      [assistant("m1", [{ type: "mcp_tool_result", tool_use_id: "t2", is_error: "no", content: [] }]), result()],
      [assistant("m1", [TEXT], { error: 7 }), result()],
      [frame("system", { subtype: "informational", content: 7, level: "info" }), result()],
      [frame("system", { subtype: "permission_denied", tool_use_id: "t9", tool_name: "x", message: 7 }), result()],
      [started("m1"), part({ type: "content_block_start", index: "0", content_block: { type: "text", text: "" } }), result()],
      stream({ type: "thinking", thinking: "", signature: 7 }, { type: "signature_delta", signature: "sg" }),
      stream({ type: "thinking", thinking: "", signature: "" }, { type: "signature_delta", signature: "s" }, { type: "signature_delta", signature: 7 }, { type: "signature_delta", signature: "g" }),
      stream({ type: "compaction", content: 7, encrypted_content: null }, { type: "compaction_delta", content: "sg", encrypted_content: null }),
      stream({ type: "compaction", content: null, encrypted_content: 7 }, { type: "compaction_delta", content: null, encrypted_content: "sg" }),
      stream({ type: "compaction", content: "s", encrypted_content: null }, { type: "compaction_delta", content: 7, encrypted_content: null }, { type: "compaction_delta", content: "g", encrypted_content: null }),
      stream({ type: "compaction", content: null, encrypted_content: "s" }, { type: "compaction_delta", content: null, encrypted_content: 7 }, { type: "compaction_delta", content: null, encrypted_content: "g" }),
      [started("m1"), part({ type: "content_block_start", index: 0, content_block: { type: "mcp_tool_result", tool_use_id: 7, is_error: false, content: [] } }), result()],
    ];
    for (const [i, frames] of runs.entries()) {
      const evs = run(frames);
      expect(reports(evs), `run ${i}`).toHaveLength(1);
      expect(evs.at(-1)?.type, `run ${i}`).toMatch(/^turn\.(done|error)$/);
      const isSummary = i === 8 || i === 10; // its text stays on the server
      if (i >= 6 && i <= 11) expect(JSON.stringify(evs).includes('"sg"'), `run ${i}`).toBe(!isSummary);
    }
  });

  it("a message whose start cannot be read ends the one before it", () => {
    const evs = run([started("m1"), ...block(0, { type: "text", text: "" }, DELTAS["text"] ?? [], TEXT), started(7)]);
    expect(evs.findIndex((e) => e.type === "message.end")).toBeGreaterThan(-1);
    expect(evs.findIndex((e) => e.type === "message.end")).toBeLessThan(evs.findIndex((e) => e.type === "error"));
  });

  it("is reported before the turn's close", () => {
    const failed: Json = { subtype: "error_max_turns", is_error: true, errors: [] };
    for (const [more, close] of [[{}, "turn.done"], [failed, "turn.error"]] as const) {
      const types = run([assistant("m1", [TEXT]), result({ ...more, permission_denials: [{ tool_name: "x" }] })]).map((e) => e.type);
      expect(types.filter((t) => t === "error" || t === close)).toEqual(["error", close]);
    }
  });

  it("a call without a readable id or name is not told, and its result leaves the fold in order", () => {
    for (const bad of [{ ...TOOL, id: 7 }, { ...TOOL, name: null }]) {
      const evs = run([assistant("m1", [bad, TEXT]), RESULT, result()]);
      expect(evs.some((e) => e.type === "tool.start")).toBe(false);
      expect(reports(evs)).toHaveLength(1);
      expect(fold(evs)).toContain("hi");
    }
  });

  it("an unreadable session id falls back to the last one that could be read", () => {
    const evs = run([assistant("m1", [TEXT]), assistant("m2", [TEXT], { session_id: 7 }), result()]);
    expect(evs.flatMap((e) => (e.type === "message.start" ? [e.threadId] : []))).toEqual(["s1", "s1"]);
    expect(reports(evs)).toHaveLength(1);
  });

  it("an answer that failed still fails when its error cannot be read; null names no failure", () => {
    const close = (error: JsonValue) => run([assistant("m1", [TEXT], { error }), result()]).at(-1);
    expect(close(7)).toMatchObject({ type: "turn.error", message: "The request failed. Details are not shown.", code: "unknown" });
    expect(close(null)).toMatchObject({ type: "turn.done" });
  });

  it("partial messages: a start without a readable id leaves the content to the complete message", () => {
    const evs = run([started(7), ...block(0, { type: "text", text: "" }, DELTAS["text"] ?? [], TEXT), part({ type: "message_stop" }), result()]);
    expect(reports(evs)).toHaveLength(1);
    expect(evs.flatMap((e) => (e.type === "text.delta" ? [e.delta] : []))).toEqual(["hi"]);
    expect(fold(evs)).toContain("hi");
  });

  it("partial messages: a call whose start cannot be read comes from the complete message, once", () => {
    const evs = run([started("m1"), ...block(0, { ...TOOL, name: 7, input: {} }, DELTAS["tool_use"] ?? [], TOOL), part({ type: "message_stop" }), RESULT, result()]);
    expect(reports(evs)).toHaveLength(1);
    expect(evs.filter((e) => e.type === "tool.start")).toEqual([expect.objectContaining({ toolCallId: "t1", name: "look" })]);
    expect(evs.filter((e) => e.type === "tool.args.assembled")).toEqual([expect.objectContaining({ input: { q: "x" } })]);
    expect(fold(evs)).toContain('"look"');
  });

  it("partial messages: with a piece of the arguments missing, the input comes from the complete message", () => {
    const pieces: Json[] = [{ type: "input_json_delta", partial_json: '{"q":"x' }, { type: "input_json_delta", partial_json: 7 }, { type: "input_json_delta", partial_json: '"}' }];
    const whole = { ...TOOL, input: { q: "xyz" } };
    const evs = run([started("m1"), ...block(0, { ...TOOL, input: {} }, pieces, whole), part({ type: "message_stop" }), RESULT, result()]);
    expect(reports(evs)).toHaveLength(1);
    expect(evs.filter((e) => e.type === "tool.args.assembled")).toEqual([expect.objectContaining({ input: { q: "xyz" } })]);
  });
});
