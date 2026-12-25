/**
 * Tests for `@silverprotocol/pi`. The natives have the shapes the Pi 1.11.0
 * `Agent` emits, written by hand so that provider quirks its fake provider
 * cannot produce are covered too. No test here calls Pi or a provider.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, reduce } from "@silverprotocol/core";
import { PI_HOST_ASK, PI_HOST_DENIED, PI_HOST_ERROR, createPiNormalizer } from "./index.js";
import type { PiNormalizerOptions } from "./index.js";

type Obj = { [k: string]: unknown };
type Ev = { type: string; [k: string]: any };

const USAGE = { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, reasoning: 1, totalTokens: 20, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } };
const text = (t: string, more: Obj = {}): Obj => ({ type: "text", text: t, ...more });
const thinking = (t: string, more: Obj = {}): Obj => ({ type: "thinking", thinking: t, ...more });
const call = (id: string, args: Obj = {}, more: Obj = {}): Obj => ({ type: "toolCall", id, name: "t", arguments: args, ...more });
const msg = (content: Obj[], more: Obj = {}): Obj => ({ role: "assistant", content, api: "anthropic-messages", provider: "anthropic", model: "m-1", usage: USAGE, stopReason: "stop", timestamp: 1, ...more });
const upd = (type: string, i: number, content: Obj[], more: Obj = {}, m: Obj = {}): Obj => {
  const message = msg(content, { stopReason: "pending", ...m });
  return { type: "message_update", message, assistantMessageEvent: { type, contentIndex: i, partial: message, ...more } };
};
const start = (m: Obj = {}): Obj => ({ type: "message_start", message: msg([], { stopReason: "pending", ...m }) });
const end = (m: Obj): Obj => ({ type: "message_end", message: m });
const turnEnd = (m: Obj): Obj => ({ type: "turn_end", message: m, toolResults: [] });
const OPEN: Obj[] = [{ type: "agent_start" }, { type: "turn_start" }];
const CLOSE: Obj = { type: "agent_end", messages: [] };
/** One model reply that streamed nothing but its start. */
const reply = (m: Obj): Obj[] => [start(), end(m), turnEnd(m)];
const textReply = (t = "ok"): Obj[] => [start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, [text(t)], { delta: t }), upd("text_end", 0, [text(t)], { content: t }), end(msg([text(t)])), turnEnd(msg([text(t)]))];
const toolEnd = (id: string, more: Obj = {}, result: Obj = {}): Obj => ({ type: "tool_execution_end", toolCallId: id, toolName: "t", isError: false, durationMs: 4, result: { content: [text("r")], details: {}, ...result }, ...more });
const toolMsg = (id: string, more: Obj = {}): Obj => end({ role: "toolResult", toolCallId: id, toolName: "t", content: [text("r")], details: {}, isError: false, timestamp: 2, ...more });
const callReply = (...calls: Obj[]): Obj[] => { const m = msg(calls, { stopReason: "toolUse" }); return [start(), end(m)]; };
const CALL_END = turnEnd(msg([call("c1")], { stopReason: "toolUse" }));

function run(natives: unknown[], options: PiNormalizerOptions = {}, aborted = false) {
  const n = createPiNormalizer({ invokeId: "i", threadId: "T", ...options });
  const signal = { aborted };
  const out = [...natives.flatMap((e) => n.push(e, signal)), ...n.flush()] as Ev[];
  for (const e of out) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
  expect(out.map((e) => e["seq"])).toEqual(out.map((_, i) => i));
  const folded = reduce(out as AgEvent[]);
  expect(folded.needsResync).toBe(false);
  const { turns, messages } = folded.result;
  return { out, turns, messages, turn: turns[0]!, of: (type: string) => out.filter((e) => e.type === type) };
}
const blocks = (r: ReturnType<typeof run>): Ev[] => r.messages.flatMap((m) => m.content) as Ev[];

