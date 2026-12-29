/**
 * Rule-by-rule tests for `@silverprotocol/pi`. The natives have the shapes the
 * Pi 1.11.0 `Agent` emits, written by hand so that provider quirks its fake
 * provider cannot produce are covered too. recorded.test.ts replays real runs.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, INVALID_REQUEST_TEXT, REQUEST_FAILED, TOOL_FAILED, UnsupportedOptionError, reduce } from "@silverprotocol/core";
import { PI_HOST_ASK, PI_HOST_DENIED, PI_HOST_ERROR, createPiNormalizer } from "./index.js";
import type { PiNormalizerOptions } from "./index.js";

type Obj = { [k: string]: unknown };
type Ev = { type: string; [k: string]: any };

const USAGE = { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, reasoning: 1, totalTokens: 20, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } };
const text = (t: string, more: Obj = {}): Obj => ({ type: "text", text: t, ...more });
const thinking = (t: string, more: Obj = {}): Obj => ({ type: "thinking", thinking: t, ...more });
const call = (id: string, args: Obj = {}, more: Obj = {}): Obj => ({ type: "toolCall", id, name: "t", arguments: args, ...more });
const msg = (content: Obj[], more: Obj = {}): Obj => ({ role: "assistant", content, api: "anthropic-messages", provider: "anthropic", model: "m-1", usage: USAGE, stopReason: "stop", thinkingLevel: "off", timestamp: 1, ...more });
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
/** What Pi reports when a hook or listener threw: no usage and no thinking level. */
const report = (errorMessage: string, more: Obj = {}): Obj => msg([text("")], { stopReason: "error", errorMessage, usage: ZERO, thinkingLevel: undefined, ...more });
const whole = (m: Obj): Obj[] => [{ type: "message_start", message: m }, end(m)];
const upd = (type: string, i: number, content: Obj[], more: Obj = {}, m: Obj = {}): Obj => {
  const message = msg(content, { stopReason: "pending", ...m });
  return { type: "message_update", message, assistantMessageEvent: { type, contentIndex: i, partial: message, ...more } };
};
const start = (m: Obj = {}): Obj => ({ type: "message_start", message: msg([], { stopReason: "pending", ...m }) });
const end = (m: Obj): Obj => ({ type: "message_end", message: m });
const turnEnd = (m: Obj): Obj => ({ type: "turn_end", message: m, toolResults: [] });
const OPEN: Obj[] = [{ type: "agent_start" }, { type: "turn_start" }];
const CLOSE: Obj = { type: "agent_end", messages: [] };
/** For the tests that tell failures apart by their reason, which is off by default. */
const REASON: PiNormalizerOptions = { carryErrorText: true };
/** One model reply that streamed nothing but its start. */
const reply = (m: Obj): Obj[] => [start(), end(m), turnEnd(m)];
const textReply = (t = "ok"): Obj[] => [start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, [text(t)], { delta: t }), upd("text_end", 0, [text(t)], { content: t }), end(msg([text(t)])), turnEnd(msg([text(t)]))];
const toolEnd = (id: string, more: Obj = {}, result: Obj = {}): Obj => ({ type: "tool_execution_end", toolCallId: id, toolName: "t", isError: false, durationMs: 4, result: { content: [text("r")], details: {}, ...result }, ...more });
const toolMsg = (id: string, more: Obj = {}): Obj => end({ role: "toolResult", toolCallId: id, toolName: "t", content: [text("r")], details: {}, isError: false, timestamp: 2, ...more });
const callReply = (...calls: Obj[]): Obj[] => { const m = msg(calls, { stopReason: "toolUse" }); return [start(), end(m)]; };
const CALL_END = turnEnd(msg([call("c1")], { stopReason: "toolUse" }));