describe("frame", () => {
  it("maps a run to one turn and each Pi turn to a step", () => {
    const r = run([...OPEN, ...callReply(call("c1", { x: 1 })), toolEnd("c1"), toolMsg("c1"), CALL_END, { type: "turn_start" }, ...textReply("done"), CLOSE]);
    expect(r.turns).toHaveLength(1);
    expect(r.of("step.start")).toHaveLength(2);
    expect(r.of("step.done")).toHaveLength(2);
    expect(r.messages.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
    expect(r.turn).toMatchObject({ threadId: "T", outcome: { type: "success" }, finishReason: "stop" });
  });

  it("opens the turn on the first event when an earlier listener hid agent_start", () => {
    const m = msg([text("")], { stopReason: "error", errorMessage: "L1", usage: { ...USAGE, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } });
    const r = run([{ type: "message_start", message: m }, end(m), turnEnd(m), CLOSE]);
    expect(r.out[0]!.type).toBe("turn.start");
    expect(r.turn.outcome).toEqual({ type: "error", message: "L1" });
    expect(r.turn.usage).toBeUndefined();
    expect(blocks(r)).toEqual([]);
  });

  it("gives a failure tail after the close its own turn, and ignores a bare repeated agent_end", () => {
    const m = msg([], { stopReason: "error", errorMessage: "late" });
    const r = run([...OPEN, ...textReply(), CLOSE, { type: "message_start", message: m }, end(m), turnEnd(m), CLOSE, CLOSE]);
    expect(r.turns.map((t) => t.outcome?.type)).toEqual(["success", "error"]);
  });

  it("mints ids that differ between two runs", () => {
    const id = () => (createPiNormalizer().push({ type: "agent_start" })[0] as Ev)["turnId"];
    expect(id()).not.toBe(id());
  });

  it("aborts an unfinished turn at flush", () => {
    const r = run([...OPEN, start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, [text("par")], { delta: "par" })]);
    expect(r.turn.outcome).toEqual({ type: "aborted", reason: "stream-truncated" });
    expect(blocks(r)[0]).toMatchObject({ text: "par" });
  });
});

describe("streaming", () => {
  it("streams text and reasoning once, with the Anthropic signature as opaque", () => {
    const c = [thinking("hm", { thinkingSignature: "SIG" }), text("hi")];
    const r = run([...OPEN, start(), upd("thinking_start", 0, [thinking("")]), upd("thinking_delta", 0, c, { delta: "hm" }), upd("thinking_end", 0, c, { content: "hm" }), upd("text_start", 1, c), upd("text_delta", 1, c, { delta: "hi" }), upd("text_end", 1, c, { content: "hi" }), end(msg(c)), turnEnd(msg(c)), CLOSE]);
    expect(blocks(r)).toMatchObject([{ type: "reasoning", text: "hm", opaque: { kind: "signature", value: "SIG", provider: "anthropic" } }, { type: "text", text: "hi" }]);
    expect(r.of("text.delta")).toHaveLength(1);
    expect(r.of("message.remove")).toHaveLength(0);
  });

  it("does not emit Pi's placeholder for redacted reasoning", () => {
    const c = [thinking("[Reasoning redacted]", { thinkingSignature: "BLOB", redacted: true })];
    const r = run([...OPEN, start(), upd("thinking_start", 0, c), upd("thinking_end", 0, c, { content: "[Reasoning redacted]" }), end(msg(c)), turnEnd(msg(c)), CLOSE]);
    expect(blocks(r)[0]).toMatchObject({ type: "reasoning", opaque: { kind: "redacted", value: "BLOB" } });
    expect(JSON.stringify(r.out)).not.toContain("Reasoning redacted");
  });

  it("completes an OpenAI replay string that Pi fills in after the block ended", () => {
    const api = { api: "openai-responses", provider: "openai" };
    const early = [thinking("s", { thinkingSignature: '{"id":"rs"}' })];
    const late = [thinking("s", { thinkingSignature: '{"id":"rs","encrypted_content":"ENC"}' })];
    const r = run([...OPEN, start(api), upd("thinking_start", 0, [thinking("")], {}, api), upd("thinking_delta", 0, early, { delta: "s" }, api), upd("thinking_end", 0, early, { content: "s" }, api), end(msg(late, api)), turnEnd(msg(late, api)), CLOSE]);
    expect(blocks(r)[0]).toMatchObject({ text: "s", opaque: { kind: "encrypted", value: "ENC", provider: "openai" }, providerMetadata: { thinkingSignature: '{"id":"rs","encrypted_content":"ENC"}' } });
    expect(r.of("reasoning.end")).toHaveLength(1);
  });

  it("carries the OpenAI phase string unread", () => {
    const sig = '{"v":1,"id":"msg_1","phase":"commentary"}';
    const r = run([...OPEN, ...reply(msg([text("so", { textSignature: sig })], { api: "openai-responses" })), CLOSE]);
    expect(blocks(r)[0]).toMatchObject({ providerMetadata: { textSignature: sig } });
    expect(blocks(r)[0]).not.toHaveProperty("phase");
  });

  it("sends a message whole when it never streamed", () => {
    const m = msg([text("all"), call("c1", { x: 1 }, { thoughtSignature: "TS", namespace: "ns" })]);
    const r = run([...OPEN, { type: "message_start", message: m }, end(m), turnEnd(m), CLOSE]);
    expect(blocks(r)).toMatchObject([{ text: "all" }, { type: "tool-call", input: { x: 1 }, signature: "TS", providerMetadata: { namespace: "ns" } }]);
  });

  it("holds tool.start until the server has sent the id and the name", () => {
    const none = [call("", {}, { name: "" })];
    const r = run([...OPEN, start(), upd("toolcall_start", 0, none), upd("toolcall_delta", 0, none, { delta: '{"x"' }), upd("toolcall_delta", 0, [call("c9")], { delta: ":1}" }), upd("toolcall_end", 0, [call("c9", { x: 1 })], { toolCall: call("c9", { x: 1 }) }), end(msg([call("c9", { x: 1 })])), turnEnd(msg([call("c9")])), CLOSE]);
    expect(r.of("tool.start").map((e) => e["toolCallId"])).toEqual(["c9"]);
    expect(r.of("tool.args.delta").map((e) => e["delta"]).join("")).toBe('{"x":1}');
    expect(r.of("tool.args.assembled")).toHaveLength(1);
  });

  it("says so when the model's arguments were not valid JSON", () => {
    const c = [call("c1", {}, { argumentsError: "bad json: {x" })];
    const r = run([...OPEN, start(), upd("toolcall_start", 0, c), upd("toolcall_end", 0, c, { toolCall: c[0] }), end(msg(c)), turnEnd(msg(c)), CLOSE]);
    expect(blocks(r)[0]).toMatchObject({ input: {}, toolMetadata: { argumentsError: "bad json: {x" } });
  });

  it("withdraws a message whose final text contradicts what streamed, with fresh call ids", () => {
    const seen = [text("draft"), call("c1")];
    const fin = msg([text("final"), call("c1")], { stopReason: "toolUse" });
    const r = run([...OPEN, start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, seen, { delta: "draft" }), upd("toolcall_start", 1, seen), end(fin), toolEnd("c1"), toolMsg("c1"), turnEnd(fin), CLOSE]);
    expect(r.of("message.remove")).toHaveLength(1);
    expect(blocks(r)).toMatchObject([{ text: "final" }, { type: "tool-call", toolCallId: "c1~2", toolMetadata: { piToolCallId: "c1" } }, { type: "tool-result", toolCallId: "c1~2" }]);
  });

  it("keeps streamed text when a failed call reports no content", () => {
    const fin = msg([], { stopReason: "error", errorMessage: "socket" });
    const r = run([...OPEN, start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, [text("par")], { delta: "par" }), upd("toolcall_start", 1, [text("par"), call("c1")]), upd("toolcall_delta", 1, [text("par"), call("c1")], { delta: '{"x":1}' }), end(fin), turnEnd(fin), CLOSE]);
    expect(blocks(r)).toMatchObject([{ text: "par" }, { type: "tool-call", input: { x: 1 } }]);
    expect(r.of("message.remove")).toHaveLength(0);
  });

  it("closes a message Pi abandoned, and counts the tokens it had reported", () => {
    const zero = { ...USAGE, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
    const fail = msg([text("")], { stopReason: "error", errorMessage: "iterator threw", usage: zero });
    const r = run([...OPEN, start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, [text("par")], { delta: "par" }), { type: "message_start", message: fail }, end(fail), turnEnd(fail), CLOSE]);
    expect(r.of("message.start")).toHaveLength(2);
    expect(r.of("message.end")).toHaveLength(2);
    expect(r.turn.usage).toMatchObject({ inputTokens: 15, outputTokens: 5 });
  });

  it("reads each update once and keeps nothing of Pi's live message", () => {
    const live = msg([text("")], { stopReason: "pending" });
    const n = createPiNormalizer({ invokeId: "i" });
    n.push(OPEN[0]);
    n.push(start());
    let bytes = 0;
    for (let i = 0; i < 400; i++) {
      (live["content"] as Obj[])[0]!["text"] += "0123456789";
      bytes = JSON.stringify(n.push({ type: "message_update", message: live, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "0123456789", partial: live } })).length;
    }
    expect(bytes).toBeLessThan(300);
  });
});