/** Normalizes one list of natives, and checks what must hold for every one. */
function run(natives: unknown[], options: PiNormalizerOptions = {}, aborted = false, faults = 0) {
  const n = createPiNormalizer({ invokeId: "i", threadId: "T", ...options });
  const signal = { aborted };
  const out = [...natives.flatMap((e) => n.push(e, signal)), ...n.flush()] as Ev[];
  for (const e of out) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
  expect(out.map((e) => e["seq"])).toEqual(out.map((_, i) => i));
  // The last-resort guard hides a fault behind an error event. Expect none.
  expect(out.filter((e) => e.type === "error" && e["message"] === "normalizer error")).toHaveLength(faults);
  // Whatever opens is closed, once, by its own event.
  for (const [open, close] of [["turn.start", /^turn\.(done|error|abort)$/], ["step.start", /^step\.done$/], ["message.start", /^message\.end$/]] as const) {
    const id = (e: Ev) => (open === "turn.start" ? e["turnId"] : e["id"]);
    expect(out.filter((e) => close.test(e.type)).map(id).sort()).toEqual(out.filter((e) => e.type === open).map(id).sort());
  }
  // One message and one step at a time, and none left open when the turn closes or a message is withdrawn.
  const open = { "message.start": false, "step.start": false };
  for (const e of out) {
    if (e.type === "message.start" || e.type === "step.start") {
      expect(open[e.type], `${e.type} ${e["id"]} opens over another`).toBe(false);
      open[e.type] = true;
    } else if (e.type === "message.end") open["message.start"] = false;
    else if (e.type === "step.done") open["step.start"] = false;
    else if (/^(turn\.(done|error|abort)|message\.remove)$/.test(e.type)) {
      expect(open["message.start"], `${e.type} over an open message`).toBe(false);
      if (e.type !== "message.remove") expect(open["step.start"], `${e.type} over an open step`).toBe(false);
    }
  }
  const withdrawn = new Set(out.filter((e) => e.type === "message.remove").map((e) => e["id"]));
  for (const kind of ["text", "reasoning"]) {
    const kept = (type: string) => out.filter((e) => e.type === `${kind}.${type}` && !withdrawn.has(e["messageId"])).map((e) => e["id"]).sort();
    expect(kept("end")).toEqual(kept("start"));
  }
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
    const m = msg([text("")], { stopReason: "error", errorMessage: "L1", usage: ZERO });
    const r = run([{ type: "message_start", message: m }, end(m), turnEnd(m), CLOSE], REASON);
    expect(r.out[0]!.type).toBe("turn.start");
    expect(r.turn.outcome).toEqual({ type: "error", message: "L1" });
    expect(r.turn.usage).toBeUndefined();
    expect(blocks(r)).toEqual([]);
  });

  it("gives a failure tail after the close its own turn, and ignores a bare repeated agent_end", () => {
    const m = msg([], { stopReason: "error", errorMessage: "late" });
    const r = run([...OPEN, ...textReply(), CLOSE, { type: "message_start", message: m }, end(m), turnEnd(m), CLOSE, CLOSE]);
    expect(r.turns.map((t) => t.outcome?.type)).toEqual(["success", "error"]);
    expect(run([...OPEN, ...textReply(), CLOSE, CLOSE]).turns).toHaveLength(1);
    expect(run([...OPEN, { type: PI_HOST_ERROR, message: "x" }, CLOSE]).turns).toHaveLength(1);
  });

  it("opens the turn on whichever run event comes first", () => {
    const user = { role: "user", content: "hi", timestamp: 1 };
    const firsts = [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: user }, end(user), start(), upd("text_start", 0, [text("")]), turnEnd(msg([])), CLOSE];
    for (const e of firsts) expect(createPiNormalizer().push(e)[0]).toMatchObject({ type: "turn.start", threadId: "pi" });
  });

  it("does not open a turn for a tool event or a host event", () => {
    for (const e of [toolEnd("c1"), { type: PI_HOST_DENIED, toolCallId: "c1" }]) expect(run([e]).of("turn.start")).toHaveLength(0);
  });

  it("survives options and signals of the wrong type", () => {
    for (const o of [null, { threadId: 7, invokeId: {} }, { threadId: "", invokeId: "" }]) {
      const e = createPiNormalizer(o as never).push({ type: "agent_start" })[0];
      expect(AgEvent.safeParse(e).success).toBe(true);
      expect(e).toMatchObject({ threadId: "pi" });
    }
    const n = createPiNormalizer();
    const trap = { get aborted(): boolean { throw new Error("x"); } };
    expect([...OPEN, ...callReply(call("c1")), CALL_END, CLOSE].flatMap((e) => n.push(e, trap)).at(-1)).toMatchObject({ type: "turn.done", finishReason: "tool_call" });
  });

  it("starts every turn clean", () => {
    const denied = { type: PI_HOST_DENIED, toolCallId: "c1" };
    const pending = { type: PI_HOST_ASK, ask: { askId: "old", kind: "approval" } };
    const begin = { type: "tool_execution_start", toolCallId: "c1", toolName: "t", args: {} };
    const failed = msg([], { stopReason: "error", errorMessage: "first run" });
    const failure = [...reply(failed), CLOSE];
    // What the first run leaves behind, then a second run on the same normalizer.
    const leftovers: Obj[][] = [
      [...callReply(call("c1")), denied],
      [pending],
      [...callReply(call("c1"))],
      [...callReply(call("c1")), begin],
      [...callReply(call("c1"), call("c1")), begin, begin, toolEnd("c1")],
      [...callReply(call("c1")), begin, toolEnd("c1")],
    ];
    for (const left of leftovers) {
      const second = [...OPEN, ...callReply(call("c1")), begin, toolEnd("c1", { isError: true, durationMs: undefined }), toolMsg("c1"), CALL_END, { type: "turn_start" }, ...textReply(), CLOSE];
      const r = run([...OPEN, ...left, ...failure, ...second]);
      expect(r.turns.map((t) => t.outcome?.type)).toEqual(["error", "success"]);
      expect(r.turns[1]!.usage).toMatchObject({ inputTokens: 30 });
      const inSecond = (type: string) => r.out.slice(r.out.findIndex((e) => e.type === "turn.start" && e["turnId"] === r.turns[1]!.turnId)).filter((e) => e.type === type);
      expect(inSecond("tool.done").map((e) => [e["toolCallId"], e["outcome"]])).toEqual([[inSecond("tool.start")[0]!["toolCallId"], "error"]]);
      expect(inSecond("ext.silverprotocol.frame")).toHaveLength(0);
    }
    const empty = run([...OPEN, ...failure, { type: "agent_start" }, CLOSE]);
    expect(empty.turns[1]).toMatchObject({ outcome: { type: "success" }, finishReason: "unknown" });
    const again = run([...OPEN, ...failure, ...OPEN, ...reply(msg([], { stopReason: "error", errorMessage: "second run" })), CLOSE], REASON);
    expect(again.of("turn.error").map((e) => e["message"])).toEqual(["first run", "second run"]);
  });

  it("keeps a run whole when another listener hid part of it", () => {
    const body = [upd("text_start", 0, [text("")]), upd("text_delta", 0, [text("ok")], { delta: "ok" }), end(msg([text("ok")])), turnEnd(msg([text("ok")]))];
    for (const natives of [[...OPEN, ...body, CLOSE], [{ type: "agent_start" }, ...textReply(), CLOSE], [...OPEN, ...textReply().slice(0, -1), CLOSE]]) {
      const r = run(natives);
      expect(blocks(r)).toMatchObject([{ text: "ok" }]);
      expect(r.turn).toMatchObject({ outcome: { type: "success" }, finishReason: "stop", usage: { inputTokens: 15 } });
    }
    // Turn ends hidden: the open step still closes, whatever comes next.
    const cut = [...OPEN, ...textReply().slice(0, -1)];
    expect(run([...cut, { type: "turn_start" }, ...textReply(), CLOSE]).of("step.done")).toHaveLength(2);
    expect(run([...OPEN, ...callReply(call("c1")), CLOSE], {}, true).turn.outcome).toMatchObject({ type: "aborted" });
    // Only the second reply's messages hidden: its usage still counts.
    expect(run([...OPEN, ...textReply(), { type: "turn_start" }, turnEnd(msg([text("b")])), CLOSE]).turn.usage).toMatchObject({ inputTokens: 30 });
    // A reply Pi began and whose end was hidden.
    const begun = run([...OPEN, start(), upd("text_start", 0, [text("")]), turnEnd(msg([text("b")])), CLOSE]);
    expect(begun.turn.usage).toMatchObject({ inputTokens: 15 });
    // A reply that never streamed, then the stream is cut.
    const m = msg([text("whole")]);
    expect(run([...OPEN, { type: "message_start", message: m }, end(m)]).messages[0]!.usage).toMatchObject({ inputTokens: 15 });
    const bare = run([CLOSE]);
    expect(bare.turn).toMatchObject({ outcome: { type: "success" }, finishReason: "unknown" });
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

  it("adds text that only the end event has", () => {
    const r = run([...OPEN, start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, [text("a")], { delta: "a" }), upd("text_delta", 0, [text("ab")], { delta: "b" }), upd("text_end", 0, [text("abc")], { content: "abc" })]);
    expect(blocks(r)[0]).toMatchObject({ text: "abc" });
    expect(run([...OPEN, start(), upd("text_end", 0, [text("abc")], { content: "abc" })]).of("text.end")).toHaveLength(0);
  });

  it("sends a signature once when it did not change", () => {
    const c = [text("a", { textSignature: "S" })];
    const r = run([...OPEN, start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, c, { delta: "a" }), upd("text_end", 0, c, { content: "a" }), end(msg(c)), turnEnd(msg(c)), CLOSE]);
    expect(JSON.stringify(r.out).match(/textSignature/g)).toHaveLength(1);
  });

  it.each([["bedrock-converse-stream", "anthropic"], ["google-vertex", "google"]])("keeps a %s signature opaque", (api, provider) => {
    const r = run([...OPEN, start({ api }), end(msg([thinking("h", { thinkingSignature: "S" })], { api }))]);
    expect(blocks(r)[0]).toMatchObject({ opaque: { kind: "signature", value: "S", provider } });
    expect(blocks(r)[0]).not.toHaveProperty("providerMetadata");
  });

  it("keeps a replay string it cannot classify as provider metadata only", () => {
    for (const [api, value] of [["openai-completions", "S"], ["openai-responses", "not json"], ["openai-responses", '{"id":"rs"}']] as const) {
      const r = run([...OPEN, start({ api }), end(msg([thinking("h", { thinkingSignature: value })], { api }))]);
      expect(blocks(r)[0]).toMatchObject({ providerMetadata: { thinkingSignature: value } });
      expect(blocks(r)[0]).not.toHaveProperty("opaque");
    }
  });

  describe("a blank line Pi streams after a reasoning part", () => {
    const part = (t: string) => upd("thinking_delta", 0, [thinking("")], { delta: t });
    const open = [...OPEN, start(), upd("thinking_start", 0, [thinking("")])];
    const deltas = (r: ReturnType<typeof run>) => r.of("reasoning.delta").map((e) => e["delta"]);

    it("is dropped when the finished text leaves it out, and nothing is withdrawn", () => {
      const c = [thinking("one\n\ntwo"), text("answer")];
      const r = run([...open, part("one"), part("\n\n"), part("t"), part("wo"), part("\n\n"), upd("thinking_end", 0, c, { content: "one\n\ntwo" }), end(msg(c)), turnEnd(msg(c)), CLOSE]);
      expect(deltas(r)).toEqual(["one", "\n\nt", "wo"]);
      expect(r.of("message.remove")).toHaveLength(0);
      expect(r.messages).toHaveLength(1);
      expect(blocks(r)).toMatchObject([{ type: "reasoning", text: "one\n\ntwo" }, { type: "text", text: "answer" }]);
    });

    it("is dropped when only the message end says so", () => {
      const c = [thinking("one")];
      const r = run([...open, part("one"), part("\n"), part("\n"), end(msg(c)), turnEnd(msg(c)), CLOSE]);
      expect(blocks(r)).toMatchObject([{ text: "one" }]);
      expect(r.of("message.remove")).toHaveLength(0);
    });

    it("is kept when the finished text has it", () => {
      const c = [thinking("one\n\n")];
      expect(blocks(run([...open, part("one"), part("\n\n"), end(msg(c)), turnEnd(msg(c)), CLOSE]))).toMatchObject([{ text: "one\n\n" }]);
    });

    it("is dropped when the reply never finishes, so no close adds content", () => {
      const n = createPiNormalizer({ invokeId: "i" });
      [...open, part("one"), part("\n\n")].forEach((e) => n.push(e));
      expect(n.flush().map((e) => e.type)).toEqual(["reasoning.end", "message.end", "step.done", "turn.abort"]);
      const next = run([...open, part("one"), part("\n\n"), ...textReply(), CLOSE]);
      expect(blocks(next)).toMatchObject([{ text: "one" }, { text: "ok" }]);
    });

    it("still withdraws a reply whose reasoning really changed", () => {
      const c = [thinking("other")];
      const r = run([...open, part("one"), part("\n\n"), end(msg(c)), turnEnd(msg(c)), CLOSE]);
      expect(r.of("message.remove")).toHaveLength(1);
      expect(blocks(r)).toMatchObject([{ text: "other" }]);
    });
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
    const r = run([...OPEN, start(), upd("toolcall_start", 0, c), upd("toolcall_end", 0, c, { toolCall: c[0] }), end(msg(c)), turnEnd(msg(c)), CLOSE], REASON);
    expect(blocks(r)[0]).toMatchObject({ input: {}, toolMetadata: { argumentsError: "bad json: {x" } });
    expect(blocks(r)[0]!["toolMetadata"]).not.toHaveProperty("piToolCallId");
    const twice = run([...OPEN, ...callReply(call("c1"), c[0]!)], REASON);
    expect(blocks(twice)[1]).toMatchObject({ toolMetadata: { argumentsError: "bad json: {x", piToolCallId: "c1" } });
  });

  it("streams a call's arguments once, or sends them whole when they never streamed", () => {
    const seen = [call("c1", { x: 1 })];
    const deltas = ['{"x"', ":1", "}"].map((delta) => upd("toolcall_delta", 0, seen, { delta }));
    const streamed = run([...OPEN, start(), upd("toolcall_start", 0, seen), ...deltas, end(msg(seen))]);
    expect(streamed.of("tool.args.delta").map((e) => e["delta"])).toEqual(['{"x"', ":1", "}"]);
    for (const natives of [[start(), end(msg(seen))], [start(), upd("toolcall_end", 0, [], { toolCall: seen[0] }), end(msg(seen))]]) {
      const r = run([...OPEN, ...natives]);
      expect(r.of("tool.start")).toHaveLength(1);
      expect(r.of("tool.args.assembled")).toMatchObject([{ input: { x: 1 } }]);
    }
    expect(run([...OPEN, start(), end(msg(seen))]).of("tool.args.delta")).toMatchObject([{ delta: '{"x":1}' }]);
  });

  it("withdraws a message whose final text contradicts what streamed, with fresh call ids", () => {
    const seen = [text("draft"), call("c1")];
    const fin = msg([text("final"), call("c1")], { stopReason: "toolUse" });
    const r = run([...OPEN, start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, seen, { delta: "draft" }), upd("toolcall_start", 1, seen), end(fin), toolEnd("c1"), toolMsg("c1"), turnEnd(fin), CLOSE]);
    expect(r.of("message.remove")).toHaveLength(1);
    expect(blocks(r)).toMatchObject([{ text: "final" }, { type: "tool-call", toolCallId: "c1~2", toolMetadata: { piToolCallId: "c1" } }, { type: "tool-result", toolCallId: "c1~2" }]);
  });

  it.each<[string, Obj[], Obj[], Obj, number]>([
    ["the same content", [text("ab"), call("c1")], [text("ab"), call("c1")], {}, 0],
    ["longer text", [text("ab")], [text("abc")], {}, 0],
    ["shorter text", [text("ab")], [text("a")], {}, 1],
    ["shorter text of a failed reply", [text("ab")], [text("a")], { stopReason: "error" }, 0],
    ["other text of a failed reply", [text("ab")], [text("x")], { stopReason: "error" }, 1],
    ["no content", [text("ab")], [], {}, 1],
    ["no content of a cancelled reply", [text("ab")], [], { stopReason: "aborted" }, 0],
    ["reasoning where text was", [text("ab")], [thinking("ab")], {}, 1],
    ["text where a call was", [call("c1")], [text("ab")], {}, 1],
    ["another call id", [call("c1")], [call("c2")], {}, 1],
    ["another tool name", [call("c1")], [call("c1", {}, { name: "u" })], {}, 1],
  ])("on a final message with %s", (_name, seen, fin, more, removed) => {
    const streamed = seen.flatMap((c, i): Obj[] => (c["type"] === "text" ? [upd("text_start", i, seen), upd("text_delta", i, seen, { delta: c["text"] })] : [upd("toolcall_start", i, seen)]));
    const m = msg(fin, more);
    const r = run([...OPEN, start(), ...streamed, end(m), turnEnd(m), CLOSE]);
    expect(r.of("message.remove")).toHaveLength(removed);
    if (removed === 1) expect(blocks(r)).toHaveLength(fin.length);
    if (_name === "longer text") expect(blocks(r)[0]).toMatchObject({ text: "abc" });
  });

  it("lands a result on the call that was sent again, not the withdrawn one", () => {
    const seen = [text("draft"), call("c1")];
    const fin = msg([text("final"), call("c1")], { stopReason: "toolUse" });
    const r = run([...OPEN, start(), upd("text_start", 0, seen), upd("text_delta", 0, seen, { delta: "draft" }), upd("toolcall_start", 1, seen), upd("toolcall_end", 1, seen, { toolCall: call("c1") }), end(fin), toolEnd("c1"), toolMsg("c1"), turnEnd(fin), CLOSE]);
    expect(r.of("tool.done")).toMatchObject([{ toolCallId: "c1~2" }]);
    expect(r.of("ext.silverprotocol.frame")).toHaveLength(0);
  });

  it("starts and completes a call as soon as Pi has finished it", () => {
    const c = [call("c1", { x: 1 })];
    const n = createPiNormalizer();
    const out = [...OPEN, start(), upd("toolcall_end", 0, c, { toolCall: c[0] })].flatMap((e) => n.push(e));
    expect(out.slice(-2).map((e) => e.type)).toEqual(["tool.start", "tool.args.assembled"]);
  });

  it("keeps every held argument delta, even equal ones", () => {
    const none = [call("", {}, { name: "" })];
    const r = run([...OPEN, start(), upd("toolcall_start", 0, none), upd("toolcall_delta", 0, none, { delta: "1" }), upd("toolcall_delta", 0, none, { delta: "1" }), upd("toolcall_delta", 0, [call("c9")], { delta: "2" })]);
    expect(r.of("tool.args.delta").map((e) => e["delta"])).toEqual(["1", "1", "2"]);
  });

  it("keeps an empty block that carries a signature, and drops one that does not", () => {
    const only = (c: Obj) => blocks(run([...OPEN, ...whole(msg([c]))]));
    expect(only(text("", { textSignature: "S" }))).toHaveLength(1);
    expect(only(thinking("", { thinkingSignature: "S" }))).toHaveLength(1);
    expect(only(text(""))).toHaveLength(0);
  });

  it("closes an open reply before any other message", () => {
    const half = [...OPEN, start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, [text("a")], { delta: "a" })];
    const r = run([...half, end({ role: "app_note", text: "n" }), ...textReply(), CLOSE]);
    const types = r.out.map((e) => e.type);
    expect(types.indexOf("message.end")).toBeLessThan(types.indexOf("ext.silverprotocol.frame"));
    expect(r.messages.map((m) => m.role)).toEqual(["assistant", "assistant"]);
  });

  it("reads messages with missing members", () => {
    for (const m of [null, {}, { role: "assistant" }, msg([], { usage: undefined })]) {
      expect(run([...OPEN, { type: "message_start", message: m }, end(m as Obj), turnEnd(m as Obj), CLOSE]).turns).toHaveLength(1);
    }
  });

  it("keeps streamed text when a failed call reports no content", () => {
    const fin = msg([], { stopReason: "error", errorMessage: "socket" });
    const r = run([...OPEN, start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, [text("par")], { delta: "par" }), upd("toolcall_start", 1, [text("par"), call("c1")]), upd("toolcall_delta", 1, [text("par"), call("c1")], { delta: '{"x":1}' }), end(fin), turnEnd(fin), CLOSE]);
    expect(blocks(r)).toMatchObject([{ text: "par" }, { type: "tool-call", toolCallId: "c1" }]);
    expect(r.of("message.remove")).toHaveLength(0);
    expect(r.of("tool.args.assembled")).toHaveLength(0); // the call was never finished
  });

  it("closes a message Pi abandoned, and counts the tokens it had reported", () => {
    const fail = msg([text("")], { stopReason: "error", errorMessage: "iterator threw", usage: ZERO });
    const r = run([...OPEN, start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, [text("par")], { delta: "par" }), { type: "message_start", message: fail }, end(fail), turnEnd(fail), CLOSE]);
    expect(r.of("message.start")).toHaveLength(2);
    expect(r.of("message.end")).toMatchObject([{ usage: { inputTokens: 15 } }, {}]);
    expect(r.of("message.end")[1]).not.toHaveProperty("usage");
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

describe("unfinished calls", () => {
  const half = [start(), upd("toolcall_start", 0, [call("c1")]), upd("toolcall_delta", 0, [call("c1")], { delta: '{"x":' })];
  const nameless = [start(), upd("toolcall_start", 0, [call("c1", {}, { name: "" })]), upd("toolcall_delta", 0, [call("c1", {}, { name: "" })], { delta: '{"x":' })];

  it("are not completed at flush", () => {
    const r = run([...OPEN, ...half]);
    expect(r.of("tool.start")).toHaveLength(1);
    expect(r.of("tool.args.assembled")).toHaveLength(0);
    expect(r.of("message.end")).toHaveLength(1);
  });

  it("are not started at flush without an id and a name", () => {
    expect(run([...OPEN, ...nameless]).of("tool.start")).toHaveLength(0);
    const noId = [start(), upd("toolcall_start", 0, [call("")]), upd("toolcall_delta", 0, [call("")], { delta: "{" })];
    expect(run([...OPEN, ...noId]).of("tool.start")).toHaveLength(0);
  });

  it("are not completed when Pi abandons the message", () => {
    const fail = msg([text("")], { stopReason: "error", errorMessage: "x" });
    const r = run([...OPEN, ...half, { type: "message_start", message: fail }, end(fail), turnEnd(fail), CLOSE]);
    expect(r.of("tool.args.assembled")).toHaveLength(0);
  });

  it("never take the result of a later call with the same id", () => {
    const cut = msg([], { stopReason: "error", errorMessage: "x" });
    const r = run([...OPEN, ...half, end(cut), { type: "turn_start" }, ...callReply(call("c1", { x: 2 })), toolEnd("c1"), toolMsg("c1"), CALL_END, CLOSE]);
    expect(r.of("tool.start").map((e) => e["toolCallId"])).toEqual(["c1", "c1~2"]);
    expect(r.of("tool.done")).toMatchObject([{ toolCallId: "c1~2" }]);
  });

  it("get a made-up id when the finished message has none, and still pair with their result", () => {
    const m = msg([call("", { x: 1 }), call("", { x: 2 })], { stopReason: "toolUse" });
    const r = run([...OPEN, start(), end(m), { type: "tool_execution_start", toolCallId: "", toolName: "t", args: {} }, toolEnd("", {}, { content: [text("one")] }), turnEnd(m), CLOSE]);
    const ids = r.of("tool.start").map((e) => e["toolCallId"]);
    expect(new Set(ids).size).toBe(2);
    expect(ids).not.toContain("");
    expect(r.of("tool.done")).toMatchObject([{ toolCallId: ids[0] }]);
  });
});

describe("tools", () => {
  it("names every call", () => {
    const streamed = [start(), upd("toolcall_start", 0, [call("c1")]), upd("toolcall_end", 0, [call("c1")], { toolCall: call("c1") }), end(msg([call("c1")]))];
    for (const natives of [streamed, callReply(call("c1"))]) expect(run([...OPEN, ...natives]).of("tool.start")).toMatchObject([{ toolCallId: "c1", name: "t" }]);
  });

  it("gives calls that share an id their own results, whichever ends first", () => {
    const begin = { type: "tool_execution_start", toolCallId: "c", toolName: "t", args: {} };
    const done = (n: number) => toolEnd("c", { durationMs: n }, { content: [text(`r${n}`)], structuredContent: { n } });
    const said = (n: number) => toolMsg("c", { durationMs: n, content: [text(`r${n}`)] });
    const m = turnEnd(msg([], { stopReason: "toolUse" }));
    const r = run([...OPEN, ...callReply(call("c", { x: 1 }), call("c", { x: 2 })), begin, begin, done(2), done(1), said(1), said(2), m, CLOSE]);
    expect(blocks(r).filter((b) => b.type === "tool-result")).toMatchObject([
      { toolCallId: "c", content: [{ text: "r1" }], structuredContent: { n: 1 } },
      { toolCallId: "c~2", content: [{ text: "r2" }], structuredContent: { n: 2 } },
    ]);
  });

  it("lands a shared-id result from its message when no end event fits", () => {
    const begin = { type: "tool_execution_start", toolCallId: "c", toolName: "t", args: {} };
    const r = run([...OPEN, ...callReply(call("c"), call("c")), begin, begin, toolEnd("c", {}, { content: [text("x")] }), toolMsg("c", { content: [text("y")] }), CALL_END, CLOSE]);
    expect(r.of("tool.done")).toMatchObject([{ toolCallId: "c", content: [{ text: "y" }] }]);
    expect(r.of("ext.silverprotocol.frame")).toHaveLength(1);
  });

  it("carries the results of calls that share an id when no message tells them apart", () => {
    const begin = { type: "tool_execution_start", toolCallId: "c", toolName: "t", args: {} };
    for (const last of [[CLOSE], [{ type: PI_HOST_ERROR, message: "x" }], []]) {
      const r = run([...OPEN, ...callReply(call("c"), call("c")), begin, begin, { type: "tool_execution_update", toolCallId: "c", toolName: "t", args: {}, partialResult: {} }, toolEnd("c"), CALL_END, ...last]);
      expect(r.of("tool.done")).toHaveLength(0);
      expect(r.of("ext.silverprotocol.frame").map((e) => e["kind"])).toEqual(["tool_execution_update", "tool_execution_end"]);
    }
  });

  it("carries the results of calls that share an id when the run is cancelled before their messages come", () => {
    const begin = { type: "tool_execution_start", toolCallId: "c", toolName: "t", args: {} };
    const batch = [...OPEN, ...callReply(call("c"), call("c")), begin, begin, toolEnd("c")];
    const fail = report("aborted", { stopReason: "aborted" });
    for (const natives of [batch, [...batch, CLOSE], [...batch, ...whole(fail), turnEnd(fail), CLOSE]]) {
      const r = run(natives, {}, true);
      expect(r.turns.map((t) => t.outcome?.type)).toEqual(["aborted"]);
      expect(r.of("tool.done")).toHaveLength(0);
      expect(r.of("ext.silverprotocol.frame").map((e) => e["kind"])).toEqual(["tool_execution_end"]);
    }
  });

  it("lands a result once, from the end event, with its host-side parts", () => {
    const usage = { ...USAGE };
    const r = run([...OPEN, ...callReply(call("c1")), { type: "tool_execution_start", toolCallId: "c1", toolName: "t", args: {} }, toolEnd("c1", {}, { details: { path: "/p" }, structuredContent: { n: 1 }, usage }), toolMsg("c1"), CALL_END, CLOSE]);
    expect(r.of("tool.done")).toHaveLength(1);
    expect(r.of("ext.silverprotocol.frame")).toHaveLength(0);
    expect(blocks(r)[1]).toMatchObject({ outcome: "ok", structuredContent: { n: 1 }, _meta: { "silverprotocol/piToolRun": { durationMs: 4, usage: { input: 10 }, detailsOmitted: true } } });
    expect(r.turn.usage).toMatchObject({ inputTokens: 15 }); // the tool's own spend is not added
  });

  it("sends progress as full snapshots and defaults missing content", () => {
    const r = run([...OPEN, ...callReply(call("c1")), { type: "tool_execution_update", toolCallId: "c1", toolName: "t", args: {}, partialResult: { details: { pct: 50 } } }, { ...toolEnd("c1"), result: { details: {} } }, CALL_END, CLOSE]);
    expect(r.of("tool.done")).toMatchObject([{ more: true, content: [], outcome: "ok" }, { content: [], outcome: "ok" }]);
    expect(blocks(r)[1]).not.toHaveProperty("preliminary");
  });

  it("maps images, and carries an unknown content part whole", () => {
    const r = run([...OPEN, ...callReply(call("c1")), toolEnd("c1", {}, { content: [{ type: "image", data: "AA==", mimeType: "image/png" }, { type: "new", v: 1 }, { type: "image", data: 1, mimeType: "image/png" }, { type: "image", data: "AA==" }, text("s", { textSignature: "S" })] }), CALL_END, CLOSE]);
    expect(blocks(r)[1]!["content"]).toMatchObject([{ type: "image", source: { type: "base64", mediaType: "image/png", data: "AA==" } }, { type: "provider-raw", raw: { type: "new", v: 1 } }, { type: "provider-raw" }, { type: "provider-raw" }, { type: "text", text: "s", providerMetadata: { textSignature: "S" } }]);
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
    expect(r.of("tool.done")).toMatchObject([{ toolCallId: "old", messageId: `${r.turn.turnId}:old:result`, _meta: { "silverprotocol/piToolRun": { toolName: "t" } } }]);
    // The same result again cannot land twice, and its id stays taken.
    const again = run([...OPEN, toolMsg("old"), toolMsg("old"), ...callReply(call("old")), CLOSE]);
    expect(again.of("tool.done")).toHaveLength(1);
    expect(again.of("ext.silverprotocol.frame")).toMatchObject([{ kind: "toolResult" }]);
    expect(again.of("tool.start")).toMatchObject([{ toolCallId: "old~2" }]);
  });

  it("lands a result whose end event was hidden, once", () => {
    const begin = { type: "tool_execution_start", toolCallId: "c1", toolName: "t", args: {} };
    for (const first of [[begin], []]) {
      const r = run([...OPEN, ...callReply(call("c1")), ...first, toolMsg("c1"), toolMsg("c1"), CALL_END, CLOSE]);
      expect(r.of("tool.done")).toMatchObject([{ toolCallId: "c1" }]);
      expect(r.of("ext.silverprotocol.frame")).toHaveLength(1);
    }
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

  it("never emits a tool's details, and marks that they were there", () => {
    const details = { path: "/secret" };
    const one = [...OPEN, ...callReply(call("c1"))];
    const done = [...one, toolEnd("c1"), toolMsg("c1"), CALL_END];
    const begin = { type: "tool_execution_start", toolCallId: "c", toolName: "t", args: {} };
    const paths: { [k: string]: Obj[] } = {
      "the result": [...one, toolEnd("c1", {}, { details }), toolMsg("c1", { details }), CALL_END, CLOSE],
      "progress": [...one, { type: "tool_execution_update", toolCallId: "c1", toolName: "t", args: {}, partialResult: { details } }],
      "a result the host supplied": [...OPEN, toolMsg("old", { details }), ...textReply(), CLOSE],
      "a repeated result message": [...done, { type: "turn_start" }, toolMsg("c1", { details }), ...textReply(), CLOSE],
      "an event after the close": [...done, CLOSE, toolEnd("c1", {}, { details })],
      "a result no message claims": [...OPEN, ...callReply(call("c"), call("c")), begin, begin, toolEnd("c", {}, { details }), CALL_END, CLOSE],
      "an unknown event": [...OPEN, { type: "tool_execution_new", toolCallId: "c1", details }, CLOSE],
      "an unknown event with a result": [...OPEN, { type: "tool_execution_new", toolCallId: "c1", result: { details } }, CLOSE],
      "an unknown event with progress": [...OPEN, { type: "tool_execution_new", toolCallId: "c1", partialResult: { details } }, CLOSE],
      "an unknown event with nested results": [...OPEN, { type: "batch_new", results: [{ toolCallId: "c1", details }] }, CLOSE],
      "an unknown event with a result message that names no call": [...OPEN, { type: "batch_new", messages: [{ role: "toolResult", details }] }, CLOSE],
      "a malformed host ask": [...OPEN, { type: PI_HOST_ASK, toolCallId: "c1", details }, CLOSE],
      "a native with no type": [...OPEN, { toolCallId: "c1", details }, CLOSE],
    };
    for (const [name, natives] of Object.entries(paths)) {
      const wire = JSON.stringify(run(natives).out);
      expect(wire, name).not.toMatch(/secret|path|"details"/);
      expect(wire.match(/"detailsOmitted":true/g), name).toHaveLength(1);
    }
  });

  it("carries a result message that comes a second time, and lands nothing twice", () => {
    const r = run([...OPEN, ...callReply(call("c1")), toolEnd("c1"), toolMsg("c1"), toolMsg("c1", { content: [text("again")] }), CALL_END, CLOSE]);
    expect(r.of("tool.done")).toHaveLength(1);
    expect(JSON.stringify(r.of("ext.silverprotocol.frame"))).toContain("again");
  });

  it("never emits the calls a tool made to other tools, and marks that there were some", () => {
    const nestedCalls = { calls: [{ id: "n1", name: "read", arguments: { path: "/secret" }, status: "ok" }], complete: true };
    const one = [...OPEN, ...callReply(call("c1"))];
    const mark = { nestedCallsOmitted: true };
    const repeated = run([...one, toolEnd("c1"), toolMsg("c1", { nestedCalls }), CALL_END, CLOSE]);
    expect(repeated.of("tool.done")).toHaveLength(1);
    expect(repeated.of("ext.silverprotocol.frame")).toMatchObject([{ kind: "toolResult", frame: { role: "toolResult", toolCallId: "c1", ...mark } }]);
    const landed = run([...one, toolMsg("c1", { nestedCalls }), CALL_END, CLOSE]);
    expect(landed.of("tool.done")).toMatchObject([{ _meta: { "silverprotocol/piToolRun": mark } }]);
    const unknown = run([...OPEN, { type: "batch_new", results: [{ toolCallId: "c1", nestedCalls }] }, CLOSE]);
    expect(unknown.of("ext.silverprotocol.unparsed").concat(unknown.of("ext.silverprotocol.frame"))).toHaveLength(1);
    for (const r of [repeated, landed, unknown]) {
      expect(JSON.stringify(r.out)).not.toMatch(/secret|"nestedCalls"/);
      expect(JSON.stringify(r.out).match(/"nestedCallsOmitted":true/g)).toHaveLength(1);
    }
    const none = run([...one, toolEnd("c1"), toolMsg("c1"), CALL_END, CLOSE]);
    expect(JSON.stringify(none.out)).not.toContain("nestedCallsOmitted");
  });

  it("lets no native set a mark of its own", () => {
    const own = { detailsOmitted: true, nestedCallsOmitted: true };
    const natives: Obj[][] = [
      [...callReply(call("c1")), toolEnd("c1", {}, own), toolMsg("c1", own), CALL_END],
      [toolMsg("old", own)],
      [{ type: "batch_new", toolCallId: "c1", ...own, result: own }],
      reply(msg([text("a")], { diagnostics: [{ type: "d", ...own }] })),
    ];
    for (const n of natives) expect(JSON.stringify(run([...OPEN, ...n, CLOSE]).out)).not.toContain("Omitted");
  });

  it("reads a result whose content is a plain string", () => {
    const r = run([...OPEN, toolMsg("old", { content: "plain" }), ...textReply(), CLOSE]);
    expect(r.of("tool.done")).toMatchObject([{ content: [{ type: "text", text: "plain" }] }]);
  });

  it("does not mark a result that had no details, and keeps other members named details", () => {
    for (const details of [undefined, null, {}]) {
      const none = run([...OPEN, ...callReply(call("c1")), toolEnd("c1", {}, { details }), toolMsg("c1", { details }), CALL_END, CLOSE]);
      expect(JSON.stringify(none.out)).not.toContain("detailsOmitted");
    }
    const r = run([...OPEN, ...callReply(call("c1", { details: "arg" })), toolEnd("c1", {}, { structuredContent: { details: "typed" } }), { type: "new_event", details: "kept" }, end({ role: "app_note", details: "mine" }), CLOSE]);
    for (const kept of ["arg", "typed", "kept", "mine"]) expect(JSON.stringify(r.out)).toContain(`"details":"${kept}"`);
  });
});

describe("how a run ends", () => {
  const ended = (m: Obj, aborted = false) => run([...OPEN, ...reply(m), CLOSE], REASON, aborted).turn;

  it.each([
    ["stop", undefined, "stop"],
    ["length", undefined, "token_limit"],
    ["toolUse", undefined, "tool_call"],
    ["stop", ["anthropic-messages", "pause_turn"], "pause_turn"],
    ["length", ["bedrock-converse-stream", "model_context_window_exceeded"], "context_window_exceeded"],
    ["stop", ["a-custom-api", "pause_turn"], "stop"],
    ["stop", ["anthropic-messages", "end_turn"], "stop"],
    ["stop", ["a-custom-api", "incomplete.content_filter"], "stop"],
    ["never-seen", undefined, "unknown"],
  ])("%s with raw %j closes as %s", (stopReason, raw, finishReason) => {
    const m = msg([text("x")], { stopReason, ...(raw !== undefined ? { api: raw[0], rawStopReason: raw[1] } : {}) });
    expect(ended(m)).toMatchObject({ outcome: { type: "success" }, finishReason });
  });

  it.each([
    ["anthropic-messages", "refusal", "refusal"],
    ["anthropic-messages", "sensitive", "safety_blocked"],
    ["bedrock-converse-stream", "guardrail_intervened", "safety_blocked"],
    ["bedrock-converse-stream", "content_filtered", "safety_blocked"],
    ["bedrock-converse-stream", "malformed_tool_use", "malformed_tool_call"],
    ...["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION"].map((r) => ["google-generative-ai", r, "safety_blocked"]),
    ["google-vertex", "MALFORMED_FUNCTION_CALL", "malformed_tool_call"],
    ["google-vertex", "UNEXPECTED_TOOL_CALL", "unexpected_tool_call"],
    ["openai-completions", "content_filter", "safety_blocked"],
    ["openai-completions", "content_filter.SAFETY", "safety_blocked"],
    ["openai-codex-responses", "incomplete.content_filter", "safety_blocked"],
    ["openai-responses", "incomplete.content_filter", "safety_blocked"],
  ])("an error from %s with raw %s keeps its reason", (api, rawStopReason, finishReason) => {
    const t = ended(msg([], { stopReason: "error", errorMessage: "E", api, rawStopReason }));
    expect(t).toMatchObject({ outcome: { type: "error", message: "E" }, finishReason });
    expect(t.safety).toEqual(finishReason === "safety_blocked" ? [{ category: rawStopReason }] : undefined);
  });

  it("closes a plain failure as an error, whatever the raw stop reason says", () => {
    const r = run([...OPEN, ...reply(msg([], { stopReason: "error", errorMessage: "socket", rawStopReason: "end_turn" })), CLOSE], REASON);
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
    const r = run([...OPEN, start(), end(first), { type: "message_start", message: second }, end(second), turnEnd(second), CLOSE], REASON);
    expect(r.turn.outcome).toMatchObject({ message: "529" });
  });

  it("reports the first failure for a request that was rejected before it streamed, too", () => {
    const first = msg([], { stopReason: "error", errorMessage: "401" });
    const second = report("hook");
    const r = run([...OPEN, ...whole(first), ...whole(second), turnEnd(second), CLOSE], REASON);
    expect(r.of("turn.error")).toMatchObject([{ message: "401" }]);
  });

  it("puts the provider's error text on the close and nowhere else, and only when asked to", () => {
    for (const more of [{}, { rawStopReason: "refusal" }]) {
      const m = msg([text("x")], { stopReason: "error", errorMessage: "KEY-123", ...more });
      expect(JSON.stringify(run([...OPEN, ...reply(m), CLOSE], REASON).out).match(/KEY-123/g)).toHaveLength(1);
      expect(JSON.stringify(run([...OPEN, ...reply(m), CLOSE]).out)).not.toContain("KEY-123");
    }
  });

  describe("removes known credential forms from an error text", () => {
    const KEY = "sk-FAKEKEY7731abcdef0123";
    const PLAIN = "Zq7FAKEPLAIN7739xW";
    const failed = (errorMessage: string, more: Obj = {}) => run([...OPEN, ...reply(msg([], { stopReason: "error", errorMessage, ...more })), CLOSE], REASON);
    const shown = (t: string) => failed(t).of("turn.error")[0]!["message"] as string;

    it.each([
      '429: {"message":"Rate limit reached for gpt-x in organization org-abc on tokens per min (TPM): Limit 30000, Used 29000, Requested 2000. Please try again in 2s.","type":"tokens","code":"rate_limit_exceeded"}',
      '429: {"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}',
      '400: {"message":"This model\'s maximum context length is 128000 tokens. However, your messages resulted in 130500 tokens.","type":"invalid_request_error","code":"context_length_exceeded"}',
      '404: {"message":"The model `gpt-zz` does not exist or you do not have access to it.","type":"invalid_request_error","code":"model_not_found"}',
      '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}',
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}',
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"tools.0.custom.input_schema: JSON schema is invalid. It must match JSON Schema draft 2020-12 (https://json-schema.org/draft/2020-12)."}}',
      "Connection error.: other side closed (UND_ERR_SOCKET)",
      '401: {"message":"Incorrect API key provided. You can find your API key at https://platform.openai.com/account/api-keys.","code":"invalid_api_key"}',
    ])("keeps an ordinary reason word for word: %.40s", (t) => {
      expect(shown(t)).toBe(t);
    });

    it.each([
      ["a header value, first form", `Headers.append: "Bearer ${KEY}\nx" is an invalid header value.`, INVALID_REQUEST_TEXT, "FAKEKEY"],
      ["a header value, second form", `Headers.append: "${PLAIN}\nx" is an invalid header value.`, INVALID_REQUEST_TEXT, "FAKEPLAIN"],
      ["an address", `Connection error.: Request cannot be constructed from a URL that includes credentials: http://u:${PLAIN}@127.0.0.1:1/v1/chat/completions`, INVALID_REQUEST_TEXT, "FAKEPLAIN"],
      ["a quoted request", `403: {"message":"denied: {\\"accept\\":\\"application/json\\",\\"authorization\\":\\"Bearer ${KEY}\\"}"}`, "application/json", "FAKEKEY"],
    ])("%s", (_label, t, kept, gone) => {
      expect(t).toContain(gone); // the control: it was there
      expect(shown(t)).toContain(kept);
      for (const r of [failed(t), failed(t, { rawStopReason: "refusal" })]) expect(JSON.stringify([r.out, r.turns, r.messages])).not.toContain(gone);
    });

    it("removes the whole value, whatever characters it holds", () => {
      const first = "FAKEFIRST7741", last = "FAKELAST7742";
      const t = `Headers.append: "${first}"\n${last}" is an invalid header value.`;
      expect(shown(t)).not.toMatch(/FAKEFIRST|FAKELAST/);
      // The control: cutting at the first quote leaves the rest of the value.
      expect(t.replace(/(Headers\.append: ")[^"]*/, "$1")).toContain(last);
    });

    it.each([`403 {"error":{"message":"denied: x-api-key ${PLAIN}"}}`, `403 {"error":{"message":"unknown key ${PLAIN.slice(0, 12)}..."}}`])("passes on a value that has no known form: %#", (t) => {
      expect(shown(t)).toBe(t); // the limit the README states
    });

    const LEAK = `request to http://u:${PLAIN}@h.test/a failed`;
    const denied = { content: [text(LEAK)] };
    it.each<[string, Obj[]]>([
      ["a failed tool", [...OPEN, ...callReply(call("c1")), toolEnd("c1", { isError: true }, denied), toolMsg("c1", { isError: true, ...denied }), CALL_END, CLOSE]],
      ["a failed result that is one string", [...OPEN, toolMsg("c1", { isError: true, content: LEAK }), ...textReply(), CLOSE]],
      ["a failed result the app brings", [...OPEN, toolMsg("c1", { isError: true, ...denied }), ...textReply(), CLOSE]],
      ["a parked call", [...OPEN, ...callReply(call("c1")), { type: PI_HOST_ASK, ask: { askId: "a", kind: "approval", toolCallId: "c1", message: "ok?" } }, toolEnd("c1", { isError: true, durationMs: undefined }, { ...denied, terminate: true }), CALL_END, CLOSE]],
      ["the app's own report", [...OPEN, { type: PI_HOST_ERROR, message: LEAK }]],
      ["arguments Pi could not read", [...OPEN, ...callReply(call("c1", {}, { argumentsError: LEAK })), CLOSE]],
      ["a call's last update", [...OPEN, start(), upd("toolcall_start", 0, [call("c1")]), upd("toolcall_end", 0, [call("c1")], { toolCall: call("c1", {}, { argumentsError: LEAK }) }), CLOSE]],
      ["a message after the run", [...OPEN, CLOSE, "flush", end(msg([], { stopReason: "error", errorMessage: LEAK }))] as Obj[]],
    ])("in every place an error text goes: %s", (_label, natives) => {
      const all = (options: PiNormalizerOptions): string => {
        const n = createPiNormalizer({ invokeId: "i", ...options });
        return JSON.stringify([...natives.flatMap((e) => ((e as unknown) === "flush" ? n.flush() : n.push(e))), ...n.flush()]);
      };
      expect(all(REASON)).toContain("h.test/a failed"); // the reason is there
      for (const options of [REASON, {}]) {
        expect(all(options)).not.toContain("FAKEPLAIN");
        expect(all(options)).not.toContain("__unsure_content__");
      }
    });

    it("cleans the structured part of a failed result too, and of no other", () => {
      const structuredContent = { list: [{ why: LEAK, n: 1 }] };
      const done = (isError: boolean) => JSON.stringify(run([...OPEN, ...callReply(call("c1")), toolEnd("c1", { isError }, { structuredContent, isError }), CALL_END, CLOSE]).of("tool.done")[0]!["structuredContent"]);
      expect(done(true)).toContain('"n":1');
      expect(done(true)).toContain("h.test/a failed");
      expect(done(true)).not.toContain("FAKEPLAIN");
      expect(done(false)).toBe(JSON.stringify(structuredContent));
    });

    it("cleans a raw stop reason and changes nothing else in it", () => {
      const raw = (rawStopReason: string) => run([...OPEN, ...reply(msg([text("a")], { rawStopReason })), CLOSE]).messages[0]!.metadata!["rawStopReason"];
      expect(raw("incomplete.content_filter: a, b")).toBe("incomplete.content_filter: a, b");
      expect(raw(`stopped ${KEY}`)).toBe("stopped [removed]");
    });

    it("leaves the result of a tool that worked as it is", () => {
      const r = run([...OPEN, ...callReply(call("c1")), toolEnd("c1", {}, denied), CALL_END, CLOSE]);
      expect(r.of("tool.done")[0]!["content"]).toEqual([text(LEAK)]);
    });
  });

  describe("without the option, a failure that Pi or the provider worded has a fixed text", () => {
    const TOOL = TOOL_FAILED;
    const REQUEST = REQUEST_FAILED;
    const WORDS = "the reason";
    const failure = { content: [text(WORDS)] };
    const FIXED = [text(TOOL)];
    const ask = { type: PI_HOST_ASK, ask: { askId: "a", kind: "approval", toolCallId: "c1", message: "ok?" } };
    const denied = { type: PI_HOST_DENIED, toolCallId: "c1" };
    const notRun = { isError: true, durationMs: undefined };
    const results = (natives: Obj[], options: PiNormalizerOptions = {}) => run([...OPEN, ...natives, CLOSE], options).of("tool.done").map((e) => ({ content: e["content"], outcome: e["outcome"] }));
    const oneCall = (...natives: Obj[]): Obj[] => [...callReply(call("c1")), ...natives, CALL_END];

    it("a failed run and a refusal", () => {
      for (const more of [{}, { rawStopReason: "refusal" }]) {
        const r = run([...OPEN, ...reply(msg([], { stopReason: "error", errorMessage: WORDS, ...more })), CLOSE]);
        expect(r.turn.outcome).toEqual({ type: "error", message: REQUEST });
        expect(JSON.stringify(r.out)).not.toContain(WORDS);
      }
    });

    it("arguments Pi could not read", () => {
      const r = run([...OPEN, ...callReply(call("c1", {}, { argumentsError: WORDS })), CLOSE]);
      expect(blocks(r)[0]).toMatchObject({ toolMetadata: { argumentsError: TOOL } });
    });

    // Each sign that the words are the tool's or the app's, and the same call without it.
    it("a tool that threw; a failure the tool returned itself keeps its words", () => {
      expect(results(oneCall(toolEnd("c1", { isError: true }, { ...failure, isError: true })))).toEqual([{ content: [text(WORDS)], outcome: "error" }]);
      expect(results(oneCall(toolEnd("c1", { isError: true }, failure)))).toEqual([{ content: FIXED, outcome: "error" }]);
    });

    it("a blocked call; one the app says it refused keeps its words", () => {
      expect(results(oneCall(denied, toolEnd("c1", notRun, failure)))).toEqual([{ content: [text(WORDS)], outcome: "denied" }]);
      expect(results(oneCall(toolEnd("c1", notRun, failure)))).toEqual([{ content: FIXED, outcome: "error" }]);
    });

    it("a blocked call; a block that stops the run keeps its words", () => {
      expect(results(oneCall(toolEnd("c1", notRun, { ...failure, terminate: true })))).toEqual([{ content: [text(WORDS)], outcome: "error" }]);
      expect(results(oneCall(toolEnd("c1", { isError: true }, { ...failure, terminate: true })))).toEqual([{ content: FIXED, outcome: "error" }]); // it ran
      const parked = run([...OPEN, ...callReply(call("c1")), ask, toolEnd("c1", notRun, { ...failure, terminate: true }), CALL_END, CLOSE]);
      expect(parked.turn.outcome).toMatchObject({ type: "paused", asks: [{ reason: WORDS }] });
    });

    it("a failed result the app brings; one it says it refused keeps its words", () => {
      const brought = toolMsg("c1", { isError: true, ...failure });
      expect(run([denied, ...OPEN, brought, ...textReply(), CLOSE]).of("tool.done")).toMatchObject([{ content: [text(WORDS)], outcome: "denied" }]);
      expect(results([brought, ...textReply()])).toEqual([{ content: FIXED, outcome: "error" }]);
    });

    it("tells two failed calls with one id apart as before", () => {
      const calls = [call("c"), call("c")];
      const begin = { type: "tool_execution_start", toolCallId: "c", toolName: "t", args: {} };
      const ends = [toolEnd("c", { isError: true }, { content: [text("second")] }), toolEnd("c", { isError: true }, { content: [text("first")], isError: true })];
      const said = [toolMsg("c", { isError: true, durationMs: 4, content: [text("first")] }), toolMsg("c", { isError: true, durationMs: 4, content: [text("second")] })];
      expect(results([...callReply(...calls), begin, begin, ...ends, ...said])).toEqual([{ content: [text("first")], outcome: "error" }, { content: FIXED, outcome: "error" }]);
    });

    it("the app's own report keeps its words", () => {
      expect(run([...OPEN, { type: PI_HOST_ERROR, message: WORDS }]).of("turn.error")).toMatchObject([{ message: WORDS }]);
    });

    it("an error object in the app's own report is not its words", () => {
      expect(run([...OPEN, { type: PI_HOST_ERROR, message: new Error(WORDS) }]).of("turn.error")).toMatchObject([{ message: REQUEST }]);
    });

    it("a report made of the error itself keeps its code and usage, and a call's id or ask", () => {
      const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 };
      const made = (more: Obj) => Object.assign(new Error(WORDS), { code: "E1", headers: { authorization: WORDS }, ...more });
      const report = made({ type: PI_HOST_ERROR, usage });
      expect(run([...OPEN, report]).of("turn.error")).toMatchObject([{ message: REQUEST, code: "E1", usage }]);
      expect(run([...OPEN, report], REASON).of("turn.error")).toMatchObject([{ message: WORDS, code: "E1", usage }]);
      expect(JSON.stringify(run([...OPEN, report]).out)).not.toContain(WORDS);
      expect(run([...OPEN, made({ type: PI_HOST_ASK, ask: ask.ask })]).of("hitl.ask")).toHaveLength(1);
      expect(results(oneCall(made({ type: PI_HOST_DENIED, toolCallId: "c1" }) as unknown as Obj, toolEnd("c1", notRun, failure)))).toMatchObject([{ outcome: "denied" }]);
    });

    it("an error inside an event this package does not know, and nothing else of it", () => {
      const event = { type: "later", a: 1, error: { message: WORDS, code: "e_1", other: WORDS }, list: [{ errorMessage: WORDS, note: "kept" }, { error: WORDS }], call: { toolCallId: "z", isError: true, result: { ...failure, n: 1 } } };
      const frame = (options: PiNormalizerOptions) => run([{ type: "agent_start" }, event, CLOSE], options).of("ext.silverprotocol.frame")[0]!["frame"];
      expect(frame({})).toEqual({ type: "later", a: 1, error: { message: REQUEST, code: "e_1" }, list: [{ errorMessage: REQUEST, note: "kept" }, { error: REQUEST }], call: { toolCallId: "z", isError: true, result: { content: FIXED, n: 1 } } });
      expect(frame(REASON)).toMatchObject({ error: { message: WORDS, code: "e_1" }, list: [{ errorMessage: WORDS, note: "kept" }, { error: WORDS }], call: { result: failure } });
    });

    it("a failure that no call can take, in the event that carries it", () => {
      const late = (...natives: Obj[]) => {
        const n = createPiNormalizer({ invokeId: "i" });
        return [...[...OPEN, CLOSE].flatMap((e) => n.push(e)), ...n.flush(), ...natives.flatMap((e) => n.push(e))] as Ev[];
      };
      const begin = { type: "tool_execution_start", toolCallId: "c", toolName: "t", args: {} };
      const failed = toolEnd("c", { isError: true }, failure);
      for (const out of [
        late(failed),
        late(toolMsg("c", { isError: true, ...failure })),
        run([...OPEN, failed, CLOSE]).out, // no such call
        run([...OPEN, ...callReply(call("c"), call("c")), begin, begin, failed, CLOSE]).out, // which of two is not known
      ]) {
        const carried = JSON.stringify(out.filter((e) => e.type === "ext.silverprotocol.frame"));
        expect(carried).toContain(TOOL);
        expect(JSON.stringify(out)).not.toMatch(/the reason|__unsure_content__/);
      }
    });

    it("an error in something that is no event at all", () => {
      const native = (options: PiNormalizerOptions) => run([{ error: { message: WORDS } }], options).of("ext.silverprotocol.unparsed")[0]!["native"];
      expect(native({})).toEqual({ error: { message: REQUEST } });
      expect(native(REASON)).toEqual({ error: { message: WORDS } });
    });

    it("an error under another name in such an event", () => {
      const KEY = "sk-FAKEKEY7731abcdef0123";
      const thrown = () => Object.assign(new Error(WORDS), { code: "e_1", headers: { authorization: KEY } });
      const event = { type: "later", finalError: WORDS, lastError: { message: WORDS, code: "e_1" }, errors: [{ message: WORDS }, WORDS], err: thrown(), reason: thrown(), list: [thrown()], stderr: "kept", isError: 1, note: `a ${KEY}` };
      const all = (native: unknown, options: PiNormalizerOptions) => JSON.stringify(run([{ type: "agent_start" }, native, CLOSE], options).out);
      for (const native of [event, thrown()]) {
        expect(all(native, {})).not.toContain(WORDS);
        expect(all(native, {})).toContain("e_1");
        expect(all(native, REASON)).toContain(WORDS);
        for (const options of [{}, REASON]) expect(all(native, options)).not.toContain("FAKEKEY");
      }
      expect(all(event, {})).toContain('"stderr":"kept","isError":1,"note":"a [removed]"');
    });

    it("an error object that the app or a tool hands over, wherever it stands", () => {
      const error = new Error(WORDS);
      const places: Obj[][] = [
        [...OPEN, end({ role: "note", error }), CLOSE],
        [...OPEN, ...callReply(call("c1")), toolEnd("c1", {}, { structuredContent: { error } }), CALL_END, CLOSE],
        [...OPEN, ...callReply(call("c1")), { type: PI_HOST_ASK, ask: { askId: "a", kind: "approval", toolCallId: "c1", metadata: { error } } }, CLOSE],
      ];
      for (const natives of places) {
        expect(JSON.stringify(run(natives).out)).not.toContain(WORDS);
        expect(JSON.stringify(run(natives, REASON).out)).toContain(WORDS);
      }
      // In a part of a reply that Pi does not declare, in no case.
      expect(JSON.stringify(run([...OPEN, ...reply(msg([{ type: "later_part", error }])), CLOSE]).out)).not.toContain(WORDS);
    });

    it("a custom message is the app's own and stays whole", () => {
      const note = { role: "note", error: WORDS, errorMessage: WORDS };
      expect(run([...OPEN, end(note), ...textReply(), CLOSE]).of("ext.silverprotocol.frame")).toMatchObject([{ frame: note }]);
    });

    it("what Pi says in the same words each time stays", () => {
      for (const words of ["Operation aborted", "Tool execution was blocked"]) {
        expect(results(oneCall(toolEnd("c1", notRun, { content: [text(words)] })))).toEqual([{ content: [text(words)], outcome: "error" }]);
      }
    });

    it("a code goes out only when it is one", () => {
      const code = (c: unknown) => run([...OPEN, { type: PI_HOST_ERROR, message: WORDS, code: c }]).of("turn.error")[0]!["code"];
      expect(["max_turns", "E1", "a:b.c-d"].map(code)).toEqual(["max_turns", "E1", "a:b.c-d"]);
      expect(["not a code", "", "x".repeat(65), "sk-FAKEKEY7731abcdef0123", 7].map(code)).toEqual([undefined, undefined, undefined, undefined, undefined]);
      const listed = (c: unknown) => run([...OPEN, ...reply(msg([text("a")], { diagnostics: [{ type: "d", error: { code: c } }] })), CLOSE]).messages[0]!.metadata!["diagnostics"];
      expect([listed("e_1"), listed(7), listed("not a code")]).toEqual([[{ type: "d", code: "e_1" }], [{ type: "d", code: 7 }], [{ type: "d" }]]);
    });

    it("the option takes `true` and `false`, and refuses anything else", () => {
      for (const carryErrorText of [undefined, false]) {
        expect(results(oneCall(toolEnd("c1", { isError: true }, failure)), { carryErrorText })).toMatchObject([{ content: FIXED }]);
      }
      expect(results(oneCall(toolEnd("c1", { isError: true }, failure)), REASON)).toMatchObject([{ content: [text(WORDS)] }]);
      for (const carryErrorText of ["false", "true", 0, 1, null, {}]) {
        expect(() => createPiNormalizer({ carryErrorText } as unknown as PiNormalizerOptions), JSON.stringify(carryErrorText)).toThrow(UnsupportedOptionError);
      }
    });
  });

  it("closes with the host's error when the run itself threw", () => {
    const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3, costUsd: 0.1 };
    const r = run([...OPEN, ...textReply(), { type: "turn_start" }, { type: PI_HOST_ERROR, message: "boom", code: "E1", usage }]);
    expect(r.of("turn.error")).toMatchObject([{ message: "boom", code: "E1", usage: { inputTokens: 16, outputTokens: 7, totalTokens: 23 } }]);
    expect(run([{ type: "__host_error__" }]).of("turn.error")).toMatchObject([{ message: "The run ended with an error" }]);
    expect(run([...OPEN, ...textReply(), CLOSE, { type: PI_HOST_ERROR, message: "late" }]).turns.map((t) => t.outcome?.type)).toEqual(["success", "error"]);
  });

  it("closes the open step and message first, whatever ends the turn", () => {
    const open = [...OPEN, start(), upd("text_start", 0, [text("")])];
    for (const last of [[{ type: PI_HOST_ERROR, message: "x" }], [CLOSE], []]) {
      const r = run([...open, ...last]);
      expect(r.out.slice(-4).map((e) => e.type).slice(0, 3)).toEqual(["text.end", "message.end", "step.done"]);
    }
  });

  it("treats anything pushed after flush as late", () => {
    const n = createPiNormalizer({ invokeId: "i" });
    const out = [...OPEN, ...callReply(call("c1"))].flatMap((e) => n.push(e)).concat(n.flush(), n.push(toolEnd("c1")), n.flush());
    expect(reduce(out).needsResync).toBe(false);
    expect((out.at(-1) as Ev).type).toBe("ext.silverprotocol.frame");
    const tail = [turnEnd(msg([])), CLOSE, { type: "new_event" }].flatMap((e) => n.push(e));
    expect(tail.map((e) => (e as Ev)["kind"])).toEqual(["turn_end", "agent_end", "new_event"]);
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

  it("leaves a parked call without a result, and lands the real one in the next run", () => {
    const parked = [...OPEN, ...callReply(call("c1")), ask, blocked(true), toolMsg("c1"), CALL_END, CLOSE];
    const first = createPiNormalizer({ invokeId: "a", threadId: "T" });
    const second = createPiNormalizer({ invokeId: "b", threadId: "T" });
    const out = [...parked.flatMap((e) => first.push(e)), ...first.flush(), ...[...OPEN, toolMsg("c1", { content: [text("real")] }), ...textReply(), CLOSE].flatMap((e) => second.push(e)), ...second.flush()];
    const { result, needsResync } = reduce(out);
    expect(needsResync).toBe(false);
    expect(result.messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result")).toMatchObject([{ toolCallId: "c1", outcome: "ok", content: [{ text: "real" }] }]);
    expect(result.turns.map((t) => t.outcome?.type)).toEqual(["paused", "success"]);
  });

  it("lands an approved call's result as it would have landed without the approval", () => {
    const own = { content: [text("real")], structuredContent: { n: 1 }, details: { path: "/secret" }, usage: { input: 10 } };
    const ran = (result: Obj, isError: boolean) => run([...OPEN, ...callReply(call("c1")), toolEnd("c1", { isError }, result), toolMsg("c1", { ...result, structuredContent: undefined, isError }), CALL_END, { type: "turn_start" }, ...textReply(), CLOSE]).of("tool.done")[0]!;
    const approved = (result: Obj, isError: boolean) => run([...OPEN, toolMsg("c1", { ...result, isError, durationMs: 4 }), ...textReply(), CLOSE]).of("tool.done")[0]!;
    // Only the place in the stream differs, and the tool name that no call in this run gives.
    const same = ({ seq, _meta, ...e }: Ev): Obj => { const { toolName, ...tool } = _meta["silverprotocol/piToolRun"]; return { ...e, tool }; };
    for (const isError of [false, true]) {
      expect(same(approved(own, isError))).toEqual(same(ran(own, isError)));
      expect(approved(own, isError)).toMatchObject({ structuredContent: { n: 1 }, _meta: { "silverprotocol/piToolRun": { detailsOmitted: true } } });
      expect(JSON.stringify(approved(own, isError))).not.toContain("/secret");
    }
    // Nothing is made up when the host leaves it off, and null is a value.
    expect(approved({ ...own, structuredContent: undefined }, false)).not.toHaveProperty("structuredContent");
    expect(approved({ ...own, structuredContent: null }, false)).toHaveProperty("structuredContent", null);
    // A message that repeats a result already landed adds none.
    const repeated = run([...OPEN, ...callReply(call("c1")), toolEnd("c1"), toolMsg("c1", { structuredContent: { n: 2 } }), CALL_END, CLOSE]);
    expect(repeated.of("tool.done")).toHaveLength(1);
    expect(repeated.of("tool.done")[0]).not.toHaveProperty("structuredContent");
  });

  it("keeps the hook's own reason on the ask", () => {
    const close = (a: Obj) => (run([...OPEN, ...callReply(call("c1")), { type: PI_HOST_ASK, ask: { askId: "a1", kind: "approval", toolCallId: "c1", ...a } }, blocked(true), toolMsg("c1"), CALL_END, CLOSE]).turn.outcome as Ev)["asks"][0];
    expect(close({})).toMatchObject({ reason: "no" });
    expect(close({})).not.toHaveProperty("message"); // a person reads the message; this text was for the model
    expect(close({ message: "Run t?" })).toMatchObject({ message: "Run t?", reason: "no" });
    expect(close({ message: "Run t?", reason: "mine", metadata: { k: 1 } })).toMatchObject({ reason: "mine", metadata: { k: 1, blockReason: "no" } });
    expect(close({ message: "no" })).not.toHaveProperty("reason");
    const silent = run([...OPEN, ...callReply(call("c1")), ask, toolEnd("c1", { isError: true, durationMs: undefined }, { content: [], terminate: true }), CALL_END, CLOSE]);
    expect((silent.turn.outcome as Ev)["asks"][0]).not.toHaveProperty("reason");
    expect(close({ reason: "no" })).not.toHaveProperty("metadata");
  });

  it("makes the block the result when the run goes on after a park", () => {
    const r = run([...OPEN, ...callReply(call("c1")), ask, blocked(true), toolMsg("c1"), CALL_END, { type: "turn_start" }, ...textReply(), CLOSE]);
    expect(r.turn.outcome).toEqual({ type: "success" });
    expect(blocks(r)[1]).toMatchObject({ type: "tool-result", outcome: "error" });
    expect(r.messages.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
  });

  it("cancels a parked run", () => {
    const r = run([...OPEN, ...callReply(call("c1")), ask, blocked(true), toolMsg("c1"), CALL_END, CLOSE], {}, true);
    expect(r.turn.outcome).toEqual({ type: "aborted", reason: "cancelled" });
    expect(blocks(r)[1]).toMatchObject({ outcome: "error" });
  });

  it("closes paused, then gives an error after the park its own turn", () => {
    const parked = [...OPEN, ...callReply(call("c1")), ask, blocked(true), toolMsg("c1")];
    const fail = msg([text("")], { stopReason: "error", errorMessage: "hook", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } });
    const reported = [{ type: "message_start", message: fail }, end(fail), turnEnd(fail), CLOSE];
    // The last two: another listener hid the failure's first events.
    for (const tail of [[{ type: PI_HOST_ERROR, message: "hook" }], reported, reported.slice(1), reported.slice(2)]) {
      const r = run([...parked, ...tail], REASON);
      expect(r.turns).toMatchObject([{ outcome: { type: "paused", asks: [{ askId: "a1" }] }, usage: { inputTokens: 15 } }, { outcome: { type: "error", message: "hook" } }]);
      expect(r.turns[1]!.usage).toBeUndefined();
    }
  });

  it("closes a parked run paused when its stream is cut", () => {
    expect(run([...OPEN, ...callReply(call("c1")), ask, blocked(true)]).turn.outcome).toMatchObject({ type: "paused" });
  });

  it("is not paused by a park when another call of the step keeps Pi going", () => {
    const two = [...OPEN, ...callReply(call("c1"), call("c2")), ask, blocked(true)];
    const fail = report("hook");
    const tails: [Obj[], string][] = [
      [[toolEnd("c2"), { type: PI_HOST_ERROR, message: "x" }], "error"],
      [[toolEnd("c2"), ...whole(fail), turnEnd(fail), CLOSE], "error"],
      [[toolEnd("c2"), end(fail), turnEnd(fail), CLOSE], "error"], // its message_start was hidden
      [[{ type: PI_HOST_ERROR, message: "x" }], "error"],
    ];
    for (const [tail, outcome] of tails) {
      const r = run([...two, ...tail]);
      expect(r.turns.map((t) => t.outcome?.type)).toEqual([outcome]);
      expect(r.of("tool.done").filter((e) => e["toolCallId"] === "c1")).toMatchObject([{ outcome: "error" }]);
    }
    // Cut off, before or after the other call ended: a flush lands no result, so the block is carried.
    for (const tail of [[], [toolEnd("c2")]]) {
      const r = run([...two, ...tail]);
      expect(r.turns.map((t) => t.outcome?.type)).toEqual(["aborted"]);
      expect(r.of("tool.done").filter((e) => e["toolCallId"] === "c1")).toEqual([]);
      expect(r.of("ext.silverprotocol.frame")).toMatchObject([{ kind: "tool_execution_end", frame: { toolCallId: "c1" } }]);
    }
    // Both calls asked Pi to stop, so it did.
    expect(run([...two, toolEnd("c2", {}, { terminate: true })]).turn.outcome).toMatchObject({ type: "paused" });
    // The next step starts over.
    const later = [...OPEN, ...callReply(call("c0")), toolEnd("c0"), toolMsg("c0"), CALL_END, { type: "turn_start" }, ...callReply(call("c1")), ask, blocked(true)];
    expect(run(later).turn.outcome).toMatchObject({ type: "paused" });
  });

  it("parks only the call that was asked about, blocked, and told to stop", () => {
    const other = { type: PI_HOST_ASK, ask: { askId: "a1", kind: "approval", message: "?", toolCallId: "c2" } };
    const oneResult = (natives: Obj[]) => run([...OPEN, ...natives]).of("tool.done").filter((e) => e["toolCallId"] === "c1");
    expect(oneResult([...callReply(call("c1")), blocked(true)])).toHaveLength(1);
    expect(oneResult([...callReply(call("c1"), call("c2")), other, blocked(true)])).toHaveLength(1);
    expect(oneResult([...callReply(call("c1")), ask, blocked(false)])).toHaveLength(1);
    expect(oneResult([...callReply(call("c1")), ask, { type: PI_HOST_DENIED, toolCallId: "c1" }, blocked(true)])).toHaveLength(1);
    expect(oneResult([...callReply(call("c1")), ask, blocked(true)])).toHaveLength(0);
  });

  it("releases a parked call's block once", () => {
    const more = [{ type: "turn_start" }, ...textReply()];
    const r = run([...OPEN, ...callReply(call("c1")), ask, blocked(true), toolMsg("c1"), CALL_END, ...more, ...more, CLOSE]);
    expect(r.of("tool.done")).toHaveLength(1);
  });

  it("cancels a parked run whose hook then threw", () => {
    const fail = report("hook", { stopReason: "aborted" });
    const r = run([...OPEN, ...callReply(call("c1")), ask, blocked(true), toolMsg("c1"), ...whole(fail), turnEnd(fail), CLOSE]);
    expect(r.turns.map((t) => t.outcome?.type)).toEqual(["aborted"]);
    expect(r.messages.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
  });

  it("records a refusal of a call an earlier run parked, and only for its own result", () => {
    const refused = { type: PI_HOST_DENIED, toolCallId: "c1" };
    const said = toolMsg("c1", { content: [text("The user said no.")], isError: true });
    for (const natives of [[refused, ...OPEN, said], [...OPEN, refused, said]]) {
      const r = run([...natives, ...textReply(), CLOSE]);
      expect(r.of("tool.done")).toMatchObject([{ toolCallId: "c1", outcome: "denied", content: [{ text: "The user said no." }] }]);
      expect(r.of("tool.done")[0]).not.toHaveProperty("isError");
      expect(r.of("ext.silverprotocol.frame")).toHaveLength(0);
    }
    // Another call's result stays what it was, and a refusal nothing answers is carried, not lost.
    const other = run([refused, ...OPEN, toolMsg("c2", { isError: true }), ...textReply(), CLOSE]);
    expect(other.of("tool.done")).toMatchObject([{ toolCallId: "c2", outcome: "error" }]);
    expect(other.of("ext.silverprotocol.frame")).toMatchObject([{ kind: PI_HOST_DENIED, frame: { toolCallId: "c1" } }]);
    // A new call that happens to have the id is not refused.
    const reused = run([refused, ...OPEN, ...callReply(call("c1")), blocked(false), toolMsg("c1"), CALL_END, CLOSE]);
    expect(reused.of("tool.done")).toMatchObject([{ outcome: "error" }]);
    expect(reused.of("ext.silverprotocol.frame")).toHaveLength(1);
    // A result that ran was not refused.
    expect(run([refused, ...OPEN, toolMsg("c1", { durationMs: 3 }), CLOSE]).of("tool.done")).toMatchObject([{ outcome: "ok" }]);
  });

  it("does not hold a late refusal against the next call with that id", () => {
    const late = { type: PI_HOST_DENIED, toolCallId: "c1" };
    const r = run([...OPEN, ...callReply(call("c1")), blocked(false), late, toolMsg("c1"), CALL_END, { type: "turn_start" }, ...callReply(call("c1")), blocked(false), CALL_END, CLOSE]);
    expect(r.of("tool.done").map((e) => e["outcome"])).toEqual(["error", "error"]);
    expect(r.of("ext.silverprotocol.frame")).toMatchObject([{ kind: PI_HOST_DENIED }]);
  });

  it("closes with one error when the hook was still waiting", () => {
    const r = run([...OPEN, ...callReply(call("c1")), ask, { type: PI_HOST_ERROR, message: "x" }]);
    expect(r.turns.map((t) => t.outcome?.type)).toEqual(["error"]);
    expect(run([...OPEN, ...callReply(call("c1")), ask]).turn.outcome).toMatchObject({ type: "aborted" });
  });

  it("does not park a call that ran, even one that ends the run", () => {
    const r = run([...OPEN, ...callReply(call("c1")), ask, toolEnd("c1", {}, { terminate: true }), toolMsg("c1"), CALL_END, CLOSE]);
    expect(r.turn).toMatchObject({ outcome: { type: "success" }, finishReason: "tool_call" });
    expect(blocks(r)[1]).toMatchObject({ outcome: "ok" });
  });

  it("a refusal beats a park, and covers one call only", () => {
    const denied = { type: PI_HOST_DENIED, toolCallId: "c1" };
    const r = run([...OPEN, ...callReply(call("c1")), ask, denied, blocked(true), toolMsg("c1"), CALL_END, { type: "turn_start" }, ...callReply(call("c1")), blocked(false), toolMsg("c1"), CALL_END, CLOSE]);
    expect(blocks(r).filter((b) => b.type === "tool-result").map((b) => b["outcome"])).toEqual(["denied", "error"]);
    expect(r.turn.outcome).toEqual({ type: "success" });
  });

  it("points the ask at the call's AgJSON id, and pauses for an ask without a call", () => {
    const twice = [...OPEN, ...callReply(call("c1")), toolEnd("c1"), toolMsg("c1"), CALL_END, { type: "turn_start" }, ...callReply(call("c1")), { type: "tool_execution_start", toolCallId: "c1", toolName: "t", args: {} }];
    expect(run([...twice, ask]).of("hitl.ask")).toMatchObject([{ toolCallId: "c1~2" }]);
    const r = run([...OPEN, ...textReply(), { type: PI_HOST_ASK, ask: { askId: "q", kind: "text", message: "Name?" } }, CLOSE]);
    expect(r.turn.outcome).toMatchObject({ type: "paused", asks: [{ askId: "q" }] });
  });

  it("carries a host event it cannot use", () => {
    const r = run([ask, ...OPEN, { type: PI_HOST_DENIED }, ...textReply(), CLOSE]);
    expect(r.of("ext.silverprotocol.frame").map((e) => e["kind"])).toEqual([PI_HOST_ASK, PI_HOST_DENIED]);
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
    const injected = msg([text("earlier")], { usage: { ...USAGE, input: 900 } });
    const r = run([...OPEN, { type: "message_start", message: injected }, end(injected), ...textReply(), CLOSE]);
    expect(r.messages.map((m) => m.usage?.inputTokens)).toEqual([undefined, 15]);
    expect(r.turn.usage).toMatchObject({ inputTokens: 15 });
  });

  it("tells a reply that never streamed from an injected message when a failure follows", () => {
    const fail = report("hook");
    const usageOf = (first: Obj, next: Obj) => run([...OPEN, ...whole(first), ...whole(next), turnEnd(next), CLOSE]).messages[0]!.usage?.inputTokens;
    expect(usageOf(msg([text("a")]), fail)).toBe(15);
    expect(usageOf(msg([text("a")]), report("hook", { stopReason: "aborted" }))).toBe(15);
    // Its turn_end was hidden, and the next step began.
    expect(run([...OPEN, ...whole(msg([text("a")])), { type: "turn_start" }, ...textReply(), CLOSE]).turn.usage).toMatchObject({ inputTokens: 30 });
    expect(usageOf(msg([text("a")], { thinkingLevel: undefined }), fail)).toBeUndefined();
    // Followed by a real reply, it was injected, whether that reply failed or not.
    expect(usageOf(msg([text("a")]), msg([text("b")]))).toBeUndefined();
    expect(usageOf(msg([text("a")]), msg([], { stopReason: "error", errorMessage: "401" }))).toBeUndefined();
  });

  it("counts a reply that never streamed", () => {
    const m = msg([text("whole")]);
    const c = msg([call("c1")], { stopReason: "toolUse" });
    const r = run([...OPEN, ...whole(c), { type: "tool_execution_start", toolCallId: "c1", toolName: "t", args: {} }, toolEnd("c1"), toolMsg("c1"), turnEnd(c), { type: "turn_start" }, ...whole(m), turnEnd(m), CLOSE]);
    expect(r.messages.filter((x) => x.role === "assistant").map((x) => x.usage?.inputTokens)).toEqual([15, 15]);
    expect(r.turn.usage).toMatchObject({ inputTokens: 30 });
  });

  it("counts a call whose message events another listener hid", () => {
    expect(run([...OPEN, turnEnd(msg([text("x")])), CLOSE]).turn.usage).toMatchObject({ inputTokens: 15 });
  });

  it("sums every counter, and leaves out a total or a cost that one call lacks", () => {
    const other = { input: 1, output: 20, cacheRead: 300, cacheWrite: 4000, reasoning: 2, totalTokens: 4321, cost: { total: 1 } };
    const two = (u: Obj) => run([...OPEN, ...reply(msg([text("a")])), { type: "turn_start" }, ...reply(msg([text("b")], { usage: u })), CLOSE]).turn.usage;
    expect(two(other)).toEqual({ inputTokens: 4316, outputTokens: 25, cacheReadTokens: 303, cacheWriteTokens: 4002, reasoningTokens: 3, totalTokens: 4341, costUsd: 1.3 });
    expect(two({ ...other, totalTokens: 1 })).not.toHaveProperty("totalTokens");
    expect(two({ ...other, cost: {} })).not.toHaveProperty("costUsd");
    expect(two({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 })).toEqual(run([...OPEN, ...reply(msg([text("a")])), CLOSE]).turn.usage);
  });
});

describe("usage of a failed call", () => {
  const ZEROS = { ...ZERO, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const failed = (usage: Obj) => run([...OPEN, ...reply(msg([], { stopReason: "error", errorMessage: "x", usage })), CLOSE]);

  it("is absent when Pi reports only zeros", () => {
    const r = failed(ZEROS);
    expect(JSON.stringify(r.out)).not.toMatch(/"usage"|"cost"/);
  });

  it("is on the error close when anything was used or charged", () => {
    expect(failed({ ...ZEROS, input: 10, output: 3, totalTokens: 13 }).of("turn.error")).toMatchObject([{ usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 } }]);
    const charged = failed({ ...ZEROS, cost: { ...ZEROS.cost, total: 0.01 } });
    for (const type of ["message.end", "step.done", "turn.error"]) expect(charged.of(type)).toMatchObject([{ usage: { inputTokens: 0, costUsd: 0.01 } }]);
  });
});

describe("what stays off the stream", () => {
  const tool = (name: string) => ({ name, description: `DESC ${name}`, parameters: { SCHEMA: { type: "string" } } });
  const system = (more: Obj): Obj => ({ role: "system", content: "", timestamp: 1, ...more });
  const said = { content: "PROMPT \"quoted\"", sections: { SECTION: "VALUE" } };
  const changed = { toolsAdded: [tool("ADDED1"), tool("ADDED2")], toolsRemoved: [{ name: "REMOVED" }] };
  const LEAF = /PROMPT|quoted|SECTION|VALUE|ADDED|DESC|SCHEMA|REMOVED/;
  const MARKER = "ext.silverprotocol.system-message-omitted";
  const plain = (out: Ev[]) => out.filter((e) => e.type !== MARKER).map(({ seq: _, ...e }) => e);

  it("leaves a system message out, whatever it holds and wherever it comes, and changes nothing else", () => {
    const kinds: [Obj, number, number][] = [[said, 0, 0], [changed, 2, 1], [{ ...said, ...changed }, 2, 1]];
    const reported = report("hook");
    const places: ((sys: Obj[]) => Obj[])[] = [
      (sys) => [...OPEN, ...sys, ...textReply(), CLOSE],
      (sys) => [...OPEN, ...textReply(), { type: "turn_start" }, ...sys, ...textReply(), CLOSE],
      // Between a reply that never streamed and Pi's report that a hook threw.
      (sys) => [...OPEN, ...whole(msg([text("a")])), ...sys, ...whole(reported), turnEnd(reported), CLOSE],
      (sys) => [...sys, ...OPEN, ...textReply(), CLOSE],
    ];
    for (const [holds, toolsAdded, toolsRemoved] of kinds) {
      for (const place of places) {
        const m = system(holds);
        const r = run([...place(whole(m)).slice(0, -1), { type: "agent_end", messages: [m] }]);
        expect(JSON.stringify([r.out, r.messages, r.turns])).not.toMatch(LEAF);
        expect(r.of(MARKER)).toHaveLength(1);
        const { type: _t, seq: _s, turnId, ...members } = r.of(MARKER)[0]!;
        expect(members).toEqual({ toolsAdded, toolsRemoved });
        expect([undefined, r.turn.turnId]).toContain(turnId);
        const types = r.out.map((e) => e.type);
        expect(types.indexOf("turn.start")).toBeLessThan(types.indexOf(MARKER));
        expect(plain(r.out)).toEqual(plain(run(place([])).out));
      }
    }
  });

  it("keeps it out of events it does not know, too", () => {
    const m = system({ ...said, ...changed });
    const shapes: Obj[] = [
      { type: "context_changed", message: m },
      { type: "context_changed", context: { messages: [m, { role: "user", content: "kept" }] } },
      { message: m },
      { type: PI_HOST_ASK, note: m },
    ];
    for (const e of shapes) {
      const r = run([...OPEN, e, CLOSE]);
      expect(JSON.stringify(r.out)).not.toMatch(LEAF);
      expect(JSON.stringify(r.of("ext.silverprotocol.frame").concat(r.of("ext.silverprotocol.unparsed")))).toContain('{"role":"system"}');
      expect(r.of(MARKER)).toHaveLength(0);
    }
    expect(JSON.stringify(run([...OPEN, shapes[1]!, CLOSE]).out)).toContain("kept");
  });

  it("marks it on message_start only, also after flush", () => {
    const n = createPiNormalizer();
    const count = (e: Obj) => n.push(e).map((x) => x.type);
    const m = system({ ...said, ...changed });
    OPEN.forEach(count);
    expect(count({ type: "message_start", message: m })).toEqual([MARKER]);
    expect(count(end(m))).toEqual([]);
    n.flush();
    const late = n.push({ type: "message_start", message: m });
    expect(late.map((x) => x.type)).toEqual([MARKER]);
    expect(late[0]).not.toHaveProperty("turnId");
    expect(JSON.stringify(late)).not.toMatch(LEAF);
    expect(count(end(m))).toEqual([]);
  });

  it("leaves a message out by its role only, never by what it holds", () => {
    const holds = { ...said, ...changed };
    const controls: [string, Obj[], RegExp][] = [
      ["assistant", [...reply({ ...holds, ...msg([text("PROMPT VALUE")]) })], /PROMPT VALUE/],
      ["tool result", [...callReply(call("c1")), toolEnd("c1", {}, { content: [text("PROMPT VALUE")] }), toolMsg("c1", { ...holds, content: [text("PROMPT VALUE")] }), CALL_END], /PROMPT VALUE/],
      ["tool result the host supplied", [toolMsg("old", { ...holds, content: [text("PROMPT VALUE")] })], /PROMPT VALUE/],
      // Pi repeats the host's own user messages, and none is emitted, whatever it holds.
      ["user", whole({ role: "user", timestamp: 1, ...holds }), /^((?!PROMPT).)*$/s],
    ];
    for (const [name, natives, wire] of controls) {
      const r = run([...OPEN, ...natives, CLOSE]);
      expect(r.of(MARKER), name).toHaveLength(0);
      expect(JSON.stringify(r.out), name).toMatch(wire);
    }
  });

  it("keeps only the type and code of a diagnostic", () => {
    const m = msg([text("x")], { diagnostics: [{ type: "d", timestamp: 1, error: { message: "MSG", stack: "STACK", code: 7 }, details: { url: "URL" } }] });
    const r = run([...OPEN, ...reply(m), CLOSE]);
    expect(r.messages[0]!.metadata!["diagnostics"]).toEqual([{ type: "d", code: 7, detailsOmitted: true }]);
    const coded = run([...OPEN, ...reply(msg([], { diagnostics: [{ type: "a", error: { code: "E" }, details: {} }, { type: "b" }, "junk"] })), CLOSE]);
    expect(coded.messages[0]!.metadata!["diagnostics"]).toEqual([{ type: "a", code: "E" }, { type: "b" }]);
    expect(JSON.stringify(r.out)).not.toMatch(/MSG|STACK|URL/);
  });

  it("does not repeat the user messages the host sent", () => {
    const r = run([...OPEN, end({ role: "user", content: "hi there", timestamp: 1 }), ...textReply(), CLOSE]);
    expect(r.messages.map((m) => m.role)).toEqual(["assistant"]);
    expect(JSON.stringify(r.out)).not.toContain("hi there");
  });

  it("emits no __proto__ member from arguments, details or a frame", () => {
    const own = JSON.parse('{"__proto__":{"polluted":1},"x":1}');
    const m = msg([call("c1", own)], { stopReason: "toolUse" });
    const r = run([...OPEN, start(), end(m), toolEnd("c1", {}, { details: own, structuredContent: own }), CALL_END, { type: "new_event", v: own }, CLOSE]);
    expect(JSON.stringify(r.out)).not.toContain("polluted");
    expect(blocks(r)[0]!["input"]).toEqual({ x: 1 });
  });
});

describe("a failed result: known forms of keys in its parts", () => {
  const KEY = `sk-proj-${"Fake0".repeat(8)}`; // made up
  /** With the form of a key at its beginning, by chance within a long run, and plain. */
  const SEALS = [KEY, `gAAAAAB${"x7Yq-sk-proj-Fake0Fake1Fake2Fake3Fake4_".repeat(20)}`, `${"QUJDREVG".repeat(40)}==`];
  const OPTIONS: PiNormalizerOptions[] = [{}, { carryErrorText: true }];
  const PARTS: [string, unknown][] = [
    ["a text", text(`see ${KEY}`)],
    ["a text that is none", { type: "text", text: { a: KEY } }],
    ["a picture that is none", { type: "image", data: { a: KEY } }],
    ["a part without a kind", { text: { a: KEY } }],
    ["a part of MCP", { type: "resource", resource: { uri: `file:///a?api_key=${KEY}`, text: `see ${KEY}` } }],
    ["a link of MCP", { type: "resource_link", uri: `https://a.test/?api_key=${KEY}`, name: "n" }],
    ["a part of an unknown kind", { type: "new_part", list: [{ v: KEY }] }],
    ["no object", KEY],
  ];
  /** The ways a failure comes: Pi's own mark, the tool's as well, a call that didn't run, and a message that the app brings. */
  const failures = (result: Obj): Obj[] => [
    toolEnd("c1", { isError: true }, result),
    toolEnd("c1", { isError: true }, { ...result, isError: true }),
    toolEnd("c1", { isError: true, durationMs: undefined }, { ...result, terminate: true }),
    toolMsg("c1", { isError: true, ...result }),
  ];
  const go = (end: Obj, options: PiNormalizerOptions = {}) => run([...OPEN, ...callReply(call("c1")), end, CALL_END, CLOSE], options);
  const own = (result: Obj, options: PiNormalizerOptions = {}) => go(failures(result)[1]!, options).of("tool.done")[0]!;

  it.each(PARTS)("%s", (_, part) => {
    for (const options of OPTIONS) {
      for (const content of [[part], PARTS.map(([, p]) => p)]) {
        for (const failure of failures({ content, details: {} })) {
          const r = go(failure, options);
          expect(r.of("tool.done")).toMatchObject([{ outcome: "error", isError: true }]);
          expect(JSON.stringify(r.out)).not.toContain("Fake0");
          expect(JSON.stringify(r.messages)).not.toContain("Fake0");
        }
      }
    }
  });

  it("what stands beside it stays, and so do the bytes of a picture and of a file", () => {
    const bytes = "QUJDREVG".repeat(20);
    const parts = [{ type: "image", data: bytes, mimeType: "image/png" }, { type: "resource", resource: { uri: "file:///a.pdf", mimeType: "application/pdf", blob: bytes } }, { type: "new_part", n: 1, note: "all well", list: [true, null] }];
    expect(own({ content: parts, details: {}, structuredContent: { data: bytes } })["content"]).toEqual(toolDone({ content: parts })["content"]);
    expect(own({ content: parts, details: {}, structuredContent: { data: bytes } })["structuredContent"]).toEqual({ data: bytes });
  });

  it("what a provider signed or sealed stays byte for byte, by its name", () => {
    const names = ["signature", "thoughtSignature", "thought_signature", "textSignature", "thinkingSignature", "encrypted_content", "encryptedContent", "encrypted_stdout", "encryptedIndex"];
    for (const seal of SEALS) {
      const sealed = Object.fromEntries(names.map((name) => [name, seal]));
      const part = { type: "new_part", ...sealed, error: { message: "no", ...sealed }, list: [sealed], note: `see ${KEY}` };
      for (const options of OPTIONS) {
        const done = own({ content: [part], details: {}, structuredContent: { ...sealed, list: [sealed], note: `see ${KEY}` } }, options);
        expect(done["content"]).toMatchObject([{ raw: { ...sealed, error: sealed, list: [sealed], note: "see [removed]" } }]);
        expect(done["structuredContent"]).toEqual({ ...sealed, list: [sealed], note: "see [removed]" });
        const signed = own({ content: [{ type: "text", text: `see ${KEY}`, textSignature: seal }], details: {} }, options);
        expect(signed["content"]).toEqual([{ type: "text", text: "see [removed]", providerMetadata: { textSignature: seal } }]);
      }
      // A name that only looks like one is none.
      for (const name of ["encrypted", "encryptedly", "my_encrypted_content", "signatures"]) {
        expect(JSON.stringify(own({ content: [{ type: "new_part", [name]: KEY }], details: {}, structuredContent: { [name]: KEY } }))).not.toContain("Fake0");
      }
    }
  });

  /** The result of a call that worked. */
  const toolDone = (result: Obj) => go(toolEnd("c1", {}, result)).of("tool.done")[0]!;
  it("control: a result that worked is the tool's own and goes out as it came", () => {
    for (const [, part] of PARTS) {
      const [block] = toolDone({ content: [part], structuredContent: { part } })["content"];
      expect(JSON.stringify(block)).toContain(KEY);
      expect(toolDone({ content: [part], structuredContent: { part } })["structuredContent"]).toEqual({ part });
      if (block["type"] === "provider-raw") expect(block["raw"]).toEqual(part);
    }
  });
});

describe("push never throws", () => {
  it("carries unknown events and non-events", () => {
    const r = run([...OPEN, { type: "new_event", v: 1 }, end({ role: "note", text: "x" }), null, 7, "s", ...textReply(), CLOSE]);
    expect(r.of("ext.silverprotocol.frame")).toMatchObject([{ kind: "new_event", frame: { v: 1 } }, { kind: "note" }]);
    expect(r.of("ext.silverprotocol.unparsed").map((e) => e["native"])).toEqual([null, 7, "s"]);
    const odd = run([...OPEN, start(), upd("new_kind", 0, [text("")]), upd("text_delta", 0, [], { contentIndex: undefined, delta: "x" }), end(msg([{ type: "video", v: 1 }]))]);
    expect(odd.of("ext.silverprotocol.frame").map((e) => e["kind"])).toEqual(["new_kind", "text_delta"]);
    expect(blocks(odd)).toMatchObject([{ type: "provider-raw", raw: { type: "video", v: 1 } }]);
  });

  it("turns a native it cannot read into one error event and goes on", () => {
    const trap = { type: "message_end", get message(): never { throw new Error("SECRET"); } };
    const r = run([...OPEN, trap, ...textReply(), CLOSE], {}, false, 1);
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

describe("something in a known event that this package can't read", () => {
  // Made up. No real key has this form.
  const KEY = `sk-proj-${"MADEUP00".repeat(4)}`;
  const HIDDEN = [KEY, `Authorization: Bearer ${KEY}`, `https://example.org/a?api_key=${KEY}`, `data:text/plain,${KEY}`];
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
  const message = (content: Obj[], more: Obj = {}): Obj => ({ role: "assistant", api: "a", provider: "p", model: "m", stopReason: "stop", timestamp: 1, usage, content, ...more });
  const push = (...events: Obj[]): Obj[] => {
    const pi = createPiNormalizer({ invokeId: "r" });
    return [...[{ type: "agent_start" }, { type: "turn_start" }, ...events, { type: "agent_end", messages: [] }].flatMap((e) => pi.push(e)), ...pi.flush()] as unknown as Obj[];
  };
  const reply = (m: Obj): Obj[] => push({ type: "message_start", message: m }, { type: "message_end", message: m });
  const update = (a: Obj, block: Obj = { type: "text", text: "hi" }): Obj[] => push({ type: "message_start", message: message([]) }, { type: "message_update", message: message([block]), assistantMessageEvent: a }, { type: "message_end", message: message([{ type: "text", text: "hi" }]) });
  const raws = (out: Obj[]): unknown[] => out.flatMap((e) => (e["type"] === "content.block" ? [(e["block"] as Obj)["raw"]] : []));
  const frames = (out: Obj[]): Obj[] => out.flatMap((e) => (e["type"] === "ext.silverprotocol.frame" ? [e["frame"] as Obj] : []));
  const costs = (out: Obj[]): unknown[] => out.flatMap((e) => (e["type"] === "message.metadata" ? [(e["metadata"] as Obj)["cost"]] : []));

  const PLACES: [string, (value: string) => Obj[]][] = [
    ["a part of a kind that nobody knows", (v) => reply(message([{ type: "audio", id: "a1", note: v, deep: [{ x: v }] }]))],
    ["a member of a picture", (v) => reply(message([{ type: "image", data: "QQ==", mimeType: "image/png", note: v }]))],
    ["a member of a reply's cost", (v) => reply(message([], { usage: { ...usage, cost: { total: 1, note: v } } }))],
    ["the text of an update of a kind that nobody knows", (v) => update({ type: "new_delta", contentIndex: 0, delta: v })],
    ["the text of an update without a place", (v) => update({ type: "text_delta", delta: v })],
    ["a call in an update of a kind that nobody knows", (v) => update({ type: "new_call", contentIndex: 0, toolCall: { type: "toolCall", id: "c", name: "t", arguments: { a: v } } })],
  ];

  it.each(PLACES)("%s: known forms of keys are removed, the rest stays", (_, out) => {
    for (const value of HIDDEN) {
      const text = JSON.stringify(out(value));
      expect(text).not.toContain(KEY);
      expect(text).toContain("[removed]");
    }
    expect(JSON.stringify(out("an ordinary note"))).toContain("an ordinary note");
  });

  it("without anything to remove, it goes out as it came, in its order", () => {
    const part = { x: 1, type: "audio", id: "a1", format: "wav", deep: { b: [1, "two", null], a: true } };
    expect(JSON.stringify(raws(reply(message([part]))))).toBe(JSON.stringify([part]));
    const picture = { note: "n", mimeType: "image/png", type: "image", data: "QQ==" };
    expect(JSON.stringify(raws(reply(message([picture]))))).toBe(JSON.stringify([picture]));
    const cost = { note: "n", input: 1, total: 3, totalFromProvider: true };
    expect(JSON.stringify(costs(reply(message([], { usage: { ...usage, cost } }))))).toBe(JSON.stringify([cost]));
  });

  it("ids, bytes and signatures stay byte for byte, also where one looks like a key", () => {
    const signed = { id: "msg_1", signature: `${"Ab1+/".repeat(80)}==`, textSignature: `{"v":1,"id":"${KEY}"}`, thinkingSignature: `x/${KEY}/${"y".repeat(400)}`, thoughtSignature: `/${KEY}/` };
    expect(raws(reply(message([{ type: "audio", ...signed, note: KEY }])))).toEqual([{ type: "audio", ...signed, note: "[removed]" }]);
    const data = "QUJD/AKIAMADEUP0000MADEUP/QUJD"; // bytes that look like a key by chance
    expect(raws(reply(message([{ type: "image", data, mimeType: "image/png", note: data }])))).toEqual([{ type: "image", data, mimeType: "image/png", note: "QUJD/[removed]/QUJD" }]);
    const block = { type: "text", text: "hi", textSignature: signed.textSignature };
    expect(frames(update({ type: "new_delta", contentIndex: 0, delta: KEY }, block))).toEqual([expect.objectContaining({ delta: "[removed]", block: { textSignature: signed.textSignature } })]);
  });

  it("a part that is an error by its kind has the fixed text, as in an event that nobody knows", () => {
    expect(raws(reply(message([{ type: "error", id: "e1", message: "an inner reason" }])))).toEqual([{ type: "error", id: "e1", message: REQUEST_FAILED }]);
  });

  it("all pieces of one event share one limit for texts in addresses, and the next event has its own", () => {
    const part = { type: "audio", note: `data:text/plain,${"a b=c&d ".repeat(12_500)}` };
    const whole = (out: Obj[]): number => raws(out).filter((raw) => (raw as Obj)["note"] === part.note).length;
    const many = message(Array.from({ length: 60 }, () => part));
    expect(whole(reply(many))).toBe(9);
    expect(whole(push(...[many, many].flatMap((m) => [{ type: "message_start", message: message([]) }, { type: "message_end", message: m }])))).toBe(18);
  });
});