describe("tools", () => {
  it("lands a result once, from the end event, with its host-side parts", () => {
    const usage = { ...USAGE };
    const r = run([...OPEN, ...callReply(call("c1")), { type: "tool_execution_start", toolCallId: "c1", toolName: "t", args: {} }, toolEnd("c1", {}, { details: { path: "/p" }, structuredContent: { n: 1 }, usage }), toolMsg("c1"), CALL_END, CLOSE]);
    expect(r.of("tool.done")).toHaveLength(1);
    expect(r.of("ext.silverprotocol.frame")).toHaveLength(0);
    expect(blocks(r)[1]).toMatchObject({ outcome: "ok", structuredContent: { n: 1 }, uiData: { path: "/p" }, _meta: { "silverprotocol/piToolRun": { durationMs: 4, usage: { input: 10 } } } });
    expect(r.turn.usage).toMatchObject({ inputTokens: 15 }); // the tool's own spend is not added
  });

  it("sends progress as full snapshots and defaults missing content", () => {
    const r = run([...OPEN, ...callReply(call("c1")), { type: "tool_execution_update", toolCallId: "c1", toolName: "t", args: {}, partialResult: { details: { pct: 50 } } }, { ...toolEnd("c1"), result: { details: {} } }, CALL_END, CLOSE]);
    expect(r.of("tool.done")).toMatchObject([{ more: true, content: [], outcome: "ok", uiData: { pct: 50 } }, { content: [], outcome: "ok" }]);
    expect(blocks(r)[1]).not.toHaveProperty("preliminary");
  });

  it("maps images, and carries an unknown content part whole", () => {
    const r = run([...OPEN, ...callReply(call("c1")), toolEnd("c1", {}, { content: [{ type: "image", data: "AA==", mimeType: "image/png" }, { type: "new", v: 1 }] }), CALL_END, CLOSE]);
    expect(blocks(r)[1]!["content"]).toMatchObject([{ type: "image", source: { type: "base64", mediaType: "image/png", data: "AA==" } }, { type: "provider-raw", raw: { type: "new", v: 1 } }]);
  });

  it("uses the event's error flag, not the one inside the result", () => {
    const r = run([...OPEN, ...callReply(call("c1")), toolEnd("c1", { isError: false }, { isError: true }), CALL_END, CLOSE]);
    expect(blocks(r)[1]).toMatchObject({ outcome: "ok" });
  });

  it("re-mints an id used twice in one run, and pairs each result", () => {
    const again = callReply(call("c1", { x: 2 }));
    const r = run([...OPEN, ...callReply(call("c1", { x: 1 })), toolEnd("c1", {}, { content: [text("one")] }), toolMsg("c1"), CALL_END, { type: "turn_start" }, ...again, toolEnd("c1", {}, { content: [text("two")] }), toolMsg("c1"), CALL_END, CLOSE]);
    expect(blocks(r).filter((b) => b.type === "tool-result").map((b) => [b["toolCallId"], b["content"][0].text])).toEqual([["c1", "one"], ["c1~2", "two"]]);
  });

  it("lands a result the host supplied for an earlier run", () => {
    const r = run([...OPEN, toolMsg("old", { content: [text("late")] }), ...textReply(), CLOSE]);
    expect(r.of("tool.start")).toHaveLength(0);
    expect(r.of("tool.done")).toMatchObject([{ toolCallId: "old", messageId: `${r.turn.turnId}:old:result` }]);
  });

  it("carries a tool event that arrives after the close, and never lands it", () => {
    const r = run([...OPEN, ...callReply(call("c1")), CALL_END, CLOSE, toolEnd("c1")]);
    expect(r.of("tool.done")).toHaveLength(0);
    expect(r.of("ext.silverprotocol.frame")).toMatchObject([{ kind: "tool_execution_end" }]);
  });

  it("carries a tool end for a call this run never opened", () => {
    const r = run([...OPEN, toolEnd("stray"), ...textReply(), CLOSE]);
    expect(r.of("tool.done")).toHaveLength(0);
    expect(r.of("ext.silverprotocol.frame")).toHaveLength(1);
  });

  it("lets the host replace or drop details, and drops them when its function throws", () => {
    const natives = [...OPEN, ...callReply(call("c1")), toolEnd("c1", {}, { details: { path: "/secret" } }), CALL_END, CLOSE];
    expect(blocks(run(natives, { redactDetails: () => ({ path: "…" }) }))[1]).toMatchObject({ uiData: { path: "…" } });
    for (const redactDetails of [() => undefined, () => { throw new Error("x"); }]) {
      expect(JSON.stringify(run(natives, { redactDetails }).out)).not.toContain("/secret");
    }
  });
});

describe("how a run ends", () => {
  const ended = (m: Obj, aborted = false) => run([...OPEN, ...reply(m), CLOSE], {}, aborted).turn;

  it.each([
    ["stop", undefined, "stop"],
    ["length", undefined, "token_limit"],
    ["toolUse", undefined, "tool_call"],
    ["stop", ["anthropic-messages", "pause_turn"], "pause_turn"],
    ["length", ["bedrock-converse-stream", "model_context_window_exceeded"], "context_window_exceeded"],
    ["stop", ["a-custom-api", "pause_turn"], "stop"],
  ])("%s with raw %j closes as %s", (stopReason, raw, finishReason) => {
    const m = msg([text("x")], { stopReason, ...(raw !== undefined ? { api: raw[0], rawStopReason: raw[1] } : {}) });
    expect(ended(m)).toMatchObject({ outcome: { type: "success" }, finishReason });
  });

  it.each([
    ["anthropic-messages", "refusal", "refusal"],
    ["google-generative-ai", "SAFETY", "safety_blocked"],
    ["google-vertex", "MALFORMED_FUNCTION_CALL", "malformed_tool_call"],
    ["openai-completions", "content_filter", "safety_blocked"],
    ["openai-responses", "incomplete.content_filter", "safety_blocked"],
  ])("an error from %s with raw %s keeps its reason", (api, rawStopReason, finishReason) => {
    const t = ended(msg([], { stopReason: "error", errorMessage: "E", api, rawStopReason }));
    expect(t).toMatchObject({ outcome: { type: "error", message: "E" }, finishReason });
    expect(t.safety).toEqual(finishReason === "safety_blocked" ? [{ category: rawStopReason }] : undefined);
  });

  it("closes a plain failure as an error, whatever the raw stop reason says", () => {
    const r = run([...OPEN, ...reply(msg([], { stopReason: "error", errorMessage: "socket", rawStopReason: "end_turn" })), CLOSE]);
    expect(r.of("turn.error")).toMatchObject([{ message: "socket" }]);
    expect(r.of("turn.error")[0]).not.toHaveProperty("code");
    expect(r.messages[0]!.metadata).toMatchObject({ rawStopReason: "end_turn" });
  });

  it("closes a deferred reply as other, with the raw reason", () => {
    const r = run([...OPEN, ...reply(msg([], { stopReason: "deferred", deferred: { id: "d1", provider: "p", modelId: "m", api: "a", data: { k: "PRIVATE" } } })), CLOSE]);
    expect(r.turn).toMatchObject({ finishReason: "other", finishReasonRaw: "deferred" });
    expect(r.messages[0]!.metadata).toMatchObject({ deferred: { id: "d1" } });
    expect(JSON.stringify(r.out)).not.toContain("PRIVATE");
  });

  it("reads a cancel from the signal, but not over a finished answer", () => {
    expect(ended(msg([call("c1")], { stopReason: "toolUse" }), true).outcome).toEqual({ type: "aborted", reason: "cancelled" });
    expect(ended(msg([text("x")]), true).outcome).toEqual({ type: "success" });
    expect(ended(msg([text("x")], { stopReason: "length" }), true).outcome).toEqual({ type: "success" });
    expect(ended(msg([], { stopReason: "aborted" })).outcome).toEqual({ type: "aborted", reason: "cancelled" });
  });

  it("reports the first failure when a hook throws after it", () => {
    const first = msg([text("p")], { stopReason: "error", errorMessage: "529" });
    const second = msg([text("")], { stopReason: "error", errorMessage: "hook" });
    const r = run([...OPEN, start(), end(first), { type: "message_start", message: second }, end(second), turnEnd(second), CLOSE]);
    expect(r.turn.outcome).toMatchObject({ message: "529" });
  });

  it("closes with the host's error when the run itself threw", () => {
    const r = run([...OPEN, ...textReply(), { type: PI_HOST_ERROR, message: "boom", code: "E1" }]);
    expect(r.of("turn.error")).toMatchObject([{ message: "boom", code: "E1", usage: { inputTokens: 15 } }]);
  });
});

describe("approvals", () => {
  const ask = { type: PI_HOST_ASK, ask: { askId: "a1", kind: "approval", message: "Run t?", toolCallId: "c1" } };
  const blocked = (terminate: boolean) => toolEnd("c1", { isError: true, durationMs: undefined }, { content: [text("no")], ...(terminate ? { terminate: true } : {}) });

  it("closes paused when the call was parked for an answer", () => {
    const r = run([...OPEN, ...callReply(call("c1")), ask, blocked(true), toolMsg("c1"), CALL_END, CLOSE]);
    expect(r.of("hitl.ask")).toHaveLength(1);
    expect(r.turn).toMatchObject({ finishReason: "paused", outcome: { type: "paused", asks: [{ askId: "a1", toolCallId: "c1" }] } });
  });

  it("is not paused once the call ran, or was blocked without parking", () => {
    for (const done of [toolEnd("c1"), blocked(false)]) {
      const r = run([...OPEN, ...callReply(call("c1")), ask, done, toolMsg("c1"), CALL_END, { type: "turn_start" }, ...textReply(), CLOSE]);
      expect(r.turn.outcome).toEqual({ type: "success" });
    }
  });

  it("never guesses a pause or a refusal", () => {
    const r = run([...OPEN, ...callReply(call("c1")), blocked(true), toolMsg("c1"), CALL_END, CLOSE]);
    expect(r.turn).toMatchObject({ outcome: { type: "success" }, finishReason: "tool_call" });
    expect(blocks(r)[1]).toMatchObject({ outcome: "error" });
  });

  it("records a refusal the host reports, only for a call that did not run", () => {
    const denied = { type: PI_HOST_DENIED, toolCallId: "c1" };
    const of = (done: Obj) => blocks(run([...OPEN, ...callReply(call("c1")), denied, done, CALL_END, CLOSE]))[1]!["outcome"];
    expect(of(blocked(false))).toBe("denied");
    expect(of(toolEnd("c1"))).toBe("ok");
  });

  it("carries a malformed ask instead of emitting it", () => {
    const r = run([...OPEN, { type: PI_HOST_ASK, ask: { kind: "nope" } }, ...textReply(), CLOSE]);
    expect(r.of("hitl.ask")).toHaveLength(0);
    expect(r.of("ext.silverprotocol.frame")).toHaveLength(1);
  });
});

describe("usage", () => {
  it("adds the cache back into input, and sums the run's calls", () => {
    const r = run([...OPEN, ...textReply(), { type: "turn_start" }, ...textReply(), CLOSE]);
    expect(r.messages[0]!.usage).toEqual({ inputTokens: 15, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, reasoningTokens: 1, totalTokens: 20, costUsd: 0.3 });
    expect(r.turn.usage).toMatchObject({ inputTokens: 30, outputTokens: 10, totalTokens: 40, costUsd: 0.6 });
  });

  it("omits a total that disagrees with its parts, and keeps Pi's figure aside", () => {
    const r = run([...OPEN, ...reply(msg([text("x")], { usage: { ...USAGE, totalTokens: 99 } })), CLOSE]);
    expect(r.turn.usage).not.toHaveProperty("totalTokens");
    expect(r.messages[0]!.metadata).toMatchObject({ providerTotalTokens: 99 });
  });

  it("does not count an assistant message the host injected", () => {
    const injected = msg([text("earlier")]);
    const r = run([...OPEN, { type: "message_start", message: injected }, end(injected), ...textReply(), CLOSE]);
    expect(r.messages).toHaveLength(2);
    expect(r.turn.usage).toMatchObject({ inputTokens: 15 });
  });
});

describe("what stays off the stream", () => {
  const system = end({ role: "system", content: "PROMPT", sections: { a: "SECTION" }, toolsAdded: [{ name: "t", description: "SCHEMA", parameters: {} }], timestamp: 1 });

  it("marks a system message without its content, unless the host asks for it", () => {
    const natives = [...OPEN, system, ...textReply(), CLOSE];
    const r = run(natives);
    expect(r.of("ext.silverprotocol.omitted")).toMatchObject([{ what: "system-message", toolsAdded: 1, toolsRemoved: 0 }]);
    expect(JSON.stringify(r.out)).not.toMatch(/PROMPT|SECTION|SCHEMA/);
    expect(JSON.stringify(run(natives, { systemMessages: true }).of("ext.silverprotocol.unparsed"))).toMatch(/PROMPT.*SECTION.*SCHEMA/);
  });

  it("keeps only the type and code of a diagnostic", () => {
    const m = msg([text("x")], { diagnostics: [{ type: "d", timestamp: 1, error: { message: "MSG", stack: "STACK", code: 7 }, details: { url: "URL" } }] });
    const r = run([...OPEN, ...reply(m), CLOSE]);
    expect(r.messages[0]!.metadata).toMatchObject({ diagnostics: [{ type: "d", code: 7 }] });
    expect(JSON.stringify(r.out)).not.toMatch(/MSG|STACK|URL/);
  });

  it("emits user messages only when asked", () => {
    const natives = [...OPEN, end({ role: "user", content: "hi", timestamp: 1 }), ...textReply(), CLOSE];
    expect(run(natives).messages.map((m) => m.role)).toEqual(["assistant"]);
    expect(run(natives, { userMessages: true }).messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("emits no __proto__ member from arguments, details or a frame", () => {
    const own = JSON.parse('{"__proto__":{"polluted":1},"x":1}');
    const m = msg([call("c1", own)], { stopReason: "toolUse" });
    const r = run([...OPEN, start(), end(m), toolEnd("c1", {}, { details: own, structuredContent: own }), CALL_END, { type: "new_event", v: own }, CLOSE]);
    expect(JSON.stringify(r.out)).not.toContain("polluted");
    expect(blocks(r)[0]!["input"]).toEqual({ x: 1 });
  });
});

describe("push never throws", () => {
  it("carries unknown events and non-events", () => {
    const r = run([...OPEN, { type: "new_event", v: 1 }, end({ role: "note", text: "x" }), null, 7, "s", ...textReply(), CLOSE]);
    expect(r.of("ext.silverprotocol.frame")).toMatchObject([{ kind: "new_event", frame: { v: 1 } }, { kind: "note" }]);
    expect(r.of("ext.silverprotocol.unparsed").map((e) => e["native"])).toEqual([null, 7, "s"]);
  });

  it("turns a native it cannot read into one error event and goes on", () => {
    const trap = { type: "message_end", get message(): never { throw new Error("SECRET"); } };
    const r = run([...OPEN, trap, ...textReply(), CLOSE]);
    expect(r.of("error")).toMatchObject([{ message: "normalizer error" }]);
    expect(JSON.stringify(r.out)).not.toContain("SECRET");
    expect(r.turn.outcome).toEqual({ type: "success" });
  });

  it("survives a wrong type in every member of every event", () => {
    const good = [...OPEN, ...textReply(), ...callReply(call("c1")), toolEnd("c1"), toolMsg("c1"), CALL_END, CLOSE];
    const junk = [undefined, null, 0, "", "x", [], {}, [null], () => 1, 1n];
    for (let i = 0; i < good.length; i++) {
      for (const path of paths(good[i]!)) {
        for (const j of junk) {
          const bad = structuredClone(good[i]!);
          set(bad, path, j);
          const n = createPiNormalizer({ invokeId: "i" });
          const out = good.flatMap((e, k) => n.push(k === i ? bad : e)).concat(n.flush());
          for (const e of out) expect(AgEvent.safeParse(e).success, `${JSON.stringify(path)} ${typeof j}`).toBe(true);
        }
      }
    }
  });
});

function paths(o: unknown, at: string[] = [], depth = 4): string[][] {
  if (typeof o !== "object" || o === null || depth === 0) return [];
  return Object.entries(o).flatMap(([k, v]) => (k === "partial" ? [] : [[...at, k], ...paths(v, [...at, k], depth - 1)]));
}
function set(o: Obj, path: string[], v: unknown): void {
  let at = o as any;
  for (const k of path.slice(0, -1)) at = at[k];
  at[path.at(-1)!] = v;
}
